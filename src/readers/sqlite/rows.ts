import { TextDecoder } from 'node:util';
import type { NotCheckedCode, Value } from '../../core/result.ts';
import { APP, type Column, type Source } from './catalog.ts';
import type { DatabaseSync } from './driver.ts';
import { joined, quoteName } from './sql.ts';

/** Why one table can't be read. The message is shown to the user. */
export class Obstacle extends Error {
  readonly code: NotCheckedCode;
  constructor(code: NotCheckedCode, message: string) { super(message); this.code = code; }
}

/** Counts roughly how much memory the rows of one reading take. */
export class Room {
  #left: number;
  constructor(limit: number) { this.#left = limit; }
  take(size: number): void {
    if (size > this.#left) throw new Obstacle('too-large', 'it is too large to hold in memory');
    this.#left -= size;
  }
  giveBack(size: number): void { this.#left += size; }
}
const PER_ROW = 64;
const PER_VALUE = 32;

/** Bytes. Node ends the whole program at a text of about 5 times this size, and the hex form is twice as long. */
const LONGEST_VALUE = 100_000_000;

type Cell = null | bigint | number | string | Uint8Array;

/** Finds a table that can't be held in memory without loading its values. */
export function checkSize(db: DatabaseSync, { table, columns }: Source, room: Room): void {
  const sizes = columns.map((c) => `octet_length(${quoteName(c.name)})`);
  const { total, count, long } = db.prepare(`SELECT ${joined(sizes.map((s) => `total(${s})`), ' + ')} AS total, count(*) AS count,
    total(${joined(sizes.map((s) => `${s} > ${LONGEST_VALUE}`), ' OR ')}) AS long FROM ${APP}.${quoteName(table.name)} NOT INDEXED`).get() as { total: number; count: number; long: number };
  if (long > 0) throw new Obstacle('too-large', `it holds a value of more than ${LONGEST_VALUE / 1_000_000} MB`);
  room.take(total + count * (PER_ROW + PER_VALUE * columns.length));
}

/**
 * Copies a table into this program's memory. SQLite does this many times faster than Node can take the
 * rows, and until it is done, an app without a write-ahead log can't write.
 * The copy's columns have no type, so every value stays exactly as it is.
 */
export function copy(db: DatabaseSync, { table, columns }: Source, name: string): void {
  db.exec(`CREATE TABLE main.${name} (${columns.map((_, i) => `c${i}`).join(', ')});
    INSERT INTO main.${name} SELECT ${columns.map((c) => quoteName(c.name)).join(', ')} FROM ${APP}.${quoteName(table.name)} NOT INDEXED`);
}

export function readRows(db: DatabaseSync, name: string, columns: readonly Column[], room: Room): Value[][] {
  const names = columns.map((_, i) => `c${i}`);
  // SQLite converts UTF-16 for Node without a sign of what was not valid.
  const encoding = String(db.prepare('PRAGMA encoding').get()!['encoding']);
  const isPlain = encoding === 'UTF-8' && !db.prepare(`SELECT 1 FROM main.${name} WHERE ${joined(names.map((n) => `(typeof(${n}) = 'text' AND instr(${n}, char(0)) > 0)`), ' OR ')} LIMIT 1`).get();
  return (isPlain ? readQuickly(db, name, names, columns, room) : undefined)
    ?? readBytes(db, name, names, columns, room, new TextDecoder(encoding, { fatal: true, ignoreBOM: true }));
}

/** Returns undefined at the first text that Node can't show exactly: it replaces bytes that aren't text. */
function readQuickly(db: DatabaseSync, name: string, names: readonly string[], columns: readonly Column[], room: Room): Value[][] | undefined {
  return collect(select(db, names, name), room, (cells) =>
    (cells.some((v) => typeof v === 'string' && v.includes('\uFFFD')) ? undefined : cells.map((v, i) => show(v, columns[i]!))));
}

function readBytes(db: DatabaseSync, name: string, names: readonly string[], columns: readonly Column[], room: Room, decoder: TextDecoder): Value[][] {
  // The only text that comes back is the hex form of a text.
  const list = names.map((n) => `CASE typeof(${n}) WHEN 'text' THEN hex(${n}) ELSE ${n} END`);
  return collect(select(db, list, name), room, (cells) => cells.map((v, i) => (typeof v === 'string' ? showBytes(v, columns[i]!, decoder) : show(v, columns[i]!))))!;
}

/** Leaves the room as it was if the table doesn't fit or `convert` gives up. */
function collect(found: Iterable<Cell[]>, room: Room, convert: (cells: Cell[]) => Value[] | undefined): Value[][] | undefined {
  const rows: Value[][] = [];
  let taken = 0;
  let isDone = false;
  try {
    for (const cells of found) {
      const row = convert(cells);
      if (!row) return undefined;
      const size = row.reduce((sum, v) => sum + PER_VALUE + (v?.length ?? 0), PER_ROW);
      room.take(size);
      taken += size;
      rows.push(row);
    }
    isDone = true;
    return rows;
  } finally { if (!isDone) room.giveBack(taken); }
}

function select(db: DatabaseSync, list: readonly string[], name: string): Iterable<Cell[]> {
  const query = db.prepare(`SELECT ${list.join(', ')} FROM main.${name}`);
  query.setReadBigInts(true);
  query.setReturnArrays(true);
  return query.iterate() as Iterable<unknown> as Iterable<Cell[]>;
}

/**
 * Text is shown as it is, unless it could be taken for a value of another type or for text already in
 * quotes. Then it is written in quotes, as in SQL. So two different values never look the same.
 */
const LIKE_BYTES = /^'*(X'[\dA-F']*|CAST\(X'+[\dA-F]*'+ AS TEXT\)'*)$/i;
const LIKE_NUMBER = /^'*[+-]?(\d+\.?\d*(e[+-]?\d+)?|\.\d+(e[+-]?\d+)?|inf|infinity)'*$/i;

function show(v: Cell, column: Column): Value {
  if (v === null) return null;
  if (typeof v === 'string') return LIKE_BYTES.test(v) || (!column.textOnly && LIKE_NUMBER.test(v)) ? `'${v.replaceAll("'", "''")}'` : v;
  if (typeof v === 'bigint') return String(v);
  if (typeof v === 'number') return showReal(v);
  return `X'${Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('hex').toUpperCase()}'`;
}

/** As SQLite writes it, with a point to tell 1.0 from 1, but with every digit that counts. */
function showReal(v: number): string {
  if (!Number.isFinite(v)) return v > 0 ? 'Inf' : '-Inf';
  if (Object.is(v, -0)) return '-0.0';
  const text = String(v);
  return text.includes('.') ? text : text.replace(/^-?\d+/, '$&.0');
}

function showBytes(hex: string, column: Column, decoder: TextDecoder): Value {
  let text: string;
  try { text = decoder.decode(Buffer.from(hex, 'hex')); } catch { return `CAST(X'${hex}' AS TEXT)`; }
  return show(text, column);
}
