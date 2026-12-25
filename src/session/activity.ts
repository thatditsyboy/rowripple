import type { ActivitySignal } from '../core/result.ts';

export interface Listener { moved(): void; lost(): void; found(): void }

/**
 * Looks at the signal until `stop` and reconnects whenever it is lost. Resolves after the first attempt to
 * connect, so that a reading taken after that can't miss a later save.
 */
export function followSignal(open: () => Promise<ActivitySignal>, listener: Listener, timing: { readonly look: number; readonly idleAfter: number; readonly idleLook: number; readonly retry: number }, sleep: (ms: number) => Promise<void>, stop: AbortSignal): Promise<void> {
  let lastMove = performance.now();
  return new Promise((attempted) => {
    const follow = async (): Promise<void> => {
      for (let isFirst = true; !stop.aborted; isFirst = false) {
        let signal: ActivitySignal | undefined;
        try {
          signal = await open();
          let last = await signal.look();
          // Anything can have happened while nobody looked.
          if (!isFirst) { listener.found(); listener.moved(); }
          attempted();
          for (;;) {
            // Every look is a line in the server's log if it keeps one, so look less often when nothing happens.
            await sleep(performance.now() - lastMove < timing.idleAfter ? timing.look : timing.idleLook);
            const now = await signal.look();
            if (now !== last) { last = now; lastMove = performance.now(); listener.moved(); }
          }
        } catch { if (!stop.aborted) listener.lost(); } finally { await signal?.close().catch(() => {}); }
        attempted();
        await sleep(timing.retry).catch(() => {});
      }
    };
    void follow();
  });
}
