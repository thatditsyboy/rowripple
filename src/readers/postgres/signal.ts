import type { Client, QueryResult } from 'pg';

const LONGEST_LOOK = 2000;
/** Well below the 5 seconds that Postgres waits. */
const BETWEEN_COURTESIES = 2000;

/**
 * The transaction snapshot changes with every commit on the server, at once and without any setting.
 * It also changes for work that is rolled back and for other databases on the server.
 * With its full name and no operator or cast, nothing that the app defined can run instead.
 */
const SNAPSHOT = 'SELECT pg_catalog.pg_current_snapshot() AS seen';

/**
 * To drop, rename or copy a database, Postgres locks it, waits up to 5 seconds for everyone to leave, and
 * then gives up. Leaving in time lets the app recreate its database while RowRipple watches.
 * One message holds the whole transaction, so none stays open between looks and no setting is left behind.
 */
const IN_THE_WAY = `BEGIN READ ONLY; SET LOCAL search_path = pg_catalog;
  SELECT EXISTS (SELECT FROM pg_catalog.pg_locks l JOIN pg_catalog.pg_database d ON d.oid = l.objid
    WHERE l.locktype = 'object' AND l.classid = 'pg_catalog.pg_database'::regclass AND d.datname = current_database() AND l.mode IN ('AccessExclusiveLock', 'ShareLock')) AS blocked;
  COMMIT`;

/** Watches on its own connection, which it closes when it is done or lost. */
export function watchSnapshot(client: Client, ended: () => void): { look(): Promise<string>; close(): Promise<void> } {
  let nextCourtesy = 0;
  const leave = (): void => { client.connection.stream.destroy(); ended(); };
  const look = async (): Promise<string> => {
    // A server that hangs, or a computer that slept, may never answer.
    const timer = setTimeout(leave, LONGEST_LOOK);
    try {
      if (performance.now() >= nextCourtesy) {
        nextCourtesy = performance.now() + BETWEEN_COURTESIES;
        // The driver gives one answer per statement.
        const answers = await client.query(IN_THE_WAY) as unknown as QueryResult<{ blocked: boolean }>[];
        if (answers[2]!.rows[0]!.blocked) throw new Error('the database is about to be replaced');
      }
      return (await client.query<{ seen: string }>(SNAPSHOT)).rows[0]!.seen;
    } finally { clearTimeout(timer); }
  };
  return { look, async close() { leave(); } };
}
