/**
 * Everything that code writing a saved report may use. `Result` is left out on purpose: a report
 * writer takes a `SavedResult` and calls `assertSaved` on it before writing anything.
 */
export { tableName, type NotCheckedCode, type TableRef } from '../core/result.ts';
export { prepareSave, type OfferedColumn, type Preview, type SaveDraft } from './hide.ts';
export type { ColumnChoice } from './linked.ts';
export {
  assertSaved, SAVED_FORMAT,
  type SavedCell, type SavedColumn, type SavedFinding, type SavedLink, type SavedResult, type SavedRow, type SavedTable, type SavedUnmatched,
} from './saved.ts';
export { aboutLateRows, headlineOf, whyNothingChecked } from './words.ts';
