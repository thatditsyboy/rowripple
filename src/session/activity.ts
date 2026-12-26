import { NoRoom, type ActivitySignal } from '../core/result.ts';

export interface Listener { /** After each look that worked. */ looked?(): void; moved(): void; lost(): void; crowded(): void; found(): void }

/**
 * Looks at the signal until `stop` and reconnects whenever it is lost. Resolves after the first attempt to
 * connect, so that a reading taken after that can't miss a later save.
 */
export function followSignal(open: () => Promise<ActivitySignal>, listener: Listener, timing: { readonly look: number; readonly idleAfter: number; readonly idleLook: number; readonly retry: number; readonly crowdedRetry: number }, sleep: (ms: number) => Promise<void>, stop: AbortSignal): Promise<void> {
  let lastMove = performance.now();
  return new Promise((attempted) => {
    const follow = async (): Promise<void> => {
      for (let isFirst = true; !stop.aborted; isFirst = false) {
        let signal: ActivitySignal | undefined;
        let pause = timing.retry;
        try {
          signal = await open();
          let last = await signal.look();
          // Anything can have happened while nobody looked.
          if (!isFirst) { listener.found(); listener.moved(); }
          attempted();
          for (;;) {
            // Every look is a line in the server's log if it keeps one, so look less often when nothing happens.
            await sleep(Math.max(signal.pace ?? 0, performance.now() - lastMove < timing.idleAfter ? timing.look : timing.idleLook));
            const now = await signal.look();
            listener.looked?.();
            if (now !== last) { last = now; lastMove = performance.now(); listener.moved(); }
          }
        } catch (e) {
          // Every try takes a connection for a moment, so there are few of them while the app needs all.
          if (e instanceof NoRoom) pause = timing.crowdedRetry;
          if (!stop.aborted) { if (e instanceof NoRoom) listener.crowded(); else listener.lost(); }
        } finally { await signal?.close().catch(() => {}); }
        attempted();
        await sleep(pause).catch(() => {});
      }
    };
    void follow();
  });
}
