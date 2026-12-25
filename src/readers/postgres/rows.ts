import type pg from 'pg';
import type { NotCheckedCode, Value } from '../../core/result.ts';
import type { Source } from './catalog.ts';
import { codeOf, type LocalClient } from './connection.ts';

/** Counts what one reading holds in memory, roughly in bytes. */
export class Room {
  #used = 0;
  readonly #limit: number;
  constructor(limit: number) { this.#limit = limit; }
  add(row: readonly Value[]): number {
    const size = row.reduce((sum, v) => sum + 32 + (v?.length ?? 0), 64);
    this.#used += size;
    if (this.#used > this.#limit) throw new TooLarge();
    return size;
  }
  left(): number { return this.#limit - this.#used; }
  mark(): number { return this.#used; }
  release(mark: number): void { this.#used = mark; }
}

/** Why one table could not be read. The rest of the reading goes on. */
export class Obstacle extends Error {
  readonly code: NotCheckedCode;
  constructor(code: NotCheckedCode, reason: string) { super(reason); this.code = code; }
}
class TooLarge extends Obstacle {
  constructor() { super('too-large', 'it is too large to hold in memory'); }
}
/** The table's storage was replaced behind the reading's fixed view, so what we read may be wrong. */
export class Replaced extends Obstacle {
  constructor() { super('failed', 'it was emptied, rebuilt or replaced while it was being read'); }
}

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;
const FIRST_BATCH = 100;
const LARGEST_BATCH = 10_000;
/** In bytes. Later steps write a whole row as one text, which has a limit in JavaScript. */
const LARGEST_ROW = 50_000_000;
/** Postgres's number for the type boolean, also sent for a domain over it. */
const BOOLEAN = 16;
/** Keeps each value as the text Postgres sent, except that a lone `t` or `f` would puzzle people. */
const AS_WRITTEN = { getTypeParser: (type: number) => (text: string) => (type !== BOOLEAN ? text : text === 't' ? 'true' : 'false') };
const BATCH_BYTES = 8_000_000;

/** Reads all rows of one table. Must run inside the reading's transaction. Throws an Obstacle if it can't. */
export async function readRows(client: LocalClient, source: Source, room: Room): Promise<Value[][]> {
  const start = room.mark();
  let failure: unknown;
  const rows: Value[][] = [];
  await client.query('SAVEPOINT one_table');
  try {
    await openCursor(client, source);
    // Batches grow or shrink with the width of the rows, so that no single answer gets huge.
    for (let batch = FIRST_BATCH; ;) {
      client.guard.allow(room.left(), LARGEST_ROW);
      const answer = await client.query<Value[]>({ text: `FETCH ${batch} FROM rowripple_rows`, rowMode: 'array', types: AS_WRITTEN });
      if (client.guard.exceeded) throw new TooLarge();
      if (!comesFrom(answer.fields, source)) throw new Replaced();
      let bytes = 0;
      for (const row of answer.rows) {
        bytes += room.add(row);
        rows.push(row);
      }
      if (answer.rows.length < batch) break;
      batch = Math.max(1, Math.min(LARGEST_BATCH, Math.floor((BATCH_BYTES * batch) / bytes)));
    }
    if (await wasReplaced(client, source)) throw new Replaced();
  } catch (e) { failure = e; }
  client.guard.allow(Infinity, Infinity);
  // Also gives back the lock, so a migration waits for one table at most, not for the whole reading.
  // This fails, and ends the reading, if the connection is gone.
  await client.query('ROLLBACK TO SAVEPOINT one_table; RELEASE SAVEPOINT one_table');
  if (failure === undefined) return rows;
  room.release(start);
  throw asObstacle(failure);
}

async function openCursor(client: pg.Client, { table, columns, partitioned }: Source): Promise<void> {
  // Not cast to text: a cast can be a function of the app, and can leave out part of a value.
  const list = columns.map((c) => `t.${quote(c.name)}`).join(', ');
  // ONLY: with old-style inheritance, each child table is read under its own name.
  await client.query(`DECLARE rowripple_rows NO SCROLL CURSOR FOR SELECT ${list} FROM ${partitioned ? '' : 'ONLY '}${quote(table.schema!)}.${quote(table.name)} AS t`);
}

/**
 * The query finds the table and its columns by name, and the names may have moved since the fixed view.
 * Postgres says from which table and column each value really came.
 */
const comesFrom = (fields: readonly pg.FieldDef[], { oid, columns }: Source): boolean =>
  fields.length === columns.length && fields.every((f, i) => String(f.tableID) === oid && f.columnID === columns[i]!.number);

/**
 * TRUNCATE and rebuilding migrations ignore the fixed view of a transaction: a table can look empty
 * although it had rows. So compare the storage which that view knows with the storage in use now.
 */
async function wasReplaced(client: pg.Client, { members, partitioned }: Source): Promise<boolean> {
  const { rows: [storage] } = await client.query<{ moved: boolean }>(`SELECT EXISTS (SELECT FROM pg_catalog.pg_class c
    WHERE c.oid = ANY($1::oid[]) AND c.relkind IN ('r', 'm') AND c.relfilenode IS DISTINCT FROM pg_catalog.pg_relation_filenode(c.oid)) AS moved`, [members]);
  if (storage!.moved || !partitioned) return storage!.moved;
  const { rows: now } = await client.query<{ oid: string }>('SELECT relid::oid::text AS oid FROM pg_catalog.pg_partition_tree($1::oid::regclass)', [members[0]]);
  return now.length !== members.length || now.some(({ oid }) => !members.includes(oid));
}

/** Only codes are used: Postgres's own message can repeat a value from a row. */
function asObstacle(e: unknown): Obstacle {
  if (e instanceof Obstacle) return e;
  const code = codeOf(e);
  // Dropped or renamed since the fixed view. A new reading knows what is there now.
  if (code === '42P01' || code === '42703' || code === '3F000') return new Replaced();
  if (code === '55P03') return new Obstacle('locked', 'another program kept it locked for more than 2 seconds');
  if (code === '57014') return new Obstacle('too-slow', 'reading it took too long');
  // Postgres can't send a value that needs more than 1 GB as text.
  if (code === 'XX000' && /^(MemoryContext|palloc|repalloc)/.test((e as pg.DatabaseError).routine ?? '')) return new TooLarge();
  // An SQL_ASCII database can hold bytes that are no text. Postgres then refuses to send them.
  if (code === '22021') return new Obstacle('unsupported', 'it holds text in an unknown encoding');
  // Both cases share one code; only the place in Postgres that raised it tells them apart.
  if (code === '42501') {
    return (e as pg.DatabaseError).routine === 'check_enable_rls'
      ? new Obstacle('hidden-rows', 'rows may be hidden from this user by row-level security')
      : new Obstacle('no-permission', 'this database user may not read it');
  }
  return new Obstacle('failed', `Postgres could not read it${code ? ` (error ${code})` : ''}`);
}
