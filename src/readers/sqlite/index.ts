import { statSync, realpathSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { tableId, type Link, type NotChecked, type NotCheckedCode, type Reader, type Reading, type ReadOptions, type SqliteDatabase, type TableRef, type TableRows } from '../../core/result.ts';
import { readCatalog, readLinks, readSource, refTo, type Catalog } from './catalog.ts';
import { BUSY, CANNOT_OPEN, DISK, errorCode, NOT_A_DATABASE, PROTOCOL, READ_ONLY, sqlite, type DatabaseSync } from './driver.ts';
import { isAbandoned, open, sideFiles, untilSettled, version, wayFor, type Way } from './file.ts';
import { Obstacle, readRows, Room } from './rows.ts';

const MEMORY_LIMIT = 500_000_000;
/** Milliseconds. */
const LOCK_LIMIT = 2000;
const ATTEMPTS = 5;

/** The whole file can't be read now. The message completes "The database file ..." and "... it ...". */
class FileObstacle extends Error {
  readonly code: NotCheckedCode;
  constructor(code: NotCheckedCode, message: string) { super(message); this.code = code; }
}

/** What an earlier look found. It gives names to the tables of a file that can't be read now. */
interface Known { readonly tables: readonly TableRef[]; readonly views: readonly TableRef[]; readonly links: readonly Link[] }

/** Looks at the file once at the start, so that a mistake shows before the first reading. */
export async function openSqlite(database: SqliteDatabase, memoryLimit = MEMORY_LIMIT): Promise<Reader> {
  sqlite();
  let known: Known | undefined;
  let closed = false;
  let lastWal = version(`${locate(database.file)}-wal`);

  /** Runs `work` in one consistent view of the file, and returns notes about side files. */
  async function inOneView<T>(work: (db: DatabaseSync) => T): Promise<{ value: T; notes: string[] }> {
    const end = Date.now() + LOCK_LIMIT;
    const created = new Map<string, bigint>();
    for (let attempt = 1; ;) {
      if (closed) throw new Error('The reading was stopped.');
      const file = locate(database.file);
      const way = attempt > ATTEMPTS ? 'plain' : wayFor(file);
      if (way === 'still') await untilSettled(file);
      const before = version(file);
      const filesBefore = sideFiles(file);
      let value: T | undefined;
      let failure: unknown;
      try { value = lookOnce(file, way, work); } catch (e) { failure = e; }
      if (way !== 'still') for (const [name, id] of sideFiles(file)) if (filesBefore.get(name) !== id) created.set(name, id);

      const code = errorCode(failure);
      if (code === BUSY || code === PROTOCOL) {
        if (Date.now() > end) throw new FileObstacle('locked', 'is held by another program');
        await sleep(10);
        continue;
      }
      // The app opened or closed the file at this very moment, so the way chosen no longer fits.
      if ((way === 'still' && version(file) !== before) || (way === 'joined' && (code === CANNOT_OPEN || code === READ_ONLY))) { attempt++; continue; }
      if (failure) throw explain(failure);

      const notes: string[] = [];
      const wal = version(`${file}-wal`);
      if (way === 'joined' && wal !== lastWal && await isAbandoned(file)) {
        notes.push(`The app has closed the database, but ${[...sideFiles(file).keys()].join(' and ')} stayed beside it. This can happen when the app closes during a reading. Nothing is lost: SQLite tidies up when the app next opens and closes the database.`);
      }
      lastWal = wal;
      const now = sideFiles(file);
      const left = [...created].filter(([name, id]) => now.get(name) === id).map(([name]) => name);
      if (left.length > 0) notes.push(`${left.join(' and ')} appeared beside the database during the reading and may come from it. Nothing is lost: SQLite tidies up when the app next opens and closes the database.`);
      return { value: value as T, notes };
    }
  }

  try {
    known = (await inOneView(readKnown)).value.known;
  } catch (e) {
    // A file that is only busy can be read later.
    if (!(e instanceof FileObstacle)) throw e;
    if (e.code !== 'locked') throw sentence(e);
  }

  return {
    async read(options = {}) {
      try {
        const { value, notes } = await inOneView((db) => readAll(db, options, new Room(memoryLimit)));
        known = value.known;
        return { ...value.reading, notes: [...value.reading.notes, ...notes] };
      } catch (e) {
        if (!(e instanceof FileObstacle)) throw e;
        if (!known) throw sentence(e);
        return nothingRead(known, e, options);
      }
    },
    async close() { closed = true; },
  };
}

const sentence = (e: FileObstacle): Error => new Error(`The database file ${e.message}, so nothing could be read.`, { cause: e.cause });

/** The real place of the file: SQLite puts the side files there, not beside a link to it. */
function locate(file: string): string {
  let real: string;
  try { real = realpathSync(file); } catch { throw new Error(`There is no database file at ${file}. Check the path, or start the app so that it creates the file.`); }
  if (!statSync(real).isFile()) throw new Error(`${file} is not a file. Give the path of the SQLite file itself.`);
  return real;
}

function lookOnce<T>(file: string, way: Way, work: (db: DatabaseSync) => T): T {
  const db = open(file, way);
  try {
    db.exec('BEGIN');
    return work(db);
  } finally { db.close(); }
}

const CONCERNS_FILE = new Set([BUSY, READ_ONLY, DISK, CANNOT_OPEN, PROTOCOL, NOT_A_DATABASE]);

function explain(e: unknown): unknown {
  switch (errorCode(e)) {
    case NOT_A_DATABASE: return new Error('This file is not a SQLite database, or it is encrypted. Check the path.', { cause: e });
    case READ_ONLY: return new FileObstacle('failed', 'holds unfinished work of an app that stopped suddenly and must be opened by that app first');
    case CANNOT_OPEN: return new FileObstacle('no-permission', "can't be opened by this user");
    case undefined: return e;
    default: return new FileObstacle('failed', `can't be read (SQLite error ${errorCode(e)})`);
  }
}

function readKnown(db: DatabaseSync): { catalog: Catalog; known: Known; notes: string[] } {
  const catalog = readCatalog(db);
  const { names, notChecked, storage, views } = catalog;
  const tables = [...names.map(refTo), ...notChecked.map((n) => n.table), ...[...storage.values()].flat().map(refTo)];
  const { links, notes } = readLinks(db, [...tables, ...views].map((t) => t.name));
  return { catalog, known: { tables, views, links }, notes };
}

const MUTED = { code: 'muted', reason: 'muted by you' } as const;

function nothingRead({ tables, views, links }: Known, e: FileObstacle, { muted = [] }: ReadOptions): Reading {
  const mutedIds = new Set(muted.map(tableId));
  const reason = `the database file ${e.message}`;
  return {
    database: 'sqlite', at: Date.now(), tables: [], views, links, notes: [],
    notChecked: tables.map((table): NotChecked => ({ table, ...(mutedIds.has(tableId(table)) ? MUTED : { code: e.code, reason }) })),
  };
}

function readAll(db: DatabaseSync, { muted = [] }: ReadOptions, room: Room): { reading: Reading; known: Known } {
  // The first query fixes the moment that all the others see.
  db.prepare('SELECT 1 FROM main.sqlite_schema').get();
  const at = Date.now();
  const { catalog, known, notes } = readKnown(db);
  const mutedIds = new Set(muted.map(tableId));
  const isMuted = (name: string): boolean => mutedIds.has(tableId(refTo(name)));
  const notChecked = new Map<string, NotChecked>();
  const skip = (name: string, why: Pick<NotChecked, 'code' | 'reason'>): void => { notChecked.set(name, { table: refTo(name), ...(isMuted(name) ? MUTED : why) }); };
  for (const n of catalog.notChecked) skip(n.table.name, n);

  const tables: TableRows[] = [];
  for (const name of catalog.names) {
    if (isMuted(name)) { skip(name, MUTED); continue; }
    try {
      const { table, columns, key } = readSource(db, name);
      tables.push({ table, columns: columns.map((c) => c.name), key, rows: readRows(db, name, columns, room) });
    } catch (e) {
      if (CONCERNS_FILE.has(errorCode(e) ?? 0)) throw e;
      skip(name, e instanceof Obstacle ? { code: e.code, reason: e.message } : { code: 'failed', reason: whyFailed(e) });
    }
  }

  for (const [owner, parts] of catalog.storage) {
    if (notChecked.has(owner)) for (const part of parts) skip(part, { code: 'unsupported', reason: `it belongs to ${owner}, which is not checked` });
    else notes.push(`${parts.join(', ')} belong to ${owner}, which is checked. They are its internal storage and are not listed.`);
  }
  return { reading: { database: 'sqlite', at, tables, notChecked: [...notChecked.values()], links: known.links, views: known.views, notes }, known };
}

/** SQLite's message can quote a value, so only the kind that names a missing part is repeated. */
function whyFailed(e: unknown): string {
  const missing = /^(no such (module|function|collation sequence|tokenizer)|unknown function): [\w.()-]+$/.exec((e as Error).message)?.[0];
  return missing ? `SQLite can't read it here: ${missing}` : `SQLite can't read it (error ${errorCode(e) ?? 'unknown'})`;
}
