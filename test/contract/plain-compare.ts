/**
 * A small comparer written only for these tests, from the rules in `src/core/result.ts`. It is kept
 * apart from the product's comparer, so that one mistake can't hide in both.
 */
import { tableId, tableName, type Change, type Row, type TableRows } from '../../src/core/result.ts';
import type { Comparer } from './harness.ts';

const toRow = (t: TableRows, values: readonly (string | null)[]): Row => Object.fromEntries(t.columns.map((c, i) => [c, values[i]!]));
const identity = (row: Row, columns: readonly string[]): string => JSON.stringify(columns.map((c) => row[c]));

export const plainCompare: Comparer = (before, after) => {
  const notes: string[] = [];
  const unread = new Set([...before.notChecked, ...after.notChecked].map((n) => tableId(n.table)));
  const ids = new Set([...before.tables, ...after.tables].map((t) => tableId(t.table)).filter((id) => !unread.has(id)));
  const changes = [...ids].flatMap((id) => compareTable(
    before.tables.find((t) => tableId(t.table) === id),
    after.tables.find((t) => tableId(t.table) === id),
    notes,
  ));
  return { changes, notes };
};

function compareTable(old: TableRows | undefined, now: TableRows | undefined, notes: string[]): Change[] {
  const { table, key, columns: all } = (now ?? old)!;
  // A table without any column of the old one is another table.
  if (old && now && old.columns.length + now.columns.length > 0 && !now.columns.some((c) => old.columns.includes(c))) {
    notes.push(`${tableName(table)} has no column in common with the old table of that name. All rows are listed as removed or added.`);
    return [...compareTable(old, { ...old, rows: [] }, []), ...compareTable({ ...now, rows: [] }, now, [])];
  }
  const lone = old && now ? [...old.columns.filter((c) => !now.columns.includes(c)), ...now.columns.filter((c) => !old.columns.includes(c))] : [];
  if (lone.length > 0) notes.push(`${tableName(table)}: ${lone.join(', ')} was added or dropped, and not compared.`);
  if (old && !now) notes.push(`${tableName(table)} is no longer listed under this name (dropped, renamed or made a partition).`);
  for (const [i, c] of (now?.columns ?? []).entries()) {
    const was = old?.types?.[old.columns.indexOf(c)];
    const is = now?.types?.[i];
    if (was !== undefined && is !== undefined && was !== is) notes.push(`${tableName(table)}: the type of ${c} changed from ${was} to ${is}.`);
  }
  const columns = all.filter((c) => !lone.includes(c));
  const oldRows = old?.rows.map((r) => toRow(old, r)) ?? [];
  const nowRows = now?.rows.map((r) => toRow(now, r)) ?? [];

  // Equal whole rows cancel out one for one, so duplicates are counted.
  const waiting = new Map<string, Row[]>();
  for (const row of oldRows) {
    const id = identity(row, columns);
    waiting.set(id, [...(waiting.get(id) ?? []), row]);
  }
  const fresh = nowRows.filter((row) => !waiting.get(identity(row, columns))?.pop());
  const gone = [...waiting.values()].flat();

  const keyed = key.length > 0 && (!old || !now || JSON.stringify(old.key) === JSON.stringify(now.key));
  const keyOf = (row: Row): Row | null => (keyed ? Object.fromEntries(key.map((k) => [k, row[k]!])) : null);
  const changes: Change[] = [];
  for (const row of gone) {
    const at = keyed ? fresh.findIndex((f) => identity(f, key) === identity(row, key)) : -1;
    const [match] = at < 0 ? [] : fresh.splice(at, 1);
    changes.push(match
      ? { kind: 'changed', table, key: keyOf(row), before: row, after: match, changedColumns: columns.filter((c) => row[c] !== match[c]) }
      : { kind: 'removed', table, key: keyOf(row), before: row, after: null });
  }
  return [...changes, ...fresh.map((row): Change => ({ kind: 'added', table, key: keyOf(row), before: null, after: row }))];
}
