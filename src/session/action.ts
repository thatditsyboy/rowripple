import { compare } from '../core/compare.ts';
import { problems, tableId, type Change, type Reading, type Result } from '../core/result.ts';

/** What one action changed so far. */
export interface Action {
  readonly result: Result;
  /** For each of `result.changes`: how many milliseconds after the first changes it was seen, or null if it came with them. */
  readonly later: readonly (number | null)[];
  /** For each of `result.changes`: true if its table was already changing before the user's click. */
  readonly background: readonly boolean[];
  /** When the changes outside `background` last became different, or when the user last asked. */
  readonly newsAt: number | null;
}

/** Follows one action through many readings, and remembers when each change was first seen. */
export function followAction(start: Reading, noisy: ReadonlySet<string>): (now: Reading, asked: boolean) => Action {
  let seen = new Map<string, number[]>();
  let firstAt: number | null = null;
  let newsAt: number | null = null;
  let size = 0;
  return (now, asked) => {
    const result = trusted(start, now);
    const background = result.changes.map((c) => noisy.has(tableId(c.table)));
    const next = new Map<string, number[]>();
    let isNews = asked;
    const at = result.changes.map((change, i) => {
      const id = identity(change);
      const times = next.get(id) ?? [];
      const known = seen.get(id)?.[times.length];
      isNews ||= known === undefined && !background[i];
      times.push(known ?? now.at);
      next.set(id, times);
      return times.at(-1)!;
    });
    const newSize = background.filter((b) => !b).length;
    isNews ||= newSize !== size;
    size = newSize;
    seen = next;
    if (firstAt === null && size > 0) firstAt = now.at;
    if (isNews) newsAt = now.at;
    const later = at.map((time, i) => (background[i] || firstAt === null || time <= firstAt ? null : time - firstAt));
    return { result, later, background, newsAt };
  };
}

/** Equal rows of a table without a key are told apart only by counting them. */
const identity = (c: Change): string => JSON.stringify([tableId(c.table), c.kind, Object.entries(c.before ?? {}), Object.entries(c.after ?? {})]);

export function trusted(before: Reading, after: Reading): Result {
  const result = compare(before, after);
  const known = [before, after].flatMap((r) => [...r.tables, ...r.notChecked]).map((x) => x.table);
  const wrong = problems(result, known);
  if (wrong.length > 0) throw new Error(`RowRipple found a mistake in its own result, so it is not shown: ${wrong.join('; ')}. Please report this.`);
  return result;
}
