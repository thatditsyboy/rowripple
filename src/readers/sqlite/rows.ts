import { TextDecoder } from 'node:util';
import type { NotCheckedCode, Value } from '../../core/result.ts';
import type { DatabaseSync } from './driver.ts';

/** Why one table can't be read. The message is shown to the user. */
export class Obstacle extends Error {
  readonly code: NotCheckedCode;
  constructor(code: NotCheckedCode, message: string) { super(message); this.code = code; }
}

/** Counts roughly how much memory the rows of one reading take. */
export class Room {
  #used = 0;
  readonly #limit: number;
  constructor(limit: number) { this.#limit = limit; }
  add(row: readonly Value[]): void {
    this.#used += row.reduce((sum, v) => sum + 32 + (v?.length ?? 0), 64);
    if (this.#used > this.#limit) throw new Obstacle('too-large', 'it is too large to hold in memory');
  }
  mark(): number { return this.#used; }
  release(mark: number): void { this.#used = mark; }
}

export interface Column {
  readonly name: string;
  /** SQLite turns numbers into text here, so digits are always text. */
  readonly textOnly: boolean;
}

type Cell = null | bigint | number | string | Uint8Array;

export const quoteName = (name: string): string => `"${name.replaceAll('"', '""')}"`;

export function readRows(db: DatabaseSync, table: string, columns: readonly Column[], room: Room): Value[][] {
  const mark = room.mark();
  try {
    // SQLite converts UTF-16 for Node without a sign of what was not valid.
    const encoding = String(db.prepare('PRAGMA encoding').get()!['encoding']);
    const rows = encoding === 'UTF-8' ? readQuickly(db, table, columns, room) : undefined;
    if (rows) return rows;
    room.release(mark);
    return readBytes(db, table, columns, room, new TextDecoder(encoding, { fatal: true, ignoreBOM: true }));
  } catch (e) {
    room.release(mark);
    throw e;
  }
}

/** Returns undefined at the first text that Node can't show exactly: it stops at a zero character and replaces bytes that aren't text. */
function readQuickly(db: DatabaseSync, table: string, columns: readonly Column[], room: Room): Value[][] | undefined {
  const names = columns.map((c) => quoteName(c.name));
  const hasZero = anyOf(names.map((n) => `(typeof(${n}) = 'text' AND instr(${n}, char(0)) > 0)`));
  const rows: Value[][] = [];
  for (const cells of select(db, [...names, hasZero], table)) {
    if (cells.pop() !== 0n || cells.some((v) => typeof v === 'string' && v.includes('\uFFFD'))) return undefined;
    const row = cells.map((v, i) => show(v, columns[i]!));
    room.add(row);
    rows.push(row);
  }
  return rows;
}

function readBytes(db: DatabaseSync, table: string, columns: readonly Column[], room: Room, decoder: TextDecoder): Value[][] {
  const rows: Value[][] = [];
  // The only text that comes back is the hex form of a text.
  const list = columns.map(({ name }) => quoteName(name)).map((n) => `CASE typeof(${n}) WHEN 'text' THEN hex(${n}) ELSE ${n} END`);
  for (const cells of select(db, list, table)) {
    const row = cells.map((v, i) => (typeof v === 'string' ? showBytes(v, columns[i]!, decoder) : show(v, columns[i]!)));
    room.add(row);
    rows.push(row);
  }
  return rows;
}

function select(db: DatabaseSync, list: readonly string[], table: string): Iterable<Cell[]> {
  const query = db.prepare(`SELECT ${list.join(', ')} FROM main.${quoteName(table)} NOT INDEXED`);
  query.setReadBigInts(true);
  query.setReturnArrays(true);
  return query.iterate() as Iterable<unknown> as Iterable<Cell[]>;
}

/** In halves, because SQLite limits how deep an expression may go. */
function anyOf(conditions: readonly string[]): string {
  if (conditions.length < 3) return conditions.join(' OR ');
  const half = conditions.length >> 1;
  return `(${anyOf(conditions.slice(0, half))}) OR (${anyOf(conditions.slice(half))})`;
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
