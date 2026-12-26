import type { QueryResult } from 'pg';
import type { ActivitySignal } from '../../core/result.ts';
import type { LocalClient } from './connection.ts';
import { DATABASE_WANTED, FREE, isLast, noRoom, type HowMany } from './courtesy.ts';

const LONGEST_LOOK = 2000;
/** The app waits this long at most before it can drop its database. A little less than the pause between two idle looks. */
const BETWEEN_COURTESIES = 900;
/** Through a pooler, each look borrows a connection from the app for a few milliseconds. */
export const BETWEEN_VISITS = 1000;
/**
 * With fewer free than this, we come only for each look, too. Many apps keep a pool of 10 or 20 connections and may
 * open all of them at the same moment, sooner than we could leave.
 */
export const ROOMY = 25;

/**
 * The transaction snapshot changes with every commit on the server, at once and without any setting.
 * It also changes for work that is rolled back and for other databases on the server.
 * With its full name and no operator or cast, nothing that the app defined can run instead.
 */
const SNAPSHOT = 'SELECT pg_catalog.pg_current_snapshot() AS seen';

/**
 * One message holds the whole transaction, so none stays open between looks and no setting is left behind.
 * The user's own time limit can be too short for these questions.
 */
const IN_THE_WAY = `BEGIN READ ONLY; SET LOCAL statement_timeout = ${LONGEST_LOOK}; SET LOCAL search_path = pg_catalog; SELECT ${DATABASE_WANTED} AS blocked, ${FREE} AS free,
  EXISTS (SELECT FROM pg_event_trigger WHERE evtevent = 'login' AND evtenabled <> 'D') AS "runsAtLogin"; COMMIT`;

/** Fails if we should leave for the sake of the app. `sparesLast`: also if ours is the last free connection. Returns how many more there may be. */
export async function mayStay(client: LocalClient, sparesLast: boolean): Promise<number> {
  // The driver gives one answer per statement.
  const answers = await client.query(IN_THE_WAY) as unknown as QueryResult<HowMany & { blocked: boolean; runsAtLogin: boolean }>[];
  const answer = answers[3]!.rows[0]!;
  if (answer.blocked) throw new Error('the database is about to be replaced');
  if (sparesLast && isLast(answer)) throw noRoom();
  // Each new login would run the trigger, which may well write a row. Then it is better to stay.
  return answer.runsAtLogin ? Infinity : answer.free ?? Infinity;
}
const snapshot = async (client: LocalClient): Promise<string> => (await client.query<{ seen: string }>(SNAPSHOT)).rows[0]!.seen;

/** A server that hangs, or a computer that slept, may never answer. */
async function inTime<T>(client: LocalClient, ask: () => Promise<T>): Promise<T> {
  const timer = setTimeout(() => client.connection.stream.destroy(), LONGEST_LOOK);
  try { return await ask(); } finally { clearTimeout(timer); }
}

/**
 * Looks on a connection that stays open. The first look asks at once whether we may stay, and `free` then tells
 * how many more connections there may be.
 */
export function lookOn(client: LocalClient): { look(): Promise<string>; free(): number } {
  let nextCourtesy = 0;
  let free = Infinity;
  return {
    free: () => free,
    look: () => inTime(client, async () => {
      if (performance.now() >= nextCourtesy) {
        nextCourtesy = performance.now() + BETWEEN_COURTESIES;
        free = await mayStay(client, true);
      }
      return snapshot(client);
    }),
  };
}

/**
 * Connects for each look only. A pooler may have given us the very connection that the app needs next.
 * It makes the app wait for a free one instead of refusing it, so the last one needs no sparing.
 */
export function visits(borrow: <T>(use: (client: LocalClient) => Promise<T>) => Promise<T>): ActivitySignal {
  return {
    pace: BETWEEN_VISITS,
    look: () => borrow((client) => inTime(client, async () => { await mayStay(client, false); return snapshot(client); })),
    async close() {},
  };
}
