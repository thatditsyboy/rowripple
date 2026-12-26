import type pg from 'pg';
import { NoRoom, type Value } from '../../core/result.ts';
import type { Source } from './catalog.ts';
import { codeOf, type LocalClient } from './connection.ts';
import { GaveWay, type Courtesy } from './courtesy.ts';
import { Obstacle, ReadAgain } from './obstacle.ts';

/** Milliseconds, and bytes for `memory`. */
export interface Limits { readonly memory: number; readonly table: number; readonly reading: number; readonly locks: number }

/** Says how long the next table may take. A clock that never jumps. */
export class Clock {
  readonly #limits: Limits;
  #readingEnds = Infinity;
  #waited = 0;
  constructor(limits: Limits) { this.#limits = limits; }

  /** Starts the time of the whole reading. Tables without a time limit are read before that. */
  start(): void { this.#readingEnds = performance.now() + this.#limits.reading; }

  /** The moment by which a table must be done, and what to say if it isn't. Throws if no time is left for it. */
  tableEnds(hasLimit: boolean): { at: number; late: Obstacle } {
    const { table, reading } = this.#limits;
    const slow = new Obstacle('too-slow', `reading it takes longer than ${table / 1000} seconds`);
    if (!hasLimit) return { at: Infinity, late: slow };
    const now = performance.now();
    if (now >= this.#readingEnds) throw new Obstacle('too-slow', `the ${reading / 1000} seconds for one reading were used up by other tables`);
    if (now + table <= this.#readingEnds) return { at: now + table, late: slow };
    return { at: this.#readingEnds, late: new Obstacle('too-slow', `the ${reading / 1000} seconds for one reading ran out before it was read to its end`) };
  }

  /** How much longer to wait for locks. All waits of a reading share one limit, so many locked tables can't add up. */
  lockWait(): number { return this.#limits.locks - this.#waited; }
  waitedForLock(ms: number): void { this.#waited += ms; }
}

/** One letter outside Latin-1, such as an emoji, doubles the memory of a whole text. Short texts don't matter. */
const bytesPerLetter = (text: string): number => (text.length > 50 && /[^\0-\xff]/.test(text) ? 2 : 1);

/** Counts what one reading holds in memory, roughly in bytes. */
export class Room {
  #used = 0;
  readonly #limit: number;
  constructor(limit: number) { this.#limit = limit; }
  add(row: readonly Value[]): number {
    const size = row.reduce((sum, v) => sum + 32 + (v === null ? 0 : v.length * bytesPerLetter(v)), 64);
    this.#used += size;
    if (this.#used > this.#limit) throw this.full();
    return size;
  }
  full(): Obstacle { return new Obstacle('too-large', `it does not fit in what is left of the ${Math.max(1, Math.round(this.#limit / 1e6))} MB of memory for one reading`); }
  left(): number { return this.#limit - this.#used; }
  mark(): number { return this.#used; }
  release(mark: number): void { this.#used = mark; }
}

/** The table's storage was replaced behind the reading's fixed view, so what we read may be wrong. */
class Replaced extends ReadAgain {
  constructor() { super('failed', 'it was emptied, rebuilt or replaced while it was being read'); }
}

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;
const FIRST_BATCH = 100;
const LARGEST_BATCH = 10_000;
/** In bytes. Later steps write a whole row as one text, which has a limit in JavaScript. */
const LARGEST_ROW = 50_000_000;
/** Milliseconds. The clean-up after a table runs under the same limit as its last rows, so it must not be tiny. */
const SHORTEST_TIMEOUT = 1000;
const MOST_CLEANUPS = 10;
/** Milliseconds for one try. Every table gets one, also when the shared limit is used up. */
const SHORTEST_LOCK_WAIT = 100;
const LONGEST_LOCK_WAIT = 250;
/** Postgres's number for the type boolean, also sent for a domain over it. */
const BOOLEAN = 16;
/** Keeps each value as the text Postgres sent, except that a lone `t` or `f` would puzzle people. */
const AS_WRITTEN = { getTypeParser: (type: number) => (text: string) => (type !== BOOLEAN ? text : text === 't' ? 'true' : 'false') };
const BATCH_BYTES = 8_000_000;

/** Reads all rows of one table. Must run inside the reading's transaction. Throws an Obstacle if it can't. */
export async function readRows(client: LocalClient, source: Source, room: Room, clock: Clock, courtesy: Courtesy, hasTimeLimit: boolean): Promise<Value[][]> {
  let ends = clock.tableEnds(hasTimeLimit); // no time left: don't even ask for the lock
  const start = room.mark();
  let failure: unknown;
  const rows: Value[][] = [];
  await client.query('SAVEPOINT one_table');
  try {
    await courtesy.check([]);
    for (;;) {
      try { await openCursor(client, source, clock); break; } catch (e) {
        if (codeOf(e) !== '55P03' || clock.lockWait() <= 0) throw e;
      }
      // Between two short waits, somebody may need our connection or our database.
      await client.query('ROLLBACK TO SAVEPOINT one_table');
      await courtesy.check([]);
    }
    ends = clock.tableEnds(hasTimeLimit);
    // Batches grow or shrink with the width of the rows, so that no single answer gets huge.
    for (let batch = FIRST_BATCH; ;) {
      client.guard.allow(room.left(), LARGEST_ROW);
      const left = ends.at - performance.now();
      if (left <= 0) throw ends.late;
      // One message, two answers: the time limit, then the rows. 0 means no limit.
      const answers = await client.query<Value[]>({
        text: `SET LOCAL statement_timeout = ${ends.at === Infinity ? 0 : Math.ceil(Math.max(left, SHORTEST_TIMEOUT))}; FETCH ${batch} FROM rowripple_rows`, rowMode: 'array', types: AS_WRITTEN,
      }) as unknown as [unknown, pg.QueryArrayResult<Value[]>];
      const answer = answers[1];
      if (client.guard.exceeded) throw client.guard.exceeded === 'row' ? new Obstacle('too-large', `one of its rows is larger than ${LARGEST_ROW / 1e6} MB`) : room.full();
      if (!comesFrom(answer.fields, source)) throw new Replaced();
      let bytes = 0;
      for (const row of answer.rows) {
        bytes += room.add(row);
        rows.push(row);
      }
      if (answer.rows.length < batch) break;
      await courtesy.check(source.members);
      batch = Math.max(1, Math.min(LARGEST_BATCH, Math.floor((BATCH_BYTES * batch) / bytes)));
    }
    await client.query('SET LOCAL statement_timeout = 60000');
    if (await wasReplaced(client, source)) throw new Replaced();
  } catch (e) { failure = e; }
  client.guard.allow(Infinity, Infinity);
  // Also gives back the lock, so a migration waits for one table at most, not for the whole reading.
  // This fails, and ends the reading, if the connection is gone.
  await leaveTable(client);
  if (failure === undefined) return rows;
  if (failure instanceof GaveWay || failure instanceof NoRoom) throw failure;
  room.release(start);
  if (codeOf(failure) === '57014') throw ends.late;
  throw asObstacle(failure);
}

/**
 * How much room a table takes on disk, for a person. Postgres's own counts of rows can be very old. Asking needs the
 * table's lock for a moment, so there is no answer if the app is changing the table right now.
 */
export async function sizeOnDisk(client: LocalClient, { members }: Source): Promise<string | undefined> {
  await client.query('SAVEPOINT one_table');
  let bytes: number | undefined;
  try {
    await client.query('SET LOCAL lock_timeout = 100');
    const { rows } = await client.query<{ bytes: string | null }>('SELECT sum(pg_table_size(oid)) AS bytes FROM unnest($1::oid[]) AS oid', [members]);
    bytes = Number(rows[0]!.bytes ?? NaN);
  } catch { /* then the size is left out */ }
  await leaveTable(client);
  if (!bytes) return undefined;
  const [size, unit] = bytes >= 1e9 ? [bytes / 1e9, 'GB'] : [bytes / 1e6, 'MB'];
  return size < 1 ? 'less than 1 MB on disk' : `about ${size < 10 ? Math.round(size * 10) / 10 : Math.round(size)} ${unit} on disk`;
}

/**
 * The time limit of the last rows still holds for the first of these two steps. On a busy computer it can
 * stop that step too, but one slow table must not end the whole reading.
 */
async function leaveTable(client: LocalClient): Promise<void> {
  for (let tries = 1; ; tries++) {
    try { await client.query('ROLLBACK TO SAVEPOINT one_table; RELEASE SAVEPOINT one_table'); return; } catch (e) {
      if (codeOf(e) !== '57014' || tries === MOST_CLEANUPS) throw e;
    }
  }
}

async function openCursor(client: pg.Client, { table, columns, partitioned }: Source, clock: Clock): Promise<void> {
  // Not cast to text: a cast can be a function of the app, and can leave out part of a value.
  const list = columns.map((c) => `t.${quote(c.name)}`).join(', ');
  // ONLY: with old-style inheritance, each child table is read under its own name.
  const began = performance.now();
  try {
    await client.query(`SET LOCAL lock_timeout = ${Math.ceil(Math.max(SHORTEST_LOCK_WAIT, Math.min(LONGEST_LOCK_WAIT, clock.lockWait())))}`);
    await client.query(`DECLARE rowripple_rows NO SCROLL CURSOR FOR SELECT ${list} FROM ${partitioned ? '' : 'ONLY '}${quote(table.schema!)}.${quote(table.name)} AS t`);
  } finally { clock.waitedForLock(performance.now() - began); }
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
  if (code === '55P03') return new Obstacle('locked', 'another program kept it locked');
  // Postgres can't send a value that needs more than 1 GB as text.
  if (code === 'XX000' && /^(MemoryContext|palloc|repalloc)/.test((e as pg.DatabaseError).routine ?? '')) return new Obstacle('too-large', 'one of its values is too large for Postgres to send');
  // An SQL_ASCII database can hold bytes that are no text. Postgres then refuses to send them.
  if (code === '22021') return new Obstacle('unsupported', 'it holds text in an unknown encoding');
  // Both cases share one code; only the place in Postgres that raised it tells them apart.
  if (code === '42501') {
    return (e as pg.DatabaseError).routine === 'check_enable_rls'
      ? new Obstacle('hidden-rows', 'rows may be hidden from this user by row-level security; a database user who may see all rows can check it')
      : new Obstacle('no-permission', 'this database user may not read it; use the user that owns the table');
  }
  return new Obstacle('failed', `Postgres could not read it${code ? ` (error ${code})` : ''}`);
}
