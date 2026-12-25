import { tableId } from '../core/result.ts';
import type { SavedResult, SavedRow } from './saved.ts';

/** Sentences that every saved form of a report has to say alike. They hold no names, so they need no escaping. */

const count = (n: number, what: string): string => `${n.toLocaleString('en')} ${what}${n === 1 ? '' : 's'}`;
const tablesOf = (rows: readonly SavedRow[]): string => count(new Set(rows.map((r) => tableId(r.table))).size, 'table');

export function headlineOf({ rows, checked, notChecked }: SavedResult): string {
  const own = rows.filter((r) => !r.background);
  if (own.length > 0) return `${count(own.length, 'row')} changed in ${tablesOf(own)} during one action`;
  if (rows.length > 0) return `${count(rows.length, 'row')} changed, only in ${tablesOf(rows)} that ${tablesOf(rows) === '1 table' ? 'was' : 'were'} already changing before the action`;
  if (checked.length > 0) return 'No rows changed in the tables that were checked';
  return notChecked.length > 0 ? 'Nothing could be checked' : 'The database had no tables to check';
}

/** Null if at least one table was checked, or if there was none. */
export function whyNothingChecked({ checked, notChecked }: SavedResult): string | null {
  if (checked.length > 0 || notChecked.length === 0) return null;
  const reasons = new Map<string, number>();
  for (const { reason } of notChecked) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  const why = [...reasons].sort((a, b) => b[1] - a[1]).map(([reason, n]) => (reasons.size === 1 ? reason : `${count(n, 'table')}: ${reason}`)).join(' ');
  return `This report can't say whether anything changed. The reason: ${why}`;
}

/** Null if no row of the action came late. */
export function aboutLateRows({ rows }: SavedResult): string | null {
  const late = rows.filter((r) => r.late && !r.background).length;
  if (late === 0) return null;
  return `${count(late, 'row')} arrived later than the first changes. ${late === 1 ? 'It' : 'They'} may belong to the action, or come from something else, such as a background job.`;
}
