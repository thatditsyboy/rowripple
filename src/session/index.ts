import { compare } from '../core/compare.ts';
import { problems, type Reader, type Reading, type Result } from '../core/result.ts';

export interface SessionState {
  readonly startedAt: number;
  readonly tablesRead: number;
  readonly tablesNotChecked: number;
  /** What changed since the starting point. Null until the first check. */
  readonly result: Result | null;
  /** The finished action before this one, as its closing reading saw it. */
  readonly previous: Result | null;
}

export interface Session {
  state(): SessionState;
  checkNow(): Promise<void>;
  startNext(): Promise<void>;
}

/** Takes the first reading. The session does not own the reader: whoever opened it closes it. */
export async function startSession(reader: Reader): Promise<Session> {
  let start = await reader.read();
  let result: Result | null = null;
  let previous: Result | null = null;

  // One step at a time: two readings at once could finish in the wrong order.
  let queue: Promise<unknown> = Promise.resolve();
  const inTurn = (step: () => Promise<void>): Promise<void> => {
    const done = queue.then(step);
    queue = done.catch(() => {});
    return done;
  };

  return {
    state: () => ({ startedAt: start.at, tablesRead: start.tables.length, tablesNotChecked: start.notChecked.length, result, previous }),
    checkNow: () => inTurn(async () => { result = trusted(start, await reader.read()); }),
    startNext: () => inTurn(async () => {
      // One reading closes this action and opens the next, so no change can fall in between.
      const closing = await reader.read();
      previous = trusted(start, closing);
      start = closing;
      result = null;
    }),
  };
}

function trusted(before: Reading, after: Reading): Result {
  const result = compare(before, after);
  const known = [before, after].flatMap((r) => [...r.tables, ...r.notChecked]).map((x) => x.table);
  const wrong = problems(result, known);
  if (wrong.length > 0) throw new Error(`RowRipple found a mistake in its own result, so it is not shown: ${wrong.join('; ')}. Please report this.`);
  return result;
}
