import { compare } from '../core/compare.ts';
import { problems, tableId, type Change, type Reading, type Result } from '../core/result.ts';

/** What one action changed so far. */
export interface Action {
  readonly result: Result;
  /**
   * For each of `result.changes`: how many milliseconds after the first changes its row was first seen, or null if
   * the row was among them. A row that was there and changed again later is not late.
   */
  readonly later: readonly (number | null)[];
  /** For each of `result.changes`: true if its table was already changing before the user's click. */
  readonly background: readonly boolean[];
  /**
   * When there was last something to tell: the changes outside `background` became different, a table changed
   * for the first time in this action, or the user asked.
   */
  readonly newsAt: number | null;
}

/** Follows one action through many readings, and remembers when each change was first seen. */
export class ActionLog {
  readonly #start: Reading;
  readonly #isBackground: (table: string) => boolean;
  #result: Result | null = null;
  /** For each change of `#result`: when its row was first seen. */
  #seenAt: number[] = [];
  /** How often each exact change was in the reading before. */
  #seen = new Map<string, number>();
  /** When each row was first seen in this action. Equal rows without a key have one time each. */
  readonly #firstSeen = new Map<string, number[]>();
  #newsAt: number | null = null;
  /** For each table: in how many readings its changes were different from the reading before. */
  readonly #stirs = new Map<string, number>();

  constructor(start: Reading, isBackground: (table: string) => boolean) {
    this.#start = start;
    this.#isBackground = isBackground;
  }

  /** Throws if the result can't be trusted. `isLate`: nobody looked for a while, so new rows may have come long before. */
  add(now: Reading, asked: boolean, isLate = false): Action {
    const result = trusted(this.#start, now);
    const seen = new Map<string, number>();
    for (const change of result.changes) seen.set(contents(change), (seen.get(contents(change)) ?? 0) + 1);
    // Different contents, or a change that was undone, means that something happened in the table.
    const stirred = new Set([...result.changes, ...this.#result?.changes ?? []]
      .filter((c) => seen.get(contents(c)) !== this.#seen.get(contents(c))).map((c) => tableId(c.table)));
    const seenAt = isLate ? this.#seenAt.reduce((a, b) => Math.min(a, b), now.at) : now.at;
    this.#seenAt = numbered(result.changes).map(({ id, nth }) => {
      const times = this.#firstSeen.get(id) ?? [];
      this.#firstSeen.set(id, times);
      return (times[nth] ??= seenAt);
    });
    if (asked || [...stirred].some((table) => !this.#isBackground(table) || !this.#stirs.has(table))) this.#newsAt = now.at;
    for (const table of stirred) this.#stirs.set(table, (this.#stirs.get(table) ?? 0) + 1);
    this.#seen = seen;
    this.#result = result;
    return this.#view(result);
  }

  /** The same changes again, after the user moved a table out of the background. */
  again(): Action | null {
    if (this.#result === null) return null;
    this.#newsAt = this.#result.to;
    return this.#view(this.#result);
  }

  /** True if the table kept changing during this action: one click does not usually do that. */
  keptChanging(table: string): boolean { return (this.#stirs.get(table) ?? 0) >= 2; }

  #view(result: Result): Action {
    const background = result.changes.map((c) => this.#isBackground(tableId(c.table)));
    const firstAt = this.#seenAt.reduce((first, time, i) => (background[i] ? first : Math.min(first, time)), Infinity);
    const later = this.#seenAt.map((time, i) => (background[i] || time <= firstAt ? null : time - firstAt));
    return { result, later, background, newsAt: this.#newsAt };
  }
}

const contents = (c: Change): string => JSON.stringify([tableId(c.table), c.kind, Object.entries(c.before ?? {}), Object.entries(c.after ?? {})]);

/**
 * Which row each change is about: its table and key, or all its contents if it has no complete key. `nth` tells
 * equal rows apart by counting.
 */
function numbered(changes: readonly Change[]): { id: string; nth: number }[] {
  const count = new Map<string, number>();
  return changes.map((c) => {
    const key = c.key && Object.entries(c.key);
    const id = key && key.every(([, value]) => value !== null) ? JSON.stringify([tableId(c.table), key]) : contents(c);
    const nth = count.get(id) ?? 0;
    count.set(id, nth + 1);
    return { id, nth };
  });
}

/** Positions of the changes in `now` whose rows `first` does not have. A row that only changed again is not among them. */
export function newRows(first: Result, now: Result): number[] {
  const known = new Set(numbered(first.changes).map(({ id, nth }) => `${nth} ${id}`));
  return numbered(now.changes).flatMap(({ id, nth }, at) => (known.has(`${nth} ${id}`) ? [] : at));
}

/** Compares, and refuses a result that breaks our own promise. */
export function trusted(before: Reading, after: Reading): Result {
  let result: Result;
  try { result = compare(before, after); } catch (e) {
    throw new Error('RowRipple could not compare the two readings, so there is no result to show. Please report this.', { cause: e });
  }
  const known = [before, after].flatMap((r) => [...r.tables, ...r.notChecked]).map((x) => x.table);
  const wrong = problems(result, known);
  if (wrong.length > 0) throw new Error(`RowRipple found a mistake in its own result, so it is not shown: ${wrong.join('; ')}. Please report this.`);
  return result;
}
