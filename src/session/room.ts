import { setTimeout as wait } from 'node:timers/promises';
import { NoRoom, type Reader, type Reading, type ReadOptions } from '../core/result.ts';

const TRIES = 5;

/** Reads, with a short wait if there is no room: many apps use one more connection only for a moment. */
export async function readWithRoom(reader: Reader, options: ReadOptions, between = 1000, stop?: AbortSignal): Promise<Reading> {
  for (let tries = 1; ; tries++) {
    try { return await reader.read(options); } catch (e) { if (!(e instanceof NoRoom) || tries === TRIES) throw e; }
    await wait(between, undefined, stop && { signal: stop });
  }
}
