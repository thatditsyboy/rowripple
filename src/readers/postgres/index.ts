import { getHeapStatistics } from 'node:v8';
import { tableId, type NotChecked, type PostgresDatabase, type Reader, type Reading, type ReadOptions, type TableRows } from '../../core/result.ts';
import { readCatalog, type Source } from './catalog.ts';
import { codeOf, connect, connectToFirst, inReading, type LocalClient } from './connection.ts';
import { Courtesy, GaveWay } from './courtesy.ts';
import { Obstacle, ReadAgain } from './obstacle.ts';
import { Clock, readRows, Room, sizeOnDisk, type Limits } from './rows.ts';
import { watchSnapshot } from './signal.ts';

/**
 * On a busy laptop, a million rows of ordinary width take 1 to 2 seconds, and more than 3 on an overloaded one.
 * A session holds two readings and makes a third, so one may use a quarter of the memory that Node allows.
 */
export const LIMITS: Limits = { memory: Math.min(500_000_000, getHeapStatistics().heap_size_limit / 4), table: 5000, reading: 10_000, locks: 2000 };
const ATTEMPTS = 3;

/** Connects once at the start, so that a mistake shows before the first reading. */
export async function openPostgres(database: PostgresDatabase, limits: Limits = LIMITS): Promise<Reader & { openSignal(): Promise<ReturnType<typeof watchSnapshot>> }> {
  const { client: first, host } = await connectToFirst(database);
  await first.end();
  const open = new Set<LocalClient>();
  let closed = false;

  // Each reading has its own connection. An idle one would stop the app from recreating its database.
  const attempt = async (options: ReadOptions, isLast: boolean): Promise<Reading> => {
    const client = await connect(database, host);
    open.add(client);
    try {
      if (closed) throw new Error('closed');
      return await inReading(client, () => readOnce(client, options, new Room(limits.memory), new Clock(limits), isLast));
    } catch (e) {
      if (e instanceof ReadAgain) throw e;
      throw new Error(closed ? 'The reading was stopped.' : whyStopped(e), { cause: e });
    } finally {
      open.delete(client);
      await client.end().catch(() => {});
    }
  };

  return {
    async read(options = {}) {
      for (let n = 1; ; n++) {
        try { return await attempt(options, n === ATTEMPTS); } catch (e) { if (!(e instanceof ReadAgain)) throw e; }
      }
    },
    async openSignal() {
      const client = await connect(database, host);
      if (closed) { await client.end(); throw new Error('The reader is closed.'); }
      open.add(client);
      return watchSnapshot(client, () => open.delete(client));
    },
    async close() {
      closed = true;
      // Not end(): that would wait for the query that is still running.
      for (const client of open) client.connection.stream.destroy();
    },
  };
}

function whyStopped(e: unknown): string {
  if (e instanceof GaveWay) return e.message;
  const code = codeOf(e);
  // 08 and 57P are Postgres's own codes for a connection that ended. Node's codes start with E.
  return code === undefined || /^(08|57P|E)/.test(code)
    ? 'The connection to the database was lost during a reading. Check that it is running, then try again.'
    : `Postgres stopped the reading (error ${code}). Try again.`;
}

/** For a table past a limit: its size, and how to lift the limit if there is a way. */
async function inFull(client: LocalClient, source: Source, { code, message }: Obstacle): Promise<string> {
  if (code !== 'too-slow' && code !== 'too-large') return message;
  const size = await sizeOnDisk(client, source);
  const { schema, name } = source.table;
  const typed = schema === 'public' ? name : `${schema}.${name}`;
  // Somebody may paste this into a terminal, so a name with other characters is not repeated.
  const wayOut = code === 'too-slow' ? `; start RowRipple with --table ${/^\w[\w.]*$/.test(typed) ? typed : 'and its name'} to give it all the time it needs` : '';
  return `${message}${size ? ` (${size})` : ''}${wayOut}`;
}

const MUTED = { code: 'muted', reason: 'you chose to stop checking it' } as const;

async function readOnce(client: LocalClient, { muted = [], noTimeLimit = [] }: ReadOptions, room: Room, clock: Clock, isLast: boolean): Promise<Reading> {
  // The first query fixes the moment that all the others see.
  await client.query('SELECT 1');
  const at = Date.now();
  const catalog = await readCatalog(client);
  const mutedIds = new Set(muted.map(tableId));
  const mute = (n: NotChecked): NotChecked => (mutedIds.has(tableId(n.table)) ? { table: n.table, ...MUTED } : n);
  const notChecked = catalog.notChecked.map(mute);
  const unlimited = new Set(noTimeLimit.map(tableId));
  const hasLimit = ({ table }: Source): boolean => !unlimited.has(tableId(table));
  const found = new Map<Source, TableRows>();
  // Smallest first, so that one large table can't use up the time and memory of all the others. Tables that
  // the user named come before all, and their time does not count for the rest.
  const inOrder = [...catalog.sources].sort((a, b) => Number(hasLimit(a)) - Number(hasLimit(b)) || a.roughSize - b.roughSize);
  let isStarted = false;
  const courtesy = new Courtesy(client);
  for (const source of inOrder) {
    if (!isStarted && hasLimit(source)) { clock.start(); isStarted = true; }
    const { table, columns, key, partitioned, members } = source;
    if (mutedIds.has(tableId(table))) { notChecked.push({ table, ...MUTED }); continue; }
    try {
      found.set(source, {
        table, columns: columns.map((c) => c.name), types: columns.map((c) => c.type), key, rows: await readRows(client, source, room, clock, courtesy, hasLimit(source)),
        ...(partitioned ? { partitions: members.slice(1).sort() } : {}),
      });
    } catch (e) {
      if (!(e instanceof Obstacle) || (e instanceof ReadAgain && !isLast)) throw e;
      notChecked.push({ table, code: e.code, reason: await inFull(client, source, e) });
    }
  }
  const tables = catalog.sources.flatMap((source) => found.get(source) ?? []);
  return { database: 'postgres', at, tables, notChecked, links: catalog.links, views: catalog.views, notes: catalog.notes };
}
