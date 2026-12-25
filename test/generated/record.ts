/**
 * The independent record: what each table holds, worked out from the changes alone. Nothing here
 * ever asks the database.
 */
import type { Reading, TableRef, Value } from '../../src/core/result.ts';
import type { Random } from './random.ts';

export interface Kind {
  readonly name: string;
  /** Values as a reading must show them. */
  readonly values: readonly string[];
  /** Whether the database finds a value by exactly this text, so that rows can be looked up by it. */
  readonly exact: boolean;
  /** Turns a shown value back into SQL. */
  sql(shown: string): string;
}

const quoted = (s: string): string => `'${s.replaceAll("'", "''")}'`;
const kind = (name: string, exact: boolean, values: readonly string[], sql = quoted): Kind => ({ name, values, exact, sql });
const small = Array.from({ length: 24 }, (_, i) => String(i - 6));
const TEXTS = ['', ' ', 'NULL', 'null', 'a', 'A', 'a ', '\u00e9', 'e\u0301', "it's", '"', '👍', 'x\ny', '42', 'back\\slash', '1.0', '1'];
const HUGE = Array.from({ length: 6 }, (_, i) => `900719925474099${i}`);

export const POSTGRES_KINDS: readonly Kind[] = [
  kind('integer', true, small), kind('bigint', true, HUGE), kind('text', true, TEXTS), kind('boolean', true, ['true', 'false']),
  kind('numeric', false, ['1', '1.0', '1.00', '0.1', '-0.5', '12345678901234567890.123', 'NaN']),
  kind('double precision', false, ['0.1', '0.3', '0.30000000000000004', '-0', '0', '1e+21']),
  kind('jsonb', false, ['1', '"1"', 'null', '{"a": 1}', '{"a": 1.0}', '[]']), kind('bytea', false, ['\\x', '\\x00', '\\x00ff', '\\x00fe']),
];
export const SQLITE_KINDS: readonly Kind[] = [
  kind('integer', true, small, String), kind('bigint', true, HUGE, String), kind('text', true, TEXTS),
  kind('real', false, ['0.1', '0.3', '0.30000000000000004', '-1.5'], String), kind('blob', false, ["X''", "X'00'", "X'00FF'", "X'3432'"], String),
  // A column without a type keeps each value's own type. Text that looks like a number is shown in quotes.
  kind('', false, ['42', "'42'", 'a', "X'3432'", '1.5', "'1.5'"], (s) => (/^(-?[\d.]+|X?'.*')$/.test(s) ? s : quoted(s))),
];

export interface Column { name: string; kind: Kind; /** Set if the database works it out: twice the value of that column. */ twiceOf?: string }
export interface Table {
  readonly uid: number;
  ref: TableRef;
  columns: Column[];
  key: string[];
  /** Name of the key's constraint, if it can be dropped by name. */
  keyName?: string;
  rows: Value[][];
  /** Set for a partitioned table. Rows below 5 in `column` are in `low`, if that is still attached. */
  parts?: { column: string; low: TableRef | null };
  /** Set for a partition that was taken out of its parent. */
  cameFrom?: { parent: number; column: string };
}

export const cloned = (t: Table): Table => ({ ...t, columns: t.columns.map((c) => ({ ...c })), key: [...t.key], rows: t.rows.map((r) => [...r]), ...(t.parts && { parts: { ...t.parts } }) });
export const at = (t: Table, column: string): number => t.columns.findIndex((c) => c.name === column);

export const LOW = 5;
export const isLow = (t: Table, column: string, row: readonly Value[]): boolean => { const v = row[at(t, column)]; return v !== null && v !== undefined && Number(v) < LOW; };

/** Works out the columns that the database fills in by itself. */
export function complete(t: Table, row: Value[]): Value[] {
  for (const [i, c] of t.columns.entries()) if (c.twiceOf !== undefined) { const v = row[at(t, c.twiceOf)]; row[i] = v === null || v === undefined ? null : String(Number(v) * 2); }
  return row;
}

let spare = 0;
/** Starts the numbering of spare keys again, so that a seed always gives the same values. */
export const restart = (): void => { spare = 0; };
const keyText = (t: Table, row: readonly Value[]): string => JSON.stringify(t.key.map((k) => row[at(t, k)]));

export function freshRow(t: Table, random: Random): Value[] {
  const make = (c: Column): Value => (!t.key.includes(c.name) && random.chance(20) ? null : random.pick(c.kind.values));
  const row = complete(t, t.columns.map(make));
  return t.key.length > 0 ? withFreeKey(t, row, random) : row;
}

/** Changes the key of `row` until no row of the table has it. */
export function withFreeKey(t: Table, row: Value[], random: Random): Value[] {
  const taken = new Set(t.rows.map((r) => keyText(t, r)));
  for (let tries = 0; taken.has(keyText(t, row)); tries++) {
    const k = random.pick(t.key);
    const { kind: type } = t.columns[at(t, k)]!;
    row[at(t, k)] = tries < 5 || type.name === 'boolean' ? random.pick(type.values) : type.name === 'text' ? `k${++spare}` : String(1000 + ++spare);
  }
  return complete(t, row);
}

/** The record in the form of a reading, so that it can be compared by the test comparer. */
export const asReading = (database: Reading['database'], tables: readonly Table[], muted: readonly TableRef[]): Reading => {
  const silent = new Set(muted.map((m) => JSON.stringify(m)));
  const isMuted = (t: Table): boolean => silent.has(JSON.stringify(t.ref));
  return {
    database, at: 0, links: [], views: [], notes: [],
    tables: tables.filter((t) => !isMuted(t)).map((t) => ({ table: t.ref, columns: t.columns.map((c) => c.name), types: t.columns.map((c) => c.kind.name), key: t.key, rows: t.rows })),
    notChecked: tables.filter(isMuted).map((t) => ({ table: t.ref, code: 'muted', reason: 'muted' })),
  };
};
