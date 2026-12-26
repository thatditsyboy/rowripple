import type { QueryResult } from 'pg';
import type { ActivitySignal } from '../../core/result.ts';
import type { LocalClient } from './connection.ts';
import { DATABASE_WANTED, NO_ROOM, noRoom } from './courtesy.ts';

const LONGEST_LOOK = 2000;
/** The app waits this long at most before it can drop its database. A little less than the pause between two idle looks. */
const BETWEEN_COURTESIES = 900;
/** Through a pooler, each look borrows a connection from the app for a few milliseconds. */
const BETWEEN_VISITS = 1000;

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
const IN_THE_WAY = `BEGIN READ ONLY; SET LOCAL statement_timeout = ${LONGEST_LOOK}; SET LOCAL search_path = pg_catalog; SELECT ${DATABASE_WANTED} AS blocked, ${NO_ROOM} AS crowded; COMMIT`;

/** Fails if we should leave for the sake of the app. `sparesLast`: also if ours is the last free connection. */
export async function mayStay(client: LocalClient, sparesLast: boolean): Promise<void> {
  // The driver gives one answer per statement.
  const answers = await client.query(IN_THE_WAY) as unknown as QueryResult<{ blocked: boolean; crowded: boolean | null }>[];
  const { blocked, crowded } = answers[3]!.rows[0]!;
  if (blocked) throw new Error('the database is about to be replaced');
  if (crowded && sparesLast) throw noRoom();
}
const snapshot = async (client: LocalClient): Promise<string> => (await client.query<{ seen: string }>(SNAPSHOT)).rows[0]!.seen;

/** A server that hangs, or a computer that slept, may never answer. */
async function inTime<T>(client: LocalClient, ask: () => Promise<T>): Promise<T> {
  const timer = setTimeout(() => client.connection.stream.destroy(), LONGEST_LOOK);
  try { return await ask(); } finally { clearTimeout(timer); }
}

/** Looks on a connection that stays open. The first look asks at once whether we may stay. */
export function lookOn(client: LocalClient): () => Promise<string> {
  let nextCourtesy = 0;
  return () => inTime(client, async () => {
    if (performance.now() >= nextCourtesy) {
      nextCourtesy = performance.now() + BETWEEN_COURTESIES;
      await mayStay(client, true);
    }
    return snapshot(client);
  });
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
