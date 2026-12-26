/**
 * What every contract case is built from. Nothing here knows how a reader works: a reader is only
 * opened, asked to read, and closed. The expected answers are written in the cases.
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { problems, tableId, tableName, type Change, type Compare, type Database, type Reader, type Reading, type ReadOptions, type Row, type TableRef, type TableRows } from '../../src/core/result.ts';
import type { ActivitySignal } from '../../src/core/result.ts';

/** A reader as the live page uses it. `openSignal` is described in `src/session/activity.ts`. */
export interface LiveReader extends Reader { openSignal(): Promise<ActivitySignal> }
export type Open = (database: Database) => Promise<Reader & { openSignal?(): Promise<ActivitySignal> }>;
/** Thrown when a reader lacks an optional part. The case is then shown as skipped, with this reason. */
export class NotOffered extends Error {}
/** Thrown by a case about something that this version of the server doesn't have. */
export class OlderServer extends NotOffered {}
export type Comparer = (before: Reading, after: Reading) => { readonly changes: readonly Change[]; readonly notes: readonly string[] };

/** Password of every test user. It must never appear in anything a reader says. */
export const PASSWORD = 'planted-Pw-7731';
/** Milliseconds. A read may take 10 seconds by the spec; past this it counts as hanging. */
export const limits = { read: 15_000 };
/** For one whole case, which may read several times. */
export const CASE_LIMIT = 60_000;

export interface Session { run(sql: string): Promise<void>; close(): Promise<void> }

/** One new, empty database, seen from the app's side. */
export interface Db extends Session {
  readonly kind: Reading['database'];
  /** What the reader is opened with. */
  readonly database: Database;
  /** Where a table goes when no schema is named. */
  readonly schema: string | null;
  /** A second connection, as a second program would have. */
  session(): Promise<Session>;
  /** The tables and views that exist now, from the database's own catalog. */
  known(): Promise<{ tables: TableRef[]; views: TableRef[]; mayAlsoList: TableRef[] }>;
  /** Everything stored: rows, structure and settings. Two equal answers mean nothing was written. */
  fingerprint(): Promise<string>;
  /** Fails if a reader still holds a transaction or a lock. */
  assertFree(): Promise<void>;
  /** Fails if a closed reader left a connection behind. */
  assertGone(): Promise<void>;
  /** SQL for a trigger that copies `id` of each row added to `orders` into `audit(order_id)`. */
  readonly auditTrigger: string;
}

export interface Trial<D extends Db = Db> {
  readonly db: D;
  readonly comparers: ReadonlyMap<string, Comparer>;
  open(database?: Database): Promise<LiveReader>;
}
export interface Case<D extends Db = Db> { readonly name: string; run(trial: Trial<D>): Promise<void> }

export const sleep = (ms: number): Promise<void> => new Promise((done) => { setTimeout(done, ms); });

export async function until(condition: () => boolean | Promise<boolean>, limit: number): Promise<boolean> {
  for (const end = Date.now() + limit; Date.now() < end; await sleep(10)) if (await condition()) return true;
  return false;
}

export async function within<T>(limit: number, what: string, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, fail) => {
    timer = setTimeout(() => fail(new assert.AssertionError({ message: `${what} took longer than ${limit / 1000} seconds` })), limit);
  });
  try { return await Promise.race([work, late]); } finally { clearTimeout(timer); }
}

/** Runs a case in a test, and skips it if it needs a part that this reader doesn't offer. */
export async function runIn<D extends Db>(test: { skip(reason: string): void }, ...run: Parameters<typeof runCase<D>>): Promise<void> {
  await runCase(...run).catch((error: unknown) => { if (error instanceof NotOffered) test.skip(error.message); else throw error; });
}

export async function runCase<D extends Db>(fresh: () => Promise<D>, c: Case<D>, open: Open, comparers: Trial['comparers']): Promise<void> {
  const db = await fresh();
  const readers: Reader[] = [];
  try {
    await c.run({
      db, comparers,
      open: async (database = db.database) => {
        const opened = await open(database);
        let closing: Promise<void> | undefined;
        const reader: LiveReader = {
          read: (options) => opened.read(options), close: () => (closing ??= opened.close()),
          openSignal: async () => { if (!opened.openSignal) throw new NotOffered('this reader has no live signal'); return opened.openSignal(); },
        };
        readers.push(reader);
        return reader;
      },
    });
    for (const r of readers) await within(5000, 'closing the reader', r.close());
    await db.assertGone();
  } finally {
    for (const r of readers) await within(5000, 'closing the reader', r.close()).catch(() => {});
    await db.close();
  }
}

// ---- Reading ----

export const ref = (db: Db, table: string | TableRef): TableRef => (typeof table === 'string' ? { schema: db.schema, name: table } : table);
export const find = (db: Db, reading: Reading, table: string | TableRef): TableRows | undefined =>
  reading.tables.find((x) => tableId(x.table) === tableId(ref(db, table)));

export function rowsOf(db: Db, reading: Reading, table: string | TableRef): readonly (readonly (string | null)[])[] {
  const found = find(db, reading, table);
  assert.ok(found, `${tableName(ref(db, table))} was not read`);
  return found.rows;
}

/** Reads without comparing the list of tables, for cases where that list changes during the reading. */
export async function read(reader: Reader, options?: ReadOptions): Promise<Reading> {
  const start = Date.now();
  const reading = await within(limits.read, 'a reading', reader.read(options));
  assertWellFormed(reading, start, Date.now());
  return reading;
}

/** Reads, and checks the main promise: every table is there once, either read or named as not checked. */
export async function look(db: Db, reader: Reader, options?: ReadOptions): Promise<Reading> {
  const reading = await read(reader, options);
  assert.equal(reading.database, db.kind);
  const known = await db.known();
  const optional = new Set(known.mayAlsoList.map(tableId));
  const listed = [...reading.tables, ...reading.notChecked].map((x) => tableId(x.table)).filter((id) => !optional.has(id));
  assert.deepEqual(listed.sort(), known.tables.map(tableId).sort(), 'every table must be read or named as not checked, exactly once');
  assert.deepEqual(reading.views.map(tableId).sort(), known.views.map(tableId).sort(), 'the list of views is wrong');
  return reading;
}

function assertWellFormed(reading: Reading, start: number, end: number): void {
  assert.ok(reading.at >= start - 1000 && reading.at <= end + 1000, `"at" is not the time of the reading: ${reading.at}`);
  for (const { table, columns, key, rows } of reading.tables) {
    const name = tableName(table);
    assert.equal(new Set(columns).size, columns.length, `${name} lists a column twice`);
    for (const k of key) assert.ok(columns.includes(k), `${name} has a key column that is not a column`);
    for (const row of rows) {
      assert.equal(row.length, columns.length, `${name} has a row that does not fit its columns`);
      for (const v of row) assert.ok(v === null || typeof v === 'string', `${name} has a value that is neither text nor null`);
    }
  }
  for (const n of reading.notChecked) assert.ok(n.reason.trim() !== '', `${tableName(n.table)} is not checked, but no reason is given`);
  assert.ok(!JSON.stringify([reading.notChecked, reading.notes]).includes(PASSWORD), 'the password is in the reading');
}

export function assertNotChecked(db: Db, reading: Reading, table: string | TableRef, ...codes: string[]): void {
  const t = ref(db, table);
  const entry = reading.notChecked.find((n) => tableId(n.table) === tableId(t));
  assert.ok(entry, `${tableName(t)} must be named as not checked`);
  assert.ok(codes.length === 0 || codes.includes(entry.code), `${tableName(t)} must be not checked because of ${codes.join(' or ')}, not ${entry.code}`);
}

// ---- Changes ----

type Values = Record<string, string | null>;
export interface Expected { kind: Change['kind']; table: string | TableRef; before: Values | null; after: Values | null }
export const added = (table: string | TableRef, after: Values): Expected => ({ kind: 'added', table, before: null, after });
export const removed = (table: string | TableRef, before: Values): Expected => ({ kind: 'removed', table, before, after: null });
export const changed = (table: string | TableRef, before: Values, after: Values): Expected => ({ kind: 'changed', table, before, after });

const cells = (row: Values | Row | null): unknown => row && Object.entries(row).sort(([a], [b]) => (a < b ? -1 : 1));
const line = (kind: string, table: TableRef, before: Row | null, after: Row | null, columns: readonly string[]): string =>
  JSON.stringify([kind, table.schema, table.name, cells(before), cells(after), [...columns].sort()]);

export function assertChanges(trial: Trial, before: Reading, after: Reading, expected: readonly Expected[]): void {
  const want = expected.map((e) => line(e.kind, ref(trial.db, e.table), e.before, e.after,
    e.kind === 'changed' ? Object.keys(e.after!).filter((c) => e.before![c] !== e.after![c]) : []));
  for (const [name, compare] of trial.comparers) {
    const got = compare(before, after).changes.map((c) => line(c.kind, c.table, c.before, c.after, c.kind === 'changed' ? c.changedColumns : []));
    assert.deepEqual(got.sort(), want.sort(), `wrong changes, compared with ${name}`);
  }
}

/** Reads, lets the app act, reads again, and checks the difference. */
export async function observe(trial: Trial, action: string | (() => Promise<void>), expected: readonly Expected[]): Promise<{ before: Reading; after: Reading }> {
  const reader = await trial.open();
  const before = await look(trial.db, reader);
  await (typeof action === 'string' ? trial.db.run(action) : action());
  const after = await look(trial.db, reader);
  assertChanges(trial, before, after, expected);
  return { before, after };
}

// ---- The code under test ----

const SRC = path.resolve(import.meta.dirname, '../../src');

/** Loads one export, or says why it can't be tested yet. A file that exists but doesn't load is an error. */
export async function load<T>(file: string, name: string): Promise<{ value: T } | { missing: string }> {
  const full = path.join(SRC, file);
  if (!existsSync(full)) return { missing: `src/${file} does not exist yet` };
  const value = (await import(pathToFileURL(full).href) as Record<string, T>)[name];
  assert.ok(value, `src/${file} does not export ${name}`);
  return { value };
}

/** The product's own comparer, once it exists, next to the independent one. */
export async function productComparer(): Promise<[string, Comparer][]> {
  const found = await load<Compare>('core/compare.ts', 'compare');
  if ('missing' in found) return [];
  return [['src/core/compare.ts', (before, after) => {
    const result = found.value(before, after);
    const seen = [before, after].flatMap((r) => [...r.tables, ...r.notChecked].map((x) => x.table));
    assert.deepEqual(problems(result, seen), []);
    return result;
  }]];
}

/** What happened, and if it helps what to do next: one or two plain sentences on one line. */
export const PLAIN = /^[A-Z][^\n.!?]{10,200}\.(?: [A-Z][^\n.!?]{5,200}\.)?$/;
