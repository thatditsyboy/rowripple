import { setTimeout as wait } from 'node:timers/promises';
import { getHeapStatistics } from 'node:v8';
import { NoRoom, tableId, type ActivitySignal, type NotChecked, type PostgresDatabase, type Reader, type Reading, type ReadOptions, type TableRows } from '../../core/result.ts';
import { readCatalog, type Source } from './catalog.ts';
import { codeOf, connect, connectToFirst, inReading, sayGoodbye, type LocalClient } from './connection.ts';
import { Courtesy, GaveWay } from './courtesy.ts';
import { Obstacle, ReadAgain } from './obstacle.ts';
import { Clock, readRows, Room, sizeOnDisk, type Limits } from './rows.ts';
import { BETWEEN_VISITS, lookOn, mayStay, ROOMY, visits } from './signal.ts';

/**
 * On a busy laptop, a million rows of ordinary width take 1 to 2 seconds, and more than 3 on an overloaded one.
 * A session holds two readings and makes a third, so one may use a quarter of the memory that Node allows.
 */
export const LIMITS: Limits = { memory: Math.min(500_000_000, getHeapStatistics().heap_size_limit / 4), table: 5000, reading: 10_000, locks: 2000 };
const ATTEMPTS = 3;
const POOLED = 'This address belongs to a connection pooler. If the pooler has few connections, the app may have to wait while RowRipple reads. Give RowRipple the address of Postgres itself instead.';

/**
 * Connects once at the start, so that a mistake shows before the first reading.
 *
 * RowRipple never has two connections at a time, because the app may need the second one. While a signal is
 * open, readings use its connection. While few are free, the signal has one only for each look. Without one, each reading has its own: an idle connection that nobody
 * looks after would stop the app from recreating its database.
 *
 * It never reads on the last free connection either, and fails with `NoRoom` instead. With `mayTakeLast`,
 * it does so only for as long as a reading takes: the signal never keeps the last one.
 */
export async function openPostgres(database: PostgresDatabase, limits: Limits = LIMITS, mayTakeLast = false): Promise<Reader & { openSignal(): Promise<ActivitySignal> }> {
  const { host, isPooled } = await firstVisit(database, mayTakeLast);
  const sparesLast = !mayTakeLast && !isPooled;
  const open = new Set<LocalClient>();
  let closed = false;
  /** The connection of the signal, if one is open, and how to look on it. */
  let kept: (ReturnType<typeof lookOn> & { readonly client: LocalClient; gone: Error }) | null = null;

  let queue: Promise<unknown> = Promise.resolve();
  let isReading = false;
  const inTurn = <T>(step: () => Promise<T>): Promise<T> => {
    const done = queue.then(step);
    queue = done.catch(() => {});
    return done;
  };

  const connectOnce = async (): Promise<LocalClient> => {
    const client = await connect(database, host);
    if (closed) { await client.end().catch(() => {}); throw new Error('The reader is closed.'); }
    open.add(client);
    client.once('end', () => open.delete(client));
    return client;
  };
  const borrow = async <T>(use: (client: LocalClient) => Promise<T>): Promise<T> => {
    const client = await connectOnce();
    try { return await use(client); } finally { await sayGoodbye(client); }
  };
  /** The signal passes on `why` at its next look. */
  const letGo = (why: unknown): void => {
    if (!kept) return;
    if (why instanceof NoRoom) kept.gone = why;
    kept.client.connection.stream.destroy();
    kept = null;
  };

  const attempt = async (options: ReadOptions, isLast: boolean): Promise<Reading> => {
    // A connection that died in its sleep would keep a reading waiting. A look gives up soon.
    await kept?.look().catch((e: unknown) => { letGo(e); if (e instanceof NoRoom && sparesLast) throw e; });
    const use = async (client: LocalClient): Promise<Reading> => {
      try {
        return await inReading(client, () => readOnce(client, options, new Room(limits.memory), new Clock(limits), isLast, sparesLast));
      } catch (e) {
        if (e instanceof ReadAgain) {
          // Lets go of all locks at once, so that the app can go on.
          await client.query('ROLLBACK').catch(letGo);
          throw e;
        }
        letGo(e);
        if (e instanceof NoRoom) throw e;
        throw new Error(closed ? 'The reading was stopped.' : whyStopped(e), { cause: e });
      }
    };
    return kept ? use(kept.client) : borrow(use);
  };

  return {
    read: (options = {}) => inTurn(async () => {
      isReading = true;
      try {
        for (let n = 1; ; n++) {
          try { return await attempt(options, n === ATTEMPTS); } catch (e) { if (!(e instanceof ReadAgain)) throw e; }
        }
      } finally { isReading = false; }
    }),
    openSignal: () => inTurn(async () => {
      if (isPooled) return visits((use) => inTurn(() => borrow(use)));
      let mine: NonNullable<typeof kept> | null = null;
      let last = '';
      const leave = (): void => { if (mine && kept === mine) kept = null; mine?.client.connection.stream.destroy(); mine = null; };
      const look = async (): Promise<string> => {
        if (mine && kept !== mine) throw mine.gone;
        if (!mine) {
          const client = await connectOnce();
          mine = kept = { client, ...lookOn(client), gone: new Error('the connection is gone') };
        }
        try { last = await mine.look(); } catch (e) { leave(); throw e; }
        if (mine.free() < ROOMY) { const { client } = mine; mine = kept = null; await sayGoodbye(client); }
        return last;
      };
      await look();
      return {
        get pace() { return mine ? 0 : BETWEEN_VISITS; },
        // During a reading there is nothing to ask: what is saved meanwhile shows in the first look after it.
        look: async () => (isReading ? last : inTurn(look)),
        async close() { leave(); },
      };
    }),
    letGo() { for (const client of open) client.connection.stream.destroy(); },
    async close() {
      closed = true;
      // Not end(): that would wait for the query that is still running.
      for (const client of open) client.connection.stream.destroy();
    },
  };
}

/** Fails if there is no room, but looks twice: many apps use one more connection only for a moment. */
async function firstVisit(database: PostgresDatabase, mayTakeLast: boolean): Promise<{ host: string; isPooled: boolean }> {
  for (let isSecond = false; ; isSecond = true) {
    try {
      const { client, host } = await connectToFirst(database);
      try { await mayStay(client, !mayTakeLast && !client.isPooled); } catch (e) { if (e instanceof NoRoom) throw e; } finally { await client.end().catch(() => {}); }
      return { host, isPooled: client.isPooled };
    } catch (e) { if (!(e instanceof NoRoom) || isSecond) throw e; }
    await wait(SECOND_VISIT);
  }
}
const SECOND_VISIT = 500;

function whyStopped(e: unknown): string {
  if (e instanceof GaveWay) return e.message;
  const code = codeOf(e);
  // 08 and 57P are Postgres's own codes for a connection that ended. Node's codes start with E.
  return code === undefined || /^(08|57P|E)/.test(code)
    ? 'The connection to the database was lost during a reading. Check that the database is running, and that this computer is not too busy. Then try again.'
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

async function readOnce(client: LocalClient, { muted = [], noTimeLimit = [] }: ReadOptions, room: Room, clock: Clock, isLast: boolean, sparesLast: boolean): Promise<Reading> {
  // The first query fixes the moment that all the others see.
  await client.query('SELECT 1');
  const at = Date.now();
  const courtesy = new Courtesy(client, sparesLast);
  await courtesy.check([]);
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
  return { database: 'postgres', at, tables, notChecked, links: catalog.links, views: catalog.views, notes: [...(client.isPooled ? [POOLED] : []), ...catalog.notes] };
}
