import net from 'node:net';
import type { Client, DatabaseError } from 'pg';
import type { PostgresDatabase } from '../../core/result.ts';

const CONNECT_MS = 8000;
const OLDEST_VERSION = 13;

/**
 * row_security = off does not switch protection off: Postgres then refuses a read that a policy would
 * filter, instead of quietly returning fewer rows. The rest decides how values look as text. They are
 * fixed, so that a changed setting can neither look like a changed row nor round a small change away.
 */
const SETTINGS = `SET default_transaction_read_only = on; SET row_security = off; SET lock_timeout = 2000; SET statement_timeout = 60000;
  SET search_path = pg_catalog; SET TimeZone = 'UTC'; SET DateStyle = 'ISO, YMD'; SET IntervalStyle = 'postgres'; SET bytea_output = 'hex'; SET extra_float_digits = 1`;

/** Asked for by the driver only if the server wants a password. */
class NoPassword extends Error {}
class TooOld extends Error {}

const DirectClient = await loadDriver();

/** The driver, without its habit of filling gaps from the environment of the app's folder. */
async function loadDriver(): Promise<typeof Client> {
  // While loading, this variable would swap the driver for another one that isn't installed.
  // It is put back, because the app's own commands may need it.
  const native = process.env['NODE_PG_FORCE_NATIVE'];
  delete process.env['NODE_PG_FORCE_NATIVE'];
  const { default: pg } = await import('pg');
  if (native !== undefined) process.env['NODE_PG_FORCE_NATIVE'] = native;
  return class extends pg.Client {
    /** All that is sent on login. The driver's own version adds PGOPTIONS and PGREPLICATION. */
    getStartupConf(): Record<string, string | undefined> {
      return { user: this.user, database: this.database, application_name: 'rowripple' };
    }
  };
}

const loopback = new net.BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addAddress('::1', 'ipv6');
const isHere = (host: string): boolean => host.startsWith('/')
  || (net.isIP(host) !== 0 && !host.includes('%') && loopback.check(host, net.isIPv6(host) ? 'ipv6' : 'ipv4'));

/** Finds the host that answers, trying the next one only if nothing listens on this one. */
export async function connectToFirst(database: PostgresDatabase): Promise<{ client: Client; host: string }> {
  const refused = database.hosts.find((host) => !isHere(host));
  if (refused !== undefined || database.hosts.length === 0) throw new Error(`RowRipple only reads databases on this computer, and "${refused ?? ''}" is not an address of it.`);
  for (const [i, host] of database.hosts.entries()) {
    try { return { client: await connect(database, host), host }; } catch (e) {
      if (i === database.hosts.length - 1 || codeOf((e as Error).cause) !== 'ECONNREFUSED') throw e;
    }
  }
  throw new Error('unreachable');
}

/** Opens a connection on which Postgres itself refuses every write. */
export async function connect(database: PostgresDatabase, host: string): Promise<Client> {
  if (!isHere(host)) throw new Error(`"${host}" is not an address of this computer.`);
  const client = new DirectClient({
    host, port: database.port, user: database.user, database: database.database, ssl: database.ssl, sslnegotiation: 'postgres',
    // A function also keeps the driver from looking in PGPASSWORD or a password file.
    password: () => { const password = database.password(); if (password === undefined) throw new NoPassword(); return password; },
    connectionTimeoutMillis: CONNECT_MS,
  });
  // Without a listener a lost connection would end the program. The running query fails as well.
  client.on('error', () => {});
  try {
    await client.connect();
    const { rows } = await client.query<{ version: number }>(`SELECT pg_catalog.current_setting('server_version_num')::int / 10000 AS version`);
    if (rows[0]!.version < OLDEST_VERSION) throw new TooOld(`This is Postgres ${rows[0]!.version}. RowRipple needs version ${OLDEST_VERSION} or newer.`);
    await client.query(SETTINGS);
    return client;
  } catch (e) {
    await client.end().catch(() => {});
    throw new Error(explain(e, database, host), { cause: e });
  }
}

/** Never repeats the driver's message, which may hold private parts of the address. */
function explain(e: unknown, { port, user, database }: PostgresDatabase, host: string): string {
  if (e instanceof TooOld) return e.message;
  if (e instanceof NoPassword) return `Postgres asks for the password of user "${user}", but none was given. Add it to the address.`;
  const code = codeOf(e);
  const place = host.startsWith('/') ? host : `${net.isIPv6(host) ? `[${host}]` : host}:${port}`;
  switch (code) {
    case 'ECONNREFUSED': case 'ENOENT': return `No database answers at ${place}. Start it, or check the address.`;
    case '28P01': return `Postgres refused the password for user "${user}". Check the address.`;
    case '28000': return `Postgres does not let user "${user}" in. Check the address and the server's access rules.`;
    case '3D000': return `There is no database called "${database}" at ${place}. Check the address.`;
    case '53300': return 'Postgres has no free connection left. Close a program that uses it, then try again.';
    case '57P03': return 'Postgres is still starting or stopping. Try again in a moment.';
    default: return `The database at ${place} could not be opened${code ? ` (error ${code})` : ''}. Check that it is Postgres and that it is running.`;
  }
}

/** The error code of Postgres or Node, if there is one. */
export function codeOf(e: unknown): string | undefined {
  const code = (e as Partial<DatabaseError> | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}
