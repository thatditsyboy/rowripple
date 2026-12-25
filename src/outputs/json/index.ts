import type { Result } from '../../core/result.ts';

/**
 * What `rowripple run --json` writes: a Result (see core/result.ts), plus how the command ended.
 *
 *   format      1. It goes up when an older program would misread the file. New fields may appear without that.
 *   database    "postgres" or "sqlite"
 *   from, to    when the two readings were taken, in milliseconds since 1970
 *   checked     [{ table: { schema, name }, rowsBefore, rowsAfter }]
 *   notChecked  [{ table, code, reason }]. Nothing is known about changes in these tables.
 *   views       [{ schema, name }]
 *   changes     [{ table, kind: "added" | "removed" | "changed", key, before, after, changedColumns? }]
 *               key, before and after map column names to text, or to null for a missing value.
 *               before is null for "added", after for "removed". key is null without a primary key.
 *   links       [{ from, fromColumns, to, toColumns }], the foreign keys
 *   findings    [{ rule, table, changes, message }], where changes holds positions in the list above
 *   notes       sentences for a person
 *   run         { exitCode, settleSeconds, late }, where late holds the positions of the rows that
 *               were first seen after the wait of --settle. A row that only changed again is not among them
 */
export interface RunResult extends Result {
  readonly run: { readonly exitCode: number; readonly settleSeconds: number; readonly late: readonly number[] };
}

/** Invisible characters are written as \u escapes: the same data, but harmless on a screen. */
export const resultJson = (result: RunResult): string =>
  `${JSON.stringify(result, null, 2).replace(/(?!\n)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) => c.split('').map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''))}\n`;
