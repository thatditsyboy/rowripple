import type { NotCheckedCode, Result } from '../core/result.ts';

/**
 * What may leave this computer. Reports accept this type and never a `Result`.
 *
 * It has no field for a hidden value, its length, its type or its place in an order, so a report
 * can't show one by mistake. Only `prepareSave` in `hide.ts` makes it. The compiler refuses a plain
 * `Result`, but not a copy with something added, so every writer must call `assertSaved` first.
 */

declare const madeByPrepareSave: unique symbol;

/** Names as they may be shown. A name that looks like data is replaced by a stand-in such as "[hidden table 1]". */
export interface SavedTable { readonly schema: string | null; readonly name: string }

export type SavedCell =
  /** There was no such row, or no such column, at that moment. */
  | { readonly state: 'absent' }
  | { readonly state: 'missing' }
  /** There is a value, and it is hidden. */
  | { readonly state: 'set' }
  /** The user ticked this column. */
  | { readonly state: 'shown'; readonly value: string };

export interface SavedColumn {
  readonly column: string;
  /** False only for the key of a changed row, which is listed so that the user can choose to show it. */
  readonly changed: boolean;
  readonly before: SavedCell;
  readonly after: SavedCell;
}

export interface SavedRow {
  readonly table: SavedTable;
  /** Such as "orders row 1". The numbers follow a random order, never the order in the database. */
  readonly label: string;
  readonly kind: 'added' | 'removed' | 'changed';
  /** True if the table was already changing before the action. It says nothing about this row or when that was. */
  readonly background: boolean;
  /** True if the row was first seen after the first changes of the action. How much later is never said. */
  readonly late: boolean;
  /** Every column of an added or removed row. For a changed row, only its key and what changed. */
  readonly columns: readonly SavedColumn[];
}

export interface SavedLink {
  readonly from: SavedTable; readonly fromColumns: readonly string[];
  readonly to: SavedTable; readonly toColumns: readonly string[];
}

export interface SavedFinding {
  readonly rule: 'same-row-added-twice';
  readonly table: SavedTable;
  /** Labels of the rows it is about. */
  readonly rows: readonly string[];
  readonly message: string;
}

/** A table whose edited rows may be listed as one removed and one added row. */
export interface SavedUnmatched { readonly table: SavedTable; readonly message: string }

export const SAVED_FORMAT = 1;

export interface SavedResult {
  readonly [madeByPrepareSave]: true;
  readonly format: typeof SAVED_FORMAT;
  readonly database: Result['database'];
  readonly checked: readonly SavedTable[];
  readonly notChecked: readonly { readonly table: SavedTable; readonly code: NotCheckedCode; readonly reason: string }[];
  readonly views: readonly SavedTable[];
  readonly rows: readonly SavedRow[];
  /** Links the database declares between changed tables. They never say which row belongs to which. */
  readonly links: readonly SavedLink[];
  readonly findings: readonly SavedFinding[];
  readonly unmatched: readonly SavedUnmatched[];
  /** True if the live page had notes. Their text is left out because it can quote the database. */
  readonly notesLeftOut: boolean;
}

const sealed = new WeakSet<object>();

/** Freezes a finished report and remembers it. For `prepareSave` only, so `index.ts` doesn't export it. */
export function seal(report: Omit<SavedResult, symbol>): SavedResult {
  freezeDeeply(report);
  sealed.add(report);
  return report as SavedResult;
}

/** Throws unless `value` is the very object that `prepareSave` made. A copy could hold anything. */
export function assertSaved(value: unknown): asserts value is SavedResult {
  if (typeof value !== 'object' || value === null || !sealed.has(value)) {
    throw new Error('Nothing was saved, because this report did not come from the save screen. Open the save screen again and save from there.');
  }
}

function freezeDeeply(value: unknown): void {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return;
  Object.freeze(value);
  Object.values(value).forEach(freezeDeeply);
}
