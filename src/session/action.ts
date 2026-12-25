import { compare } from '../core/compare.ts';
import { problems, tableId, type Change, type Reading, type Result } from '../core/result.ts';

/** What one action changed so far. */
export interface Action {
  readonly result: Result;
  /** For each of `result.changes`: how many milliseconds after the first changes it was seen, or null if it came with them. */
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
  /** For each change of `#result`: when it was first seen. */
  #seenAt: number[] = [];
  #seen = new Map<string, number[]>();
  #newsAt: number | null = null;
  /** For each table: in how many readings its changes were different from the reading before. */
  readonly #stirs = new Map<string, number>();

  constructor(start: Reading, isBackground: (table: string) => boolean) {
    this.#start = start;
    this.#isBackground = isBackground;
  }

  /** Throws if the result can't be trusted. */
  add(now: Reading, asked: boolean): Action {
    const result = trusted(this.#start, now);
    const seen = new Map<string, number[]>();
    const stirred = new Set<string>();
    this.#seenAt = result.changes.map((change) => {
      const id = identity(change);
      const times = seen.get(id) ?? [];
      const known = this.#seen.get(id)?.[times.length];
      if (known === undefined) stirred.add(tableId(change.table));
      times.push(known ?? now.at);
      seen.set(id, times);
      return times.at(-1)!;
    });
    // A change that was undone leaves fewer than before.
    for (const change of this.#result?.changes ?? []) {
      const id = identity(change);
      if ((seen.get(id)?.length ?? 0) < this.#seen.get(id)!.length) stirred.add(tableId(change.table));
    }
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

/** Equal rows of a table without a key are told apart only by counting them. */
const identity = (c: Change): string => JSON.stringify([tableId(c.table), c.kind, Object.entries(c.before ?? {}), Object.entries(c.after ?? {})]);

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
