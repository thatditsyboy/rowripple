import net from 'node:net';
import type { Client, ClientConfig, DatabaseError } from 'pg';
import { NoRoom, type PostgresDatabase } from '../../core/result.ts';
import { RowGuard, type Source } from './guard.ts';

const CONNECT_MS = 8000;
const OLDEST_VERSION = 13;

/** A connection on which nothing was set or run yet that the app could notice. */
export interface LocalClient extends Client {
  readonly guard: RowGuard;
  /** The major version of the server. */
  version: number;
  /** A connection pooler stands in between, so the server connection is one of those the app shares. */
  isPooled: boolean;
}

/**
 * Every setting lasts only until the end of the transaction. A connection pooler may hand the same server
 * connection to the app next, and it must find it as it was.
 *
 * If RowRipple itself freezes during a reading, Postgres ends its connection soon, unless it was just sending rows.
 * Otherwise our lock could hold up a migration without end. For Ctrl+Z see `cli/stop.ts`.
 *
 * These come before anything else that Postgres could look up by name, because an app can define its own
 * function or operator with the name of a built-in one, and that could even write.
 *
 * row_security = off does not switch protection off: Postgres then refuses a read that a policy would
 * filter, instead of quietly returning fewer rows. The settings after it decide how values look as text.
 * They are fixed, so that a changed setting can neither look like a changed row nor round a small change away.
 */
const LONGEST_PAUSE = 5000;
const beginReading = (version: number): string => `BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY;
  ${version >= 17 ? 'SET LOCAL transaction_timeout = 0;' : ''} SET LOCAL search_path = pg_catalog;
  SET LOCAL statement_timeout = 60000; SET LOCAL lock_timeout = 2000; SET LOCAL idle_in_transaction_session_timeout = ${LONGEST_PAUSE};
  SET LOCAL row_security = off; SET LOCAL TimeZone = 'UTC'; SET LOCAL DateStyle = 'ISO, YMD'; SET LOCAL IntervalStyle = 'postgres';
  SET LOCAL bytea_output = 'hex'; SET LOCAL extra_float_digits = 1; SET LOCAL lc_monetary = 'C'; SET LOCAL quote_all_identifiers = off`;

/** Runs `read` in one transaction that sees one moment and in which Postgres itself refuses every write. */
export async function inReading<T>(client: LocalClient, read: () => Promise<T>): Promise<T> {
  await client.query(beginReading(client.version));
  const result = await read();
  await client.query('COMMIT');
  // The next answers on this connection are not rows of a table.
  client.guard.allow(Infinity, Infinity);
  return result;
}

/** Asked for by the driver only if the server wants a password. */
class NoPassword extends Error {}
class TooOld extends Error {}
class NoAnswer extends Error {}

const DirectClient = await loadDriver();

/** The driver, without its habit of filling gaps from the environment of the app's folder. */
async function loadDriver(): Promise<new (config: ClientConfig) => LocalClient> {
  // While loading, this variable would swap the driver for another one that isn't installed.
  // It is put back, because the app's own commands may need it.
  const native = process.env['NODE_PG_FORCE_NATIVE'];
  delete process.env['NODE_PG_FORCE_NATIVE'];
  const { default: pg } = await import('pg');
  if (native !== undefined) process.env['NODE_PG_FORCE_NATIVE'] = native;
  return class extends pg.Client {
    readonly guard = new RowGuard();
    version = 0;
    isPooled = false;

    constructor(config: ClientConfig) {
      super(config);
      // Called by the driver once it is ready to read, after encryption was agreed on.
      const connection = this.connection as unknown as { attachListeners(stream: Source): void };
      const attach = connection.attachListeners.bind(connection);
      connection.attachListeners = (stream) => attach(this.guard.watch(stream));
    }

    /** All that is sent on login. The driver's own version adds PGOPTIONS and PGREPLICATION. */
    getStartupConf(): Record<string, string | undefined> {
      return { user: this.user, database: this.database, application_name: 'rowripple' };
    }
  };
}

const loopback = new net.BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addAddress('::1', 'ipv6');
/** On Windows, two slashes of either kind at the start can mean a folder on another computer. */
const isHere = (host: string): boolean => (host.startsWith('/') && !/^[\\/]{2}/.test(host))
  || (net.isIP(host) !== 0 && !host.includes('%') && loopback.check(host, net.isIPv6(host) ? 'ipv6' : 'ipv4'));

/** Finds the host that answers, trying the next one only if nothing listens on this one. */
export async function connectToFirst(database: PostgresDatabase): Promise<{ client: LocalClient; host: string }> {
  const refused = database.hosts.find((host) => !isHere(host));
  if (refused !== undefined || database.hosts.length === 0) throw new Error(`RowRipple only reads databases on this computer, and "${refused ?? ''}" is not an address of it.`);
  for (const [i, host] of database.hosts.entries()) {
    try { return { client: await connect(database, host), host }; } catch (e) {
      if (i === database.hosts.length - 1 || codeOf((e as Error).cause) !== 'ECONNREFUSED') throw e;
    }
  }
  throw new Error('unreachable');
}

/** Opens a connection and leaves it as it is: see `inReading`. */
export async function connect(database: PostgresDatabase, host: string): Promise<LocalClient> {
  if (!isHere(host)) throw new Error(`"${host}" is not an address of this computer.`);
  const client = new DirectClient({
    host, port: database.port, user: database.user, database: database.database, ssl: database.ssl, sslnegotiation: 'postgres',
    // A function also keeps the driver from looking in PGPASSWORD or a password file.
    password: () => { const password = database.password(); if (password === undefined) throw new NoPassword(); return password; },
  });
  // Without a listener a lost connection would end the program. The running query fails as well.
  client.on('error', () => {});
  // Also covers the questions after the login: a pooler lets us in and may then keep us waiting for a connection.
  let isLate = false;
  const timer = setTimeout(() => { isLate = true; client.connection.stream.destroy(); }, CONNECT_MS);
  try {
    await client.connect();
    // SHOW looks nothing up by name, unlike a query.
    const { rows } = await client.query<{ server_version_num: string }>('SHOW server_version_num');
    client.version = Math.floor(Number(rows[0]!.server_version_num) / 10_000);
    if (client.version < OLDEST_VERSION) throw new TooOld(`This is Postgres ${client.version}. RowRipple needs version ${OLDEST_VERSION} or newer. Use a newer Postgres for this app, if it allows that.`);
    // A pooler makes up the number that it gives at login. With their full names, only Postgres's own can run.
    const { rows: [own] } = await client.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid');
    client.isPooled = own!.pid !== (client as unknown as { processID: number | null }).processID;
    return client;
  } catch (error) {
    const e = isLate ? new NoAnswer('', { cause: error }) : error;
    if (isLate) client.connection.stream.destroy(); else await client.end().catch(() => {});
    throw new (codeOf(e) === '53300' ? NoRoom : Error)(explain(e, database, host), { cause: e });
  } finally { clearTimeout(timer); }
}

/** Ends a connection properly, but doesn't wait long for a server that no longer answers. */
export async function sayGoodbye(client: LocalClient): Promise<void> {
  const timer = setTimeout(() => client.connection.stream.destroy(), LONGEST_GOODBYE);
  try { await client.end(); } catch { /* it is gone */ } finally { clearTimeout(timer); }
}
const LONGEST_GOODBYE = 2000;

/** Never repeats the driver's message, which may hold private parts of the address. */
function explain(e: unknown, { port, user, database }: PostgresDatabase, host: string): string {
  if (e instanceof TooOld) return e.message;
  if (e instanceof NoPassword) return `Postgres asks for the password of user "${user}", but none was given. Add it to the address, as in postgres://USER:PASSWORD@localhost:5432/NAME.`;
  const code = codeOf(e);
  const place = host.startsWith('/') ? host : `${net.isIPv6(host) ? `[${host}]` : host}:${port}`;
  if (e instanceof NoAnswer || code === '08P01') return `The database at ${place} gave no answer in time. If this is the address of a connection pooler such as PgBouncer, all its connections may be in use: give RowRipple the address of Postgres itself.`;
  switch (code) {
    case 'ECONNREFUSED': case 'ENOENT': return `No database answers at ${place}. Start it (with Docker: "docker compose up"), or correct the port in the address.`;
    case '28P01': return `Postgres refused the password for user "${user}". Correct it where the address comes from, for example in the app's .env file.`;
    case '28000': return `Postgres does not let user "${user}" in. Check the address and the server's access rules.`;
    case '3D000': return `There is no database called "${database}" at ${place}. Create it as the app's instructions say, or correct the name in the address.`;
    case '53300': return `Postgres accepts no more connections for user "${user}" now: a limit of the server, the database or this user is reached. Close a program that uses one or raise the limit, then try again.`;
    case '57P03': return 'Postgres is still starting or stopping. Try again in a moment.';
    default: return `The database at ${place} could not be opened${code ? ` (error ${code})` : ''}. Check that it is Postgres and that it is running.`;
  }
}

/** The error code of Postgres or Node, if there is one. */
export function codeOf(e: unknown): string | undefined {
  const code = (e as Partial<DatabaseError> | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}
