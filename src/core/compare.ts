import { findSameRowAddedTwice } from './findings.ts';
import { FORMAT, tableId, tableName, type Change, type Compare, type Link, type NotChecked, type Reading, type Result, type Row, type TableRef, type TableRows, type Value } from './result.ts';

type Cells = readonly Value[];
interface Differences { readonly removed: Cells[]; readonly changed: [before: Cells, after: Cells][]; readonly added: Cells[] }

export const compare: Compare = (before, after) => {
  if (before.database !== after.database) throw new Error('The two readings come from different kinds of database.');
  const notChecked = mergeNotChecked(before, after);
  const left = byId(before.tables);
  const right = byId(after.tables);
  const checked: { table: TableRef; rowsBefore: number; rowsAfter: number }[] = [];
  const changes: Change[] = [];
  const notes = [...before.notes, ...after.notes];

  for (const [id, { table }] of new Map([...left, ...right])) {
    if (notChecked.has(id)) continue;
    const b = left.get(id);
    const a = right.get(id);
    checked.push({ table, rowsBefore: b?.rows.length ?? 0, rowsAfter: a?.rows.length ?? 0 });
    if (b && a) compareTable(b, a, changes, notes);
    else if (a) {
      notes.push(`${tableName(table)} was not listed under this name before (created, renamed or no longer a partition). All its rows are listed as added.`);
      compareTable({ ...a, rows: [] }, a, changes, notes);
    } else if (b) {
      notes.push(`${tableName(table)} is no longer listed under this name (dropped, renamed or made a partition). All its rows are listed as removed.`);
      compareTable(b, { ...b, rows: [] }, changes, notes);
    }
  }

  const views = new Map([...before.views, ...after.views].map((v) => [tableId(v), v]));
  for (const id of [...left.keys(), ...right.keys(), ...notChecked.keys()]) views.delete(id);
  const result: Result = {
    format: FORMAT, database: after.database, from: before.at, to: after.at,
    checked, notChecked: [...notChecked.values()], views: [...views.values()],
    changes, links: mergeLinks([...before.links, ...after.links]), findings: [], notes: [...new Set(notes)],
  };
  return { ...result, findings: findSameRowAddedTwice(result, mayHoldOldRows(left, right)) };
};

/**
 * Tables whose added rows may have been in the database all along: a table that was renamed, and a
 * table that took in another one as a partition. A partition has the same columns as its parent, so a
 * table that vanished puts every table with its columns in doubt.
 */
function mayHoldOldRows(left: ReadonlyMap<string, TableRows>, right: ReadonlyMap<string, TableRows>): Set<string> {
  const shape = (t: TableRows): string => JSON.stringify(t.columns.toSorted());
  const vanished = new Set([...left].filter(([id]) => !right.has(id)).map(([, t]) => shape(t)));
  return new Set([...right].filter(([id, t]) => !left.has(id) || vanished.has(shape(t)) || !t.columns.some((c) => left.get(id)!.columns.includes(c))).map(([id]) => id));
}

const byId = <T extends { readonly table: TableRef }>(items: readonly T[]): Map<string, T> => new Map(items.map((i) => [tableId(i.table), i]));

/** A link dropped in between still counts: two columns it joined show the same values in the result. */
const mergeLinks = (links: readonly Link[]): Link[] =>
  [...new Map(links.map((l) => [JSON.stringify([tableId(l.from), l.fromColumns, tableId(l.to), l.toColumns]), l])).values()];

/** One failed reading is enough: without both sides there is nothing to compare. */
function mergeNotChecked(before: Reading, after: Reading): Map<string, NotChecked> {
  const first = byId(before.notChecked);
  const second = byId(after.notChecked);
  const merged = new Map([...first, ...second]);
  for (const [id, entry] of merged) {
    if (entry.code === 'muted' || (first.has(id) && second.has(id))) continue;
    merged.set(id, { ...entry, reason: `${entry.reason} (${first.has(id) ? 'first' : 'second'} reading only)` });
  }
  return merged;
}

function compareTable(b: TableRows, a: TableRows, changes: Change[], notes: string[]): void {
  const table = a.table;
  const name = tableName(table);
  const shared = a.columns.filter((c) => b.columns.includes(c));
  // Without a common column all rows would look alike and cancel out by their number.
  if (shared.length === 0 && a.columns.length + b.columns.length > 0) {
    notes.push(`${name} has no column in common with the table of that name in the first reading. All its old rows are listed as removed and all its new rows as added.`);
    compareTable(b, { ...b, rows: [] }, changes, []);
    compareTable({ ...a, rows: [] }, a, changes, []);
    return;
  }
  const gone = b.columns.filter((c) => !shared.includes(c));
  const extra = a.columns.filter((c) => !shared.includes(c));
  if (gone.length > 0 || extra.length > 0) {
    const what = [extra.length > 0 ? `added ${extra.join(', ')}` : '', gone.length > 0 ? `removed ${gone.join(', ')}` : ''].filter(Boolean).join('; ');
    notes.push(`The columns of ${name} changed between the readings: ${what}. Those columns were not compared; rows are compared by the columns that both readings have.`);
  }
  for (const column of shared) {
    const [was, is] = [b, a].map((t) => t.types?.[t.columns.indexOf(column)]);
    if (was !== undefined && is !== undefined && was !== is) notes.push(`The type of ${column} in ${name} changed from ${was} to ${is} between the readings. Its values were compared as text.`);
  }
  const sameKey = a.key.length === b.key.length && a.key.every((k) => b.key.includes(k));
  if (!sameKey) notes.push(`The primary key of ${name} changed between the readings. Its rows are matched by their full contents.`);
  const key = sameKey ? a.key : [];

  const left = sideOf(b, shared, key);
  const right = sideOf(a, shared, key);
  const byKey = key.length > 0 ? matchByKey(left, right) : undefined;
  const found = byKey ?? matchWhole(left, right);

  const keyOf = (row: Row): Row | null => (key.length > 0 ? Object.fromEntries(key.map((k) => [k, row[k] ?? null])) : null);
  for (const cells of found.removed) { const before = toRow(b, cells); changes.push({ table, kind: 'removed', key: keyOf(before), before, after: null }); }
  for (const [old, now] of found.changed) {
    const before = toRow(b, old);
    const after = toRow(a, now);
    changes.push({ table, kind: 'changed', key: keyOf(after), before, after, changedColumns: shared.filter((_, i) => old[left.shared[i]!] !== now[right.shared[i]!]) });
  }
  for (const cells of found.added) { const after = toRow(a, cells); changes.push({ table, kind: 'added', key: keyOf(after), before: null, after }); }

  // Only worth saying when it explains why an edit looks like two changes.
  if (sameKey && !byKey && found.removed.length + found.added.length > 0) {
    notes.push(key.length === 0
      ? `${name} has no primary key. An edited row shows as one removed and one added.`
      : `${name} has rows that share a primary key. Its rows are matched by their full contents.`);
  }
}

const toRow = (t: TableRows, cells: Cells): Row => Object.fromEntries(t.columns.map((c, i) => [c, cells[i] ?? null]));

/** One reading of a table, with the positions of the columns to compare and of the key. */
interface Side { readonly rows: readonly Cells[]; readonly shared: readonly number[]; readonly key: readonly number[] }
const sideOf = (t: TableRows, shared: readonly string[], key: readonly string[]): Side => ({
  rows: t.rows, shared: shared.map((c) => t.columns.indexOf(c)), key: key.map((c) => t.columns.indexOf(c)),
});

/** Returns undefined if a key is not unique, because then it can't tell which row is which. */
function matchByKey(before: Side, after: Side): Differences | undefined {
  const left = indexByKey(before);
  const right = indexByKey(after);
  if (!left || !right) return undefined;
  // SQLite allows NULL in a primary key, on any number of rows. Such a key names no row.
  const rest = matchWhole({ ...before, rows: left.keyless }, { ...after, rows: right.keyless });
  const removed: Cells[] = [];
  const changed: [Cells, Cells][] = [];
  for (const [id, old] of left.rows) {
    const now = right.rows.get(id);
    if (!now) removed.push(old);
    else if (before.shared.some((at, i) => old[at] !== now[after.shared[i]!])) changed.push([old, now]);
  }
  const added = [...right.rows].filter(([id]) => !left.rows.has(id)).map(([, row]) => row);
  return { removed: [...removed, ...rest.removed], changed, added: [...added, ...rest.added] };
}

function indexByKey({ rows: all, key }: Side): { rows: Map<string, Cells>; keyless: Cells[] } | undefined {
  const rows = new Map<string, Cells>();
  const keyless: Cells[] = [];
  for (const row of all) {
    const values = key.map((i) => row[i] ?? null);
    if (values.includes(null)) { keyless.push(row); continue; }
    const id = values.length === 1 ? values[0]! : JSON.stringify(values);
    if (rows.has(id)) return undefined;
    rows.set(id, row);
  }
  return { rows, keyless };
}

/** Equal rows cancel out one for one; what is left was removed or added. */
function matchWhole(before: Side, after: Side): Differences {
  const idOf = (row: Cells, { shared }: Side): string => JSON.stringify(shared.map((i) => row[i]));
  const waiting = new Map<string, number>();
  /** True, and one fewer waiting, if an equal row still waits. */
  const take = (id: string): boolean => {
    const n = waiting.get(id) ?? 0;
    if (n > 0) waiting.set(id, n - 1);
    return n > 0;
  };
  for (const row of after.rows) { const id = idOf(row, after); waiting.set(id, (waiting.get(id) ?? 0) + 1); }
  const removed = before.rows.filter((row) => !take(idOf(row, before)));
  const added = after.rows.filter((row) => take(idOf(row, after)));
  return { removed, changed: [], added };
}
