import { setTimeout as sleep } from 'node:timers/promises';
import { tableId, type Link, type NotChecked, type NotCheckedCode, type Reader, type Reading, type ReadOptions, type SqliteDatabase, type TableRef, type TableRows } from '../../core/result.ts';
import { APP, readCatalog, readLinks, readSource, refTo, type Catalog, type Source } from './catalog.ts';
import { BUSY, CANNOT_OPEN, DISK, errorCode, NO_MEMORY, NOT_A_DATABASE, PROTOCOL, READ_ONLY, sqlite, type DatabaseSync } from './driver.ts';
import { activity, attach, isAbandoned, locate, sideFiles, untilSettled, version, wayFor, type Way } from './file.ts';
import { checkSize, copy, Obstacle, readRows, Room } from './rows.ts';

const MEMORY_LIMIT = 500_000_000;
/** Milliseconds. */
const LOCK_LIMIT = 2000;
const ATTEMPTS = 5;

/** The whole file can't be read now. The message completes "The database file ..." and "... it ...". */
class FileObstacle extends Error {
  readonly code: NotCheckedCode;
  readonly nextStep: string | undefined;
  constructor(code: NotCheckedCode, message: string, nextStep?: string) { super(message); this.code = code; this.nextStep = nextStep; }
}

/** Files stay for several reasons that can't be told apart: a crash, a program made to leave them, or our own reading. */
const KEEP = "SQLite made them for this database and they can hold its latest changes, so don't delete them.";

/** What an earlier look found. It gives names to the tables of a file that can't be read now. */
interface Known { readonly tables: readonly TableRef[]; readonly views: readonly TableRef[]; readonly links: readonly Link[] }

/** Looks at the file once at the start, so that a mistake shows before the first reading. */
export async function openSqlite(database: SqliteDatabase, memoryLimit = MEMORY_LIMIT): Promise<Reader> {
  sqlite();
  let known: Known | undefined;
  let closed = false;
  const measured = new Set<string>();
  let lastWal = version(`${locate(database.file)}-wal`);

  /**
   * Runs `work` in one consistent view of the file. Then lets go of the file and gives what `work` copied
   * to `finish`, with notes about side files.
   */
  async function inOneView<T, R>(work: (db: DatabaseSync) => T, finish: (value: T, db: DatabaseSync, notes: string[]) => R): Promise<R> {
    const end = Date.now() + LOCK_LIMIT;
    const created = new Map<string, bigint>();
    for (let attempt = 1; ;) {
      if (closed) throw new Error('The reading was stopped.');
      const file = locate(database.file);
      const way = attempt > ATTEMPTS ? 'plain' : wayFor(file);
      if (way === 'still') await untilSettled(file);
      const before = version(file);
      const filesBefore = sideFiles(file);
      let look: { value: T; db: DatabaseSync } | undefined;
      let failure: unknown;
      try { look = lookOnce(file, way, work); } catch (e) { failure = e; }
      if (way !== 'still') for (const [name, id] of sideFiles(file)) if (filesBefore.get(name) !== id) created.set(name, id);

      const code = errorCode(failure);
      if (code === BUSY || code === PROTOCOL) {
        if (Date.now() > end) throw new FileObstacle('locked', 'is held by another program');
        await sleep(10);
        continue;
      }
      // The app opened or closed the file at this very moment, so the way chosen no longer fits.
      if ((way === 'still' && version(file) !== before) || (way === 'joined' && (code === CANNOT_OPEN || code === READ_ONLY))) { look?.db.close(); attempt++; continue; }
      if (!look) throw explain(failure);

      const notes: string[] = [];
      const wal = version(`${file}-wal`);
      if (way === 'joined' && wal !== lastWal && await isAbandoned(file)) {
        notes.push(`${[...sideFiles(file).keys()].join(' and ')} were still beside the database at the end of this reading, although no program seemed to be using it. ${KEEP}`);
      }
      lastWal = wal;
      const now = sideFiles(file);
      const left = [...created].filter(([name, id]) => now.get(name) === id).map(([name]) => name);
      if (left.length > 0) notes.push(`${left.join(' and ')} appeared beside the database during the reading and may come from it. ${KEEP}`);
      try { return finish(look.value, look.db, notes); } finally { look.db.close(); }
    }
  }

  try {
    known = await inOneView(readKnown, (found) => found.known);
  } catch (e) {
    // A file that is only busy can be read later.
    if (!(e instanceof FileObstacle)) throw e;
    if (e.code !== 'locked') throw sentence(e);
  }

  const read = async (options: ReadOptions): Promise<Reading> => {
    try {
      return await inOneView((db) => copyAll(db, options, new Room(memoryLimit), measured), (copied, db, notes) => {
        known = copied.known;
        return convert(copied, db, new Room(memoryLimit), notes);
      });
    } catch (e) {
      if (!(e instanceof FileObstacle)) throw e;
      if (!known) throw sentence(e);
      return nothingRead(known, e, options);
    }
  };
  const running = new Set<Promise<Reading>>();

  return {
    async read(options = {}) {
      const reading = read(options);
      running.add(reading);
      try { return await reading; } finally { running.delete(reading); }
    },
    async openSignal() {
      // Looks at names only, so there is nothing to keep open.
      return { look: async () => activity(locate(database.file)), close: async () => {} };
    },
    async close() {
      closed = true;
      // An unfinished reading could open the file once more, and on Windows that stops the app from replacing it.
      await Promise.allSettled(running);
    },
  };
}

const NEXT_STEP: Partial<Record<NotCheckedCode, string>> = { locked: 'Try again in a moment.', 'no-permission': 'Check who may read the file.' };
const sentence = (e: FileObstacle): Error => new Error(`The database file ${e.message}, so nothing could be read. ${e.nextStep ?? NEXT_STEP[e.code] ?? 'Check that the app itself can still open it.'}`, { cause: e.cause });

function lookOnce<T>(file: string, way: Way, work: (db: DatabaseSync) => T): { value: T; db: DatabaseSync } {
  const db = attach(file, way);
  try {
    db.exec('BEGIN');
    const value = work(db);
    db.exec(`COMMIT; DETACH ${APP}`);
    return { value, db };
  } catch (e) {
    db.close();
    throw e;
  }
}

const CONCERNS_FILE = new Set([BUSY, READ_ONLY, DISK, CANNOT_OPEN, PROTOCOL, NOT_A_DATABASE, NO_MEMORY]);

function explain(e: unknown): unknown {
  switch (errorCode(e)) {
    case NOT_A_DATABASE: return new Error('This file is not a SQLite database, or it is encrypted. Check the path.', { cause: e });
    case READ_ONLY: return new FileObstacle('failed', 'holds unfinished work of an app that stopped suddenly and must be opened by that app first', 'Start the app once, then try again.');
    case CANNOT_OPEN: return new FileObstacle('no-permission', "can't be opened by this user");
    case undefined: return e;
    default: return new FileObstacle('failed', `can't be read (SQLite error ${errorCode(e)})`);
  }
}

function readKnown(db: DatabaseSync): { catalog: Catalog; known: Known; notes: string[] } {
  const catalog = readCatalog(db);
  const { notChecked, storage, views } = catalog;
  const tables = [...[...catalog.tables.keys()].map(refTo), ...notChecked.map((n) => n.table), ...[...storage.values()].flat().map(refTo)];
  const { links, notes } = readLinks(db, tables.map((t) => t.name));
  return { catalog, known: { tables, views, links }, notes };
}

const MUTED = { code: 'muted', reason: 'you chose to stop checking it' } as const;

function nothingRead({ tables, views, links }: Known, e: FileObstacle, { muted = [] }: ReadOptions): Reading {
  const mutedIds = new Set(muted.map(tableId));
  const reason = `the database file ${e.message}`;
  return {
    database: 'sqlite', at: Date.now(), tables: [], views, links, notes: [],
    notChecked: tables.map((table): NotChecked => ({ table, ...(mutedIds.has(tableId(table)) ? MUTED : { code: e.code, reason }) })),
  };
}

interface Copied {
  readonly at: number;
  readonly known: Known;
  readonly notes: readonly string[];
  readonly catalog: Catalog;
  readonly copies: readonly { readonly source: Source; readonly name: string }[];
  readonly skipped: Map<string, NotChecked>;
  readonly skip: (name: string, why: Pick<NotChecked, 'code' | 'reason'>) => void;
}

/** Bytes. A smaller file can't hold a table too large for memory, unless it was made to deceive. */
const LARGE_FILE = 100_000_000;

/** Holds the file, so it does only what needs the file. `measured` has the tables whose size was found to be harmless. */
function copyAll(db: DatabaseSync, { muted = [] }: ReadOptions, room: Room, measured: Set<string>): Copied {
  // The first query fixes the moment that all the others see.
  db.prepare(`SELECT 1 FROM ${APP}.sqlite_schema`).get();
  const at = Date.now();
  const { catalog, known, notes } = readKnown(db);
  const mutedIds = new Set(muted.map(tableId));
  const skipped = new Map<string, NotChecked>();
  const skip: Copied['skip'] = (name, { code, reason }) => { skipped.set(name, { table: refTo(name), ...(mutedIds.has(tableId(refTo(name))) ? MUTED : { code, reason }) }); };
  for (const n of catalog.notChecked) skip(n.table.name, n);

  const pragma = (name: string): number => Number(Object.values(db.prepare(`PRAGMA ${APP}.${name}`).get()!)[0]);
  const isLarge = pragma('page_count') * pragma('page_size') > LARGE_FILE;
  const copies: { source: Source; name: string }[] = [];
  for (const [table, sql] of catalog.tables) {
    if (mutedIds.has(tableId(refTo(table)))) { skip(table, MUTED); continue; }
    try {
      const source = readSource(db, table, sql);
      if (isLarge || !measured.has(sql)) checkSize(db, source, room);
      measured.add(sql);
      const name = `t${copies.length}`;
      copy(db, source, name);
      copies.push({ source, name });
    } catch (e) {
      if (CONCERNS_FILE.has(errorCode(e) ?? 0)) throw e;
      skip(table, whyNot(e));
    }
  }
  return { at, known, notes, catalog, copies, skipped, skip };
}

function convert({ at, known, notes: found, catalog, copies, skipped, skip }: Copied, db: DatabaseSync, room: Room, fileNotes: readonly string[]): Reading {
  const notes = [...found];
  const tables: TableRows[] = [];
  for (const { source: { table, columns, key, leftOut }, name } of copies) {
    try {
      tables.push({ table, columns: columns.map((c) => c.name), types: columns.map((c) => c.type), key, rows: readRows(db, name, columns, room) });
      if (leftOut.length > 0) notes.push(`${table.name} has computed columns that are not shown, because working them out could take very long: ${leftOut.join(', ')}. They follow from the other columns, so no change is missed.`);
    } catch (e) { skip(table.name, whyNot(e)); }
    db.exec(`DROP TABLE main.${name}`);
  }
  for (const [owner, parts] of catalog.storage) {
    if (skipped.has(owner)) for (const part of parts) skip(part, { code: 'unsupported', reason: `it belongs to ${owner}, which is not checked` });
    else notes.push(`${parts.join(', ')} belong to ${owner}, which is checked. They are its internal storage and are not listed.`);
  }
  return { database: 'sqlite', at, tables, notChecked: [...skipped.values()], links: known.links, views: known.views, notes: [...notes, ...fileNotes] };
}

const whyNot = (e: unknown): Pick<NotChecked, 'code' | 'reason'> => (e instanceof Obstacle ? { code: e.code, reason: e.message } : { code: 'failed', reason: whyFailed(e) });

/** SQLite's message can quote a value, so only the kind that names a missing part is repeated. */
function whyFailed(e: unknown): string {
  const missing = /^(no such (module|function|collation sequence|tokenizer)|unknown function): [\w.()-]+$/.exec((e as Error).message)?.[0];
  return missing ? `SQLite can't read it here: ${missing}` : `SQLite can't read it (error ${errorCode(e) ?? 'unknown'})`;
}
