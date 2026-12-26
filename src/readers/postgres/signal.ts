import type { QueryResult } from 'pg';
import { NoRoom, type ActivitySignal } from '../../core/result.ts';
import type { LocalClient } from './connection.ts';
import { DATABASE_WANTED } from './courtesy.ts';

const LONGEST_LOOK = 2000;
/** Well below the 5 seconds that Postgres waits for everyone to leave a database that is to be dropped. */
const BETWEEN_COURTESIES = 2000;
/** Through a pooler, each look borrows a connection from the app for a few milliseconds. */
const BETWEEN_VISITS = 1000;

/**
 * The transaction snapshot changes with every commit on the server, at once and without any setting.
 * It also changes for work that is rolled back and for other databases on the server.
 * With its full name and no operator or cast, nothing that the app defined can run instead.
 */
const SNAPSHOT = 'SELECT pg_catalog.pg_current_snapshot() AS seen';

/**
 * True if ours is the last connection that the server, the database or our user may have. The last two limits
 * don't hold for a superuser. The kind of other users' connections can be hidden from us; then they count.
 */
const NO_ROOM = `(SELECT least(
    current_setting('max_connections')::int - current_setting('superuser_reserved_connections')::int
      - coalesce(current_setting('reserved_connections', true), '0')::int - count(*),
    CASE WHEN r.rolconnlimit >= 0 AND NOT r.rolsuper THEN r.rolconnlimit - count(*) FILTER (WHERE a.usesysid = r.oid) END,
    CASE WHEN d.datconnlimit >= 0 AND NOT r.rolsuper THEN d.datconnlimit - count(*) FILTER (WHERE a.datid = d.oid) END) <= 0
  FROM pg_catalog.pg_stat_activity a, pg_catalog.pg_roles r, pg_catalog.pg_database d
  WHERE a.datid IS NOT NULL AND (a.backend_type IS NULL OR a.backend_type = 'client backend')
    AND r.rolname = session_user AND d.datname = current_database()
  GROUP BY r.rolconnlimit, r.rolsuper, r.oid, d.datconnlimit, d.oid)`;

/** One message holds the whole transaction, so none stays open between looks and no setting is left behind. */
const IN_THE_WAY = `BEGIN READ ONLY; SET LOCAL search_path = pg_catalog; SELECT ${DATABASE_WANTED} AS blocked, ${NO_ROOM} AS crowded; COMMIT`;

/** Fails if we should leave for the sake of the app. */
async function mayStay(client: LocalClient): Promise<void> {
  // The driver gives one answer per statement.
  const answers = await client.query(IN_THE_WAY) as unknown as QueryResult<{ blocked: boolean; crowded: boolean | null }>[];
  const { blocked, crowded } = answers[2]!.rows[0]!;
  if (blocked) throw new Error('the database is about to be replaced');
  if (crowded) throw new NoRoom('no connection to spare');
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
      await mayStay(client);
    }
    return snapshot(client);
  });
}

/** Connects for each look only. A pooler may have given us the very connection that the app needs next. */
export function visits(borrow: <T>(use: (client: LocalClient) => Promise<T>) => Promise<T>): ActivitySignal {
  return {
    pace: BETWEEN_VISITS,
    look: () => borrow((client) => inTime(client, async () => { await mayStay(client); return snapshot(client); })),
    async close() {},
  };
}
