import type pg from 'pg';
import { tableId, type NotChecked, type PostgresDatabase, type Reader, type Reading, type ReadOptions, type TableRows } from '../../core/result.ts';
import { readCatalog } from './catalog.ts';
import { codeOf, connect, connectToFirst } from './connection.ts';
import { Obstacle, readRows, Replaced, Room } from './rows.ts';

const MEMORY_LIMIT = 500_000_000;
const ATTEMPTS = 3;

/** Connects once at the start, so that a mistake shows before the first reading. */
export async function openPostgres(database: PostgresDatabase, memoryLimit = MEMORY_LIMIT): Promise<Reader> {
  const { client: first, host } = await connectToFirst(database);
  await first.end();
  const open = new Set<pg.Client>();
  let closed = false;

  // Each reading has its own connection. An idle one would stop the app from recreating its database.
  const attempt = async (options: ReadOptions, isLast: boolean): Promise<Reading> => {
    const client = await connect(database, host);
    open.add(client);
    try {
      if (closed) throw new Error('closed');
      return await readOnce(client, options, new Room(memoryLimit), isLast);
    } catch (e) {
      if (e instanceof Replaced) throw e;
      throw new Error(closed ? 'The reading was stopped.' : whyStopped(e), { cause: e });
    } finally {
      open.delete(client);
      await client.end().catch(() => {});
    }
  };

  return {
    async read(options = {}) {
      for (let n = 1; ; n++) {
        try { return await attempt(options, n === ATTEMPTS); } catch (e) { if (!(e instanceof Replaced)) throw e; }
      }
    },
    async close() {
      closed = true;
      // Not end(): that would wait for the query that is still running.
      for (const client of open) client.connection.stream.destroy();
    },
  };
}

function whyStopped(e: unknown): string {
  const code = codeOf(e);
  // 08 and 57P are Postgres's own codes for a connection that ended. Node's codes start with E.
  return code === undefined || /^(08|57P|E)/.test(code)
    ? 'The connection to the database was lost during a reading. Check that it is running, then try again.'
    : `Postgres stopped the reading (error ${code}). Try again.`;
}

async function readOnce(client: pg.Client, { muted = [] }: ReadOptions, room: Room, isLast: boolean): Promise<Reading> {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY');
  // The first query fixes the moment that all the others see.
  await client.query('SELECT 1');
  const at = Date.now();
  const catalog = await readCatalog(client);
  const mutedIds = new Set(muted.map(tableId));
  const mute = (n: NotChecked): NotChecked => (mutedIds.has(tableId(n.table)) ? { table: n.table, code: 'muted', reason: 'muted by you' } : n);
  const notChecked = catalog.notChecked.map(mute);
  const tables: TableRows[] = [];
  for (const source of catalog.sources) {
    const { table, columns, key, roughRows } = source;
    if (mutedIds.has(tableId(table))) { notChecked.push({ table, code: 'muted', reason: 'muted by you' }); continue; }
    try {
      tables.push({ table, columns, key, rows: await readRows(client, source, room) });
    } catch (e) {
      if (!(e instanceof Obstacle) || (e instanceof Replaced && !isLast)) throw e;
      notChecked.push({ table, code: e.code, reason: e.message, ...(roughRows === undefined ? {} : { roughRows }) });
    }
  }
  await client.query('COMMIT');
  return { database: 'postgres', at, tables, notChecked, links: catalog.links, views: catalog.views, notes: catalog.notes };
}
