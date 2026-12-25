import type { Client } from 'pg';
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
  #next = 0;
  constructor(client: Client) { this.#client = client; }

  /** `tables` are the ones we hold now. */
  async check(tables: readonly string[]): Promise<void> {
    if (performance.now() < this.#next) return;
    const { rows } = await this.#client.query<{ database: boolean; table: boolean }>(`SELECT ${DATABASE_WANTED} AS database, ${TABLE_WANTED} AS table`, [tables]);
    this.#next = performance.now() + EVERY;
    if (rows[0]!.database) throw new GaveWay();
    if (rows[0]!.table) throw new InTheWay();
  }
}

