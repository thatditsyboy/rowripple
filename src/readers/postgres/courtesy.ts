import type { Client, QueryResult } from 'pg';
import { NoRoom } from '../../core/result.ts';
import { ReadAgain } from './obstacle.ts';

/** Milliseconds between two questions. Postgres itself waits 5 seconds for everyone to leave a database. */
const EVERY = 200;

/**
 * The number of our own database, from a lock that this very question holds. Reading pg_database instead
 * would keep a lock on it until the end of the reading, and that can hold up a DROP DATABASE.
 */
const OURS = '(SELECT own.database FROM pg_catalog.pg_locks own WHERE own.pid = pg_backend_pid() AND own.database <> 0 LIMIT 1)';

/**
 * To drop, rename or copy a database, Postgres locks it, waits up to 5 seconds for everyone to leave, and
 * then gives up. Leaving in time lets the app recreate its database while RowRipple watches or reads.
 */
export const DATABASE_WANTED = `EXISTS (SELECT FROM pg_catalog.pg_locks l WHERE l.locktype = 'object'
  AND l.classid = 'pg_catalog.pg_database'::regclass AND l.objid = ${OURS} AND l.mode IN ('AccessExclusiveLock', 'ShareLock'))`;

/** Reading conflicts only with changes to the table itself, such as a migration. Ordinary writes never wait for us. */
const TABLE_WANTED = `EXISTS (SELECT FROM pg_catalog.pg_locks l WHERE NOT l.granted AND l.mode = 'AccessExclusiveLock'
  AND l.relation = ANY($1::oid[]) AND l.database = ${OURS})`;

/**
 * How many more connections the server, the database or our user may have; null if unknown. The last two limits
 * don't hold for a superuser. The kind of other users' connections can be hidden from us; then they count.
 */
export const FREE = `(SELECT least(
    current_setting('max_connections')::int - current_setting('superuser_reserved_connections')::int
      - coalesce(current_setting('reserved_connections', true), '0')::int - count(*),
    CASE WHEN r.rolconnlimit >= 0 AND NOT r.rolsuper THEN r.rolconnlimit - count(*) FILTER (WHERE a.usesysid = r.oid) END,
    CASE WHEN d.datconnlimit >= 0 AND NOT r.rolsuper THEN d.datconnlimit - count(*) FILTER (WHERE a.datid = d.oid) END)::int
  FROM pg_catalog.pg_stat_activity a, pg_catalog.pg_roles r, pg_catalog.pg_database d
  WHERE a.datid IS NOT NULL AND (a.backend_type IS NULL OR a.backend_type = 'client backend')
    AND r.rolname = session_user AND d.datname = current_database()
  GROUP BY r.rolconnlimit, r.rolsuper, r.oid, d.datconnlimit, d.oid)`;
export interface HowMany { readonly free: number | null }
export const isLast = ({ free }: HowMany): boolean => free !== null && free <= 0;

export const noRoom = (): NoRoom => new NoRoom('Postgres is about to run out of free connections, and your app may need the last one, so RowRipple did not read. Close a program that uses a connection or raise the limit, then try again. To read anyway, start RowRipple with --use-last-connection.');

/**
 * Within a transaction, Postgres remembers its first answer about connections until told to forget it. Going back
 * to the savepoint gives up the locks on its own lists, which could hold up a DROP DATABASE.
 */
const ASK_FOR_ROOM = `SAVEPOINT room; SELECT pg_stat_clear_snapshot(); SELECT ${FREE} AS free; ROLLBACK TO SAVEPOINT room; RELEASE SAVEPOINT room`;

/** The app comes first: the whole reading is given up, and its connection closed. */
export class GaveWay extends Error {
  constructor() { super('The app wanted to replace or copy this database, so RowRipple stopped reading and left. Try again when the app is done.'); }
}
/** The app waits for a table, and others may already wait behind it. */
class InTheWay extends ReadAgain {
  constructor() { super('locked', 'the app needed it for a change each time it was being read'); }
}

/** Asks now and then, during one reading, whether the app waits for us, and throws if it does. */
export class Courtesy {
  readonly #client: Client;
  readonly #sparesLast: boolean;
  #next = 0;
  /** `sparesLast`: leave when ours becomes the last free connection. */
  constructor(client: Client, sparesLast: boolean) { this.#client = client; this.#sparesLast = sparesLast; }

  /** `tables` are the ones we hold now. */
  async check(tables: readonly string[]): Promise<void> {
    if (performance.now() < this.#next) return;
    const { rows } = await this.#client.query<{ database: boolean; table: boolean }>(`SELECT ${DATABASE_WANTED} AS database, ${TABLE_WANTED} AS table`, [tables]);
    const answers = this.#sparesLast ? await this.#client.query(ASK_FOR_ROOM) as unknown as QueryResult<HowMany>[] : null;
    this.#next = performance.now() + EVERY;
    if (rows[0]!.database) throw new GaveWay();
    if (answers && isLast(answers[2]!.rows[0]!)) throw noRoom();
    if (rows[0]!.table) throw new InTheWay();
  }
}

