import { setTimeout as wait } from 'node:timers/promises';
import { NoRoom, tableId, type NotChecked, type Reader, type Reading, type TableRef } from '../core/result.ts';
import { ActionLog, trusted, type Action } from './action.ts';
import { followSignal } from './activity.ts';
import { mustExist, tablesCalled } from './named.ts';
import { readWithRoom } from './room.ts';

export type { Action } from './action.ts';

/** All in milliseconds. */
export const TIMING = {
  look: 100,
  /** After this long without activity, look only this often. */
  idleAfter: 60_000,
  idleLook: 1000,
  retry: 1000,
  /** When the app needs all connections: look this seldom whether one is free again. */
  crowdedRetry: 30_000,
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

export interface SessionState {
  readonly phase: 'getting-ready' | 'ready';
  /**
   * What makes RowRipple read by itself. `off`: only "Check now" does. `lost`: trying to get the signal back.
   * `crowded`: it left the last free connection to the app, and looks now and then whether there are more.
   * Until then a reading fails, unless the reader was told that it may use the last one.
   */
  readonly watching: 'signal' | 'timer' | 'lost' | 'crowded' | 'off';
  readonly reading: boolean;
  /** Of the starting point. Null until the first reading. */
  readonly start: { readonly at: number; readonly tables: number; readonly notChecked: readonly NotChecked[] } | null;
  /** Null until a reading was compared with the starting point, and after a result that could not be trusted: see `error`. */
  readonly action: Action | null;
  /** The finished action before this one, as its closing reading saw it. */
  readonly previous: Action | null;
  /** Why the finished action has no result to show in `previous`, as one plain sentence. */
  readonly previousError?: string | null;
  /** Something was saved while getting ready, perhaps by a click that came too early. It is not shown. */
  readonly isEarly?: boolean;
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
  /** False once a look found nothing new. Looks can be a second apart, so time alone doesn't tell. */
  let isMoving = false;
  let restUntil = 0;
  let took = 0;
  let slowReadings = 0;
  const noTimeLimit = patientWith.flatMap(tablesCalled);
  /** Tables that changed in both halves of the quiet watch. One early click rarely does that. */
  const restless = new Set<string>();
  /** Those of them that count as background in the action under way. */
  let background: ReadonlySet<string> = new Set();
  let starting: Reading;
  let log: ActionLog;

  /** Nobody looked for a while, so the next reading can't say when a row arrived. */
  let wasAway = false;

  /** Tables that were past a limit at the start of this action, and could be read when the user asked. */
  const readable = new Set<string>();

  const rest = (times: number): void => { restUntil = performance.now() + Math.min(took * times, timing.longestRest); };

  /**
   * `isStart`: this reading becomes a starting point. `skipped`: tables past a limit that are not worth
   * another try now, because each can cost seconds.
   */
  const read = async (isStart: boolean, skipped: readonly NotChecked[] = [], isPatient = false): Promise<Reading> => {
    const pending = firstMove;
    // Cleared before reading: what moves during a reading may be too late for it, and needs another one.
    firstMove = null;
    const began = performance.now();
    set({ reading: true });
    try {
      const options = { muted: [...state.muted, ...skipped.map((n) => n.table)], noTimeLimit };
      const reading = withReasons(await (isPatient ? readWithRoom(reader, options, timing.retry, stop.signal) : reader.read(options)), skipped, state.muted);
      set({ reading: false, error: null });
      return reading;
    } catch (e) {
      firstMove ??= pending;
      // The state `crowded` says it all, and ends by itself.
      if (e instanceof NoRoom && state.phase === 'ready') set({ reading: false, watching: 'crowded' });
      else set({ reading: false, error: e instanceof Error ? e.message : 'The database could not be read. Try again.' });
      throw e;
    } finally {
      took = performance.now() - began;
      // No rest after a starting point: the user is about to click.
      rest(isStart ? 0 : 1);
      slowReadings = took <= timing.quickReading ? 0 : slowReadings + 1;
      if (!reader.openSignal) set({ watching: slowReadings < MOST_SLOW ? 'timer' : 'off' });
    }
  };
  const begin = (start: Reading): void => {
    starting = start;
    readable.clear();
    if (state.watching === 'signal') wasAway = false;
    log = new ActionLog(start, (table) => background.has(table));
    set({ start: { at: start.at, tables: start.tables.length, notChecked: start.notChecked }, action: null });
  };
  const check = async (asked: boolean): Promise<void> => {
    // A table without a starting point can't be compared in this action. Trying it every time would make each
    // reading slow, but the user may ask whether it can be read by now.
    const pastLimit = starting.notChecked.filter(isPastLimit);
    const now = await read(false, asked ? [] : starting.notChecked.filter((n) => isPastLimit(n) || isForbidden(n)));
    if (asked) for (const { table } of now.tables) if (pastLimit.some((n) => tableId(n.table) === tableId(table))) readable.add(tableId(table));
    const action = add(now, asked);
    if (action?.newsAt !== now.at) rest(REST);
    set({ action });
  };
  /** A result that can't be trusted is not shown, and neither is the one before it: it is out of date. */
  const add = (now: Reading, asked: boolean): Action | null => {
    const isLate = wasAway;
    // While nobody looks, the next reading comes late as well.
    if (state.watching === 'signal') wasAway = false;
    try { return explain(log.add(now, asked, isLate), starting, state.muted, readable); } catch (e) {
      set({ error: (e as Error).message });
      return null;
    }
  };
  /** One half of the quiet watch. Returns the reading at its end and the tables that changed in it. */
  const quietHalf = async (from: Reading, skipped: readonly NotChecked[] = []): Promise<{ end: Reading; changed: Set<string> }> => {
    // Each reading would take the last connection from the app.
    if (state.watching === 'crowded') return { end: from, changed: new Set() };
    // One look more than half: a save in the last moment must be noticed before the half ends.
    await sleep(timing.quietWatch / 2 + timing.look);
    if (firstMove === null && state.watching === 'signal') return { end: from, changed: new Set() };
    let end: Reading;
    // Then this table or that may count as the user's own change. Better than not starting at all.
    try { end = await read(true, skipped); } catch (e) { if (e instanceof NoRoom) { set({ error: null }); return { end: from, changed: new Set() }; } throw e; }
    let changed = new Set<string>();
    try { changed = new Set(trusted(from, end).changes.map((c) => tableId(c.table))); } catch { /* the first result will say so */ }
    return { end, changed };
  };

  const getReady = async (): Promise<void> => {
    if (reader.openSignal) {
      await followSignal(() => reader.openSignal!(), {
        // A reading can find no room although the signal never failed. Then what it was for is still to be read.
        looked: () => {
          isMoving = false;
          if (state.watching === 'signal') return;
          lastMove = performance.now();
          firstMove ??= lastMove;
          set({ watching: 'signal' });
        },
        moved: () => { isMoving = true; lastMove = performance.now(); firstMove ??= lastMove; },
        lost: () => { wasAway = true; if (state.watching !== 'lost') set({ watching: 'lost' }); },
        crowded: () => { wasAway = true; if (state.watching !== 'crowded') set({ watching: 'crowded' }); },
        found: () => set({ watching: 'signal' }),
      }, timing, sleep, stop.signal);
    }
    const opening = await read(true, [], true);
    mustExist(patientWith, opening);
    const first = await quietHalf(opening);
    // Two tries are enough before the first click. "Start next action" tries again.
    const second = await quietHalf(first.end, first.end === opening ? [] : first.end.notChecked.filter(isPastLimit));
    for (const table of first.changed) if (second.changed.has(table)) restless.add(table);
    const isEarly = [...first.changed, ...second.changed].some((table) => !restless.has(table));
    background = new Set(restless);
    begin(second.end);
    set({ phase: 'ready', isEarly });
  };

  const isDue = (): boolean => {
    const now = performance.now();
    if (now < restUntil) return false;
    if (state.watching === 'timer') return now >= restUntil + timing.timer;
    return state.watching === 'signal' && firstMove !== null && ((!isMoving && now - lastMove >= timing.quiet) || now - firstMove >= timing.patience);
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

  /** Without room, `crowded` says why nothing was read, but not what became of the user's wish. */
  const sayWhy = (error: string) => (e: unknown): never => { if (e instanceof NoRoom) set({ error }); throw e; };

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
      const closing = await read(true).catch(sayWhy('The new action did not start. Press "Start next action" again when there is room.'));
      const previous = add(closing, true);
      // From here on, an error of the closing result is about the finished action, not about the new one.
      set({ previous, previousError: previous === null ? state.error : null, error: null, isEarly: false });
      // Judged again for each action, so that a table which got here by accident can't stay hidden.
      background = new Set([...restless].filter((table) => log.keptChanging(table)));
      begin(closing);
    }),
    mute: (id, on) => inTurn(async () => {
      const found = find(id);
      if (!found) return false;
      const others = state.muted.filter((t) => tableId(t) !== id);
      set({ muted: on ? [...others, found] : others });
      await check(false).catch(sayWhy('Your choice about this table counts from the next reading on.'));
      return true;
    }),
    treatAsNormal: (id) => inTurn(async () => {
      if (!find(id)) return false;
      restless.delete(id);
      background = new Set([...background].filter((table) => table !== id));
      const action = log.again();
      const { previous } = state;
      set({
        action: action && state.action && explain(action, starting, state.muted, readable),
        previous: previous && { ...previous, background: previous.background.map((b, i) => b && tableId(previous.result.changes[i]!.table) !== id) },
      });
      return true;
    }),
    close() { stop.abort(); listeners.clear(); },
  };
}

/** Each try would also leave an error in the server's log. */
const isForbidden = ({ code }: NotChecked): boolean => code === 'hidden-rows' || code === 'no-permission';
const isPastLimit = ({ code }: NotChecked): boolean => code === 'too-large' || code === 'too-slow';

/** Tables we left out ourselves keep the reason that made us do it. Those that the user muted are the user's choice. */
function withReasons(reading: Reading, skipped: readonly NotChecked[], muted: readonly TableRef[]): Reading {
  const own = new Set(muted.map(tableId));
  const reasons = new Map(skipped.map((n) => [tableId(n.table), n]));
  return { ...reading, notChecked: reading.notChecked.map((n) => (own.has(tableId(n.table)) ? n : reasons.get(tableId(n.table)) ?? n)) };
}

/** Adds to a reason what the user can do about it, which depends on when it began. */
function explain(action: Action, start: Reading, muted: readonly TableRef[], readable: ReadonlySet<string>): Action {
  const mutedNow = new Set(muted.map(tableId));
  const failedAtStart = new Set(start.notChecked.map((n) => tableId(n.table)));
  const notChecked = action.result.notChecked.map((n): NotChecked => {
    const id = tableId(n.table);
    // It has no starting point, even if it is read again now.
    if (n.code === 'muted' && !mutedNow.has(id)) return { ...n, reason: 'you chose to stop checking it when this action started; it is checked again from the next action' };
    if (readable.has(id)) return { ...n, reason: `${n.reason}; it could be read just now, so press "Start next action" to check it from here` };
    if (n.code === 'locked' || isPastLimit(n)) return { ...n, reason: `${n.reason}; ${failedAtStart.has(id) ? 'it is tried again from the next action' : 'press "Check now" to try again'}` };
    return n;
  });
  return { ...action, result: { ...action.result, notChecked } };
}
