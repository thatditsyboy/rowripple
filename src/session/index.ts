import { setTimeout as wait } from 'node:timers/promises';
import { tableId, type NotChecked, type Reader, type Reading, type TableRef } from '../core/result.ts';
import { ActionLog, trusted, type Action } from './action.ts';
import { followSignal } from './activity.ts';
import { mustExist, tablesCalled } from './named.ts';

export type { Action } from './action.ts';

/** All in milliseconds. */
export const TIMING = {
  look: 100,
  /** After this long without activity, look only this often. */
  idleAfter: 60_000,
  idleLook: 1000,
  retry: 1000,
  /** How long to watch before the user may click, in two halves, to learn which tables change by themselves. */
  quietWatch: 3000,
  /** Read once this long has passed without activity... */
  quiet: 1000,
  /** ...or this long after the first activity, if it never stops. */
  patience: 4000,
  /** Without a signal: read this often, but only if a reading is quick. */
  timer: 2000,
  longestRest: 10_000,
  quickReading: 500,
};
/**
 * After a reading that found nothing new, rest for this many times as long as it took. On some servers the
 * activity elsewhere never stops. After news, once as long is enough: the user may well click again.
 */
const REST = 4;
/** Without a signal: stop reading by itself after this many slow readings in a row. One can just be bad luck. */
const MOST_SLOW = 3;
/** Stop trying a table after it was too large or too slow this often. The first time, the disk may just have been cold. */
const MOST_TRIES = 2;

export interface SessionState {
  readonly phase: 'getting-ready' | 'ready';
  /** What makes RowRipple read by itself. `off`: only "Check now" does. `lost`: trying to get the signal back. */
  readonly watching: 'signal' | 'timer' | 'lost' | 'off';
  readonly reading: boolean;
  /** Of the starting point. Null until the first reading. */
  readonly start: { readonly at: number; readonly tables: number; readonly notChecked: readonly NotChecked[] } | null;
  /** Null until a reading was compared with the starting point, and after a result that could not be trusted: see `error`. */
  readonly action: Action | null;
  /** The finished action before this one, as its closing reading saw it. */
  readonly previous: Action | null;
  /** Why the finished action has no result to show in `previous`, as one plain sentence. */
  readonly previousError?: string | null;
  readonly muted: readonly TableRef[];
  /** Why the last reading failed or gave no result, as one plain sentence. */
  readonly error: string | null;
}

export interface Session {
  /** Fails if the first reading fails: then there is nothing to compare with. */
  readonly ready: Promise<void>;
  state(): SessionState;
  /** Calls `listener` after every change of the state. Returns a function that ends this. */
  onChange(listener: () => void): () => void;
  checkNow(): Promise<void>;
  startNext(): Promise<void>;
  /** Stops or resumes checking a table. Returns false if there is no such table. */
  mute(table: string, on: boolean): Promise<boolean>;
  /** Never puts a table in the background again. Returns false if there is no such table. */
  treatAsNormal(table: string): Promise<boolean>;
  /** Stops watching. The reader stays open: whoever opened it closes it. */
  close(): void;
}

/**
 * Starts at once with a first reading, and then reads whenever something may have been saved.
 * `patientWith` names tables that may take as long as they need.
 */
export function startSession(reader: Reader, timing: typeof TIMING = TIMING, patientWith: readonly string[] = []): Session {
  let state: SessionState = {
    phase: 'getting-ready', watching: reader.openSignal ? 'signal' : 'off', reading: false,
    start: null, action: null, previous: null, muted: [], error: null,
  };
  const listeners = new Set<() => void>();
  const set = (part: Partial<SessionState>): void => { state = { ...state, ...part }; for (const tell of listeners) tell(); };

  const stop = new AbortController();
  const sleep = (ms: number): Promise<void> => wait(ms, undefined, { signal: stop.signal });

  // Activity that no reading has covered yet, on a clock that never jumps.
  let firstMove: number | null = null;
  let lastMove = 0;
  let restUntil = 0;
  let took = 0;
  let slowReadings = 0;
  const noTimeLimit = patientWith.flatMap(tablesCalled);
  /** Tables past a limit, and how often in a row. Each try can cost seconds. */
  const pastLimit = new Map<string, { entry: NotChecked; tries: number }>();
  /** Tables that changed in both halves of the quiet watch. One early click rarely does that. */
  const restless = new Set<string>();
  /** Those of them that count as background in the action under way. */
  let background: ReadonlySet<string> = new Set();
  let starting: Reading;
  let log: ActionLog;

  /** Tables that this reading need not try: see `pastLimit`. Without a starting point there is nothing to compare. */
  const hopeless = (isStart: boolean): NotChecked[] => (isStart
    ? [...pastLimit.values()].filter((p) => p.tries >= MOST_TRIES).map((p) => p.entry)
    : starting.notChecked.filter(isPastLimit));

  const rest = (times: number): void => { restUntil = performance.now() + Math.min(took * times, timing.longestRest); };

  /** `isStart`: this reading becomes a starting point. */
  const read = async (isStart: boolean): Promise<Reading> => {
    const skipped = hopeless(isStart);
    const pending = firstMove;
    // Cleared before reading: what moves during a reading may be too late for it, and needs another one.
    firstMove = null;
    const began = performance.now();
    set({ reading: true });
    try {
      const reading = withReasons(await reader.read({ muted: [...state.muted, ...skipped.map((n) => n.table)], noTimeLimit }), skipped, state.muted);
      if (isStart) countTries(reading);
      set({ reading: false, error: null });
      return reading;
    } catch (e) {
      firstMove ??= pending;
      set({ reading: false, error: e instanceof Error ? e.message : 'The database could not be read. Try again.' });
      throw e;
    } finally {
      took = performance.now() - began;
      // No rest after a starting point: the user is about to click.
      rest(isStart ? 0 : 1);
      slowReadings = took <= timing.quickReading ? 0 : slowReadings + 1;
      if (!reader.openSignal) set({ watching: slowReadings < MOST_SLOW ? 'timer' : 'off' });
    }
  };
  const countTries = ({ notChecked }: Reading): void => {
    const before = new Map(pastLimit);
    pastLimit.clear();
    for (const entry of notChecked.filter(isPastLimit)) pastLimit.set(tableId(entry.table), { entry, tries: (before.get(tableId(entry.table))?.tries ?? 0) + 1 });
  };
  const begin = (start: Reading): void => {
    starting = start;
    log = new ActionLog(start, (table) => background.has(table));
    set({ start: { at: start.at, tables: start.tables.length, notChecked: start.notChecked }, action: null });
  };
  const check = async (asked: boolean): Promise<void> => {
    const now = await read(false);
    const action = add(now, asked);
    if (action?.newsAt !== now.at) rest(REST);
    set({ action });
  };
  /** A result that can't be trusted is not shown, and neither is the one before it: it is out of date. */
  const add = (now: Reading, asked: boolean): Action | null => {
    try { return explain(log.add(now, asked), starting, state.muted); } catch (e) {
      set({ error: (e as Error).message });
      return null;
    }
  };
  /** One half of the quiet watch. Returns the reading at its end and the tables that changed in it. */
  const quietHalf = async (from: Reading): Promise<{ end: Reading; changed: Set<string> }> => {
    // One look more than half: a save in the last moment must be noticed before the half ends.
    await sleep(timing.quietWatch / 2 + timing.look);
    if (firstMove === null && state.watching === 'signal') return { end: from, changed: new Set() };
    const end = await read(true);
    let changed = new Set<string>();
    try { changed = new Set(trusted(from, end).changes.map((c) => tableId(c.table))); } catch { /* the first result will say so */ }
    return { end, changed };
  };

  const getReady = async (): Promise<void> => {
    if (reader.openSignal) {
      await followSignal(() => reader.openSignal!(), {
        moved: () => { lastMove = performance.now(); firstMove ??= lastMove; },
        lost: () => { if (state.watching !== 'lost') set({ watching: 'lost' }); },
        found: () => set({ watching: 'signal' }),
      }, timing, sleep, stop.signal);
    }
    const opening = await read(true);
    mustExist(patientWith, opening);
    const first = await quietHalf(opening);
    const second = await quietHalf(first.end);
    for (const table of first.changed) if (second.changed.has(table)) restless.add(table);
    background = new Set(restless);
    begin(second.end);
    set({ phase: 'ready' });
  };

  const isDue = (): boolean => {
    const now = performance.now();
    if (now < restUntil) return false;
    if (state.watching === 'timer') return now >= restUntil + timing.timer;
    return state.watching === 'signal' && firstMove !== null && (now - lastMove >= timing.quiet || now - firstMove >= timing.patience);
  };
  const keepReading = async (): Promise<void> => {
    for (;;) {
      await sleep(timing.look / 2);
      // A failed reading is already in the state. The pause keeps a lasting fault from filling the server's log.
      // Asked twice: while it waited for its turn, another reading may have done its work.
      if (isDue()) await inTurn(async () => { if (isDue()) await check(false); }).catch(() => sleep(timing.retry));
    }
  };

  // One step at a time: two readings at once could finish in the wrong order.
  const ready = getReady();
  let queue: Promise<unknown> = ready;
  const inTurn = <T>(step: () => Promise<T>): Promise<T> => {
    const done = queue.then(step);
    queue = done.catch(() => {});
    return done;
  };
  // Ends when the session is closed, or if getting ready failed, which the owner sees through `ready`.
  ready.then(keepReading).catch(() => {});

  const find = (id: string): TableRef | undefined => {
    const result = state.action?.result;
    return [...starting.tables, ...starting.notChecked, ...(result?.checked ?? []), ...(result?.notChecked ?? [])].map((x) => x.table).find((table) => tableId(table) === id);
  };

  return {
    ready,
    state: () => state,
    onChange(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    checkNow: () => inTurn(() => check(true)),
    startNext: () => inTurn(async () => {
      // One reading closes this action and opens the next, so no change can fall in between.
      const closing = await read(true);
      const previous = add(closing, true);
      // From here on, an error of the closing result is about the finished action, not about the new one.
      set({ previous, previousError: previous === null ? state.error : null, error: null });
      // Judged again for each action, so that a table which got here by accident can't stay hidden.
      background = new Set([...restless].filter((table) => log.keptChanging(table)));
      begin(closing);
    }),
    mute: (id, on) => inTurn(async () => {
      const found = find(id);
      if (!found) return false;
      const others = state.muted.filter((t) => tableId(t) !== id);
      set({ muted: on ? [...others, found] : others });
      await check(false);
      return true;
    }),
    treatAsNormal: (id) => inTurn(async () => {
      if (!find(id)) return false;
      restless.delete(id);
      background = new Set([...background].filter((table) => table !== id));
      const action = log.again();
      const { previous } = state;
      set({
        action: action && state.action && explain(action, starting, state.muted),
        previous: previous && { ...previous, background: previous.background.map((b, i) => b && tableId(previous.result.changes[i]!.table) !== id) },
      });
      return true;
    }),
    close() { stop.abort(); listeners.clear(); },
  };
}

const isPastLimit = ({ code }: NotChecked): boolean => code === 'too-large' || code === 'too-slow';

/** Tables we left out ourselves keep the reason that made us do it. Those that the user muted are the user's choice. */
function withReasons(reading: Reading, skipped: readonly NotChecked[], muted: readonly TableRef[]): Reading {
  const own = new Set(muted.map(tableId));
  const reasons = new Map(skipped.map((n) => [tableId(n.table), n]));
  return { ...reading, notChecked: reading.notChecked.map((n) => (own.has(tableId(n.table)) ? n : reasons.get(tableId(n.table)) ?? n)) };
}

/** Adds to a reason what the user can do about it, which depends on when it began. */
function explain(action: Action, start: Reading, muted: readonly TableRef[]): Action {
  const mutedNow = new Set(muted.map(tableId));
  const lockedAtStart = new Set(start.notChecked.filter((n) => n.code === 'locked').map((n) => tableId(n.table)));
  const notChecked = action.result.notChecked.map((n): NotChecked => {
    const id = tableId(n.table);
    // It has no starting point, even if it is read again now.
    if (n.code === 'muted' && !mutedNow.has(id)) return { ...n, reason: 'you chose to stop checking it when this action started; it is checked again from the next action' };
    if (n.code === 'locked') return { ...n, reason: `${n.reason}; ${lockedAtStart.has(id) ? 'it is tried again from the next action' : 'press "Check now" to try again'}` };
    return n;
  });
  return { ...action, result: { ...action.result, notChecked } };
}
