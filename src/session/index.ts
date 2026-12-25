import { setTimeout as wait } from 'node:timers/promises';
import { tableId, type NotChecked, type Reader, type Reading, type TableRef } from '../core/result.ts';
import { followAction, trusted, type Action } from './action.ts';
import { followSignal } from './activity.ts';

export type { Action } from './action.ts';

/** All in milliseconds. */
export const TIMING = {
  look: 100,
  retry: 1000,
  /** How long to watch before the user may click, to learn which tables change by themselves. */
  quietWatch: 3000,
  /** Read once this long has passed without activity... */
  quiet: 1000,
  /** ...or this long after the first activity, if it never stops. */
  patience: 4000,
  /** Without a signal: read this often, but only if a reading is quick. */
  timer: 2000,
  quickReading: 500,
};
/** After a reading, rest for this many times as long as it took. Activity elsewhere never stops on some servers. */
const REST = 4;

export interface SessionState {
  readonly phase: 'getting-ready' | 'ready';
  /** What makes RowRipple read by itself. `off`: only "Check now" does. `lost`: trying to get the signal back. */
  readonly watching: 'signal' | 'timer' | 'lost' | 'off';
  readonly reading: boolean;
  /** Of the starting point. Null until the first reading. */
  readonly start: { readonly at: number; readonly tables: number; readonly notChecked: readonly NotChecked[] } | null;
  /** Null until a reading was compared with the starting point. */
  readonly action: Action | null;
  /** The finished action before this one, as its closing reading saw it. */
  readonly previous: Action | null;
  readonly muted: readonly TableRef[];
  /** Why the last reading failed, as one plain sentence. */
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
  /** Stops watching. The reader stays open: whoever opened it closes it. */
  close(): void;
}

/** Starts at once with a first reading, and then reads whenever something may have been saved. */
export function startSession(reader: Reader, timing: typeof TIMING = TIMING): Session {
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
  const noisy = new Set<string>();
  let starting: Reading;
  let update: ReturnType<typeof followAction>;

  const read = async (): Promise<Reading> => {
    const pending = firstMove;
    // Cleared before reading: what moves during a reading may be too late for it, and needs another one.
    firstMove = null;
    const began = performance.now();
    set({ reading: true });
    try {
      const reading = await reader.read({ muted: state.muted });
      set({ reading: false, error: null });
      return reading;
    } catch (e) {
      firstMove ??= pending;
      set({ reading: false, error: e instanceof Error ? e.message : 'The database could not be read. Try again.' });
      throw e;
    } finally {
      const took = performance.now() - began;
      restUntil = performance.now() + took * REST;
      if (!reader.openSignal) set({ watching: took <= timing.quickReading ? 'timer' : 'off' });
    }
  };
  const begin = (start: Reading): void => {
    starting = start;
    update = followAction(start, noisy);
    set({ start: { at: start.at, tables: start.tables.length, notChecked: start.notChecked }, action: null });
  };
  const check = async (asked: boolean): Promise<void> => {
    const now = await read();
    set({ action: explainMuted(update(now, asked), state.muted) });
  };

  const getReady = async (): Promise<void> => {
    if (reader.openSignal) {
      await followSignal(() => reader.openSignal!(), {
        moved: () => { lastMove = performance.now(); firstMove ??= lastMove; },
        lost: () => { if (state.watching !== 'lost') set({ watching: 'lost' }); },
        found: () => set({ watching: 'signal' }),
      }, timing, sleep, stop.signal);
    }
    let start = await read();
    await sleep(timing.quietWatch);
    if (firstMove !== null || state.watching !== 'signal') {
      const second = await read();
      for (const { table } of trusted(start, second).changes) noisy.add(tableId(table));
      start = second;
    }
    begin(start);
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
      if (isDue()) await inTurn(() => check(false)).catch(() => sleep(timing.retry));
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

  return {
    ready,
    state: () => state,
    onChange(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    checkNow: () => inTurn(() => check(true)),
    startNext: () => inTurn(async () => {
      // One reading closes this action and opens the next, so no change can fall in between.
      const closing = await read();
      set({ previous: explainMuted(update(closing, true), state.muted) });
      begin(closing);
    }),
    mute: (id, on) => inTurn(async () => {
      const result = state.action?.result;
      const known = [...starting.tables, ...starting.notChecked, ...(result?.checked ?? []), ...(result?.notChecked ?? [])];
      const found = known.find(({ table }) => tableId(table) === id);
      if (!found) return false;
      const others = state.muted.filter((t) => tableId(t) !== id);
      set({ muted: on ? [...others, found.table] : others });
      await check(false);
      return true;
    }),
    close() { stop.abort(); listeners.clear(); },
  };
}

/** A table that was muted when the action began has no starting point, even if it is read again now. */
function explainMuted(action: Action, muted: readonly TableRef[]): Action {
  const now = new Set(muted.map(tableId));
  const notChecked = action.result.notChecked.map((n) => (n.code === 'muted' && !now.has(tableId(n.table))
    ? { ...n, reason: 'muted by you when this action started; it is checked again from the next action' } : n));
  return { ...action, result: { ...action.result, notChecked } };
}
