import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { APP } from './catalog.ts';
import { CANNOT_OPEN, errorCode, sqlite, type DatabaseSync } from './driver.ts';

/**
 * Never open the database or its side files with `fs`. When a program closes any handle on a file,
 * the system drops all its locks on that file, also those of an app running in the same process.
 */

/**
 * How to open a file so that nothing is left beside it.
 * - still: a WAL database that nobody has open. SQLite would create both side files, unless told that
 *   the file can't change. The caller must check that it really didn't.
 * - joined: a WAL database with its side files in place. They are used, never created or rebuilt.
 * - plain: SQLite's normal way.
 */
export type Way = 'still' | 'joined' | 'plain';
const SETTINGS = { still: 'immutable=1', joined: 'readonly_shm=1', plain: '' };

/** The file is attached to an empty database in memory, so that it can be let go before the copy is worked on. */
export function attach(file: string, way: Way): DatabaseSync {
  const address = `${addressOf(file)}?${['mode=ro', SETTINGS[way]].filter(Boolean).join('&')}`;
  // Both must store text the same way, which only an attempt can tell.
  for (const encoding of ['UTF-8', 'UTF-16le', 'UTF-16be']) {
    const db = new (sqlite().DatabaseSync)(':memory:');
    try {
      db.exec(`PRAGMA encoding = '${encoding}'`);
      db.prepare(`ATTACH ? AS ${APP}`).run(address);
      return db;
    } catch (e) {
      db.close();
      if (encoding === 'UTF-16be' || !(e as Error).message.includes('text encoding')) throw e;
    }
  }
  throw new Error('unreachable');
}

const addressOf = (file: string): string => pathToFileURL(file).href;

function openWith(file: string, settings: string): DatabaseSync {
  return new (sqlite().DatabaseSync)(new URL(addressOf(file) + settings), { readOnly: true });
}

const stat = (file: string) => statSync(file, { bigint: true, throwIfNoEntry: false });

/** The real place of the file: SQLite puts the side files there, not beside a link to it. */
export function locate(file: string): string {
  let real: string;
  try { real = realpathSync(file); } catch { throw new Error(`There is no database file at ${file}. Check the path, or start the app so that it creates the file.`); }
  if (!statSync(real).isFile()) throw new Error(`${file} is not a file. Give the path of the SQLite file itself.`);
  // SQLite would wait for ever for something to come out of a pipe. On Windows it would follow a link.
  for (const side of [`${real}-journal`, `${real}-wal`, `${real}-shm`]) {
    if (lstatSync(side, { throwIfNoEntry: false })?.isFile() === false) throw new Error(`${side} is not an ordinary file, so the database can't be opened safely. Remove it, then try again.`);
  }
  return real;
}

export function wayFor(file: string): Way {
  const wal = stat(`${file}-wal`);
  if (wal && existsSync(`${file}-shm`)) return 'joined';
  if (wal && wal.size > 0n) return 'plain';
  return usesWal(file) ? 'still' : 'plain';
}

/** Without locks SQLite refuses to open a WAL database, and says so before it creates any file. */
function usesWal(file: string): boolean {
  // In these two cases SQLite could take the app's journal for a forgotten one.
  if (existsSync(`${file}-journal`) || (stat(file)?.size ?? 0n) === 0n) return false;
  let db: DatabaseSync | undefined;
  try {
    db = openWith(file, '?nolock=1');
    db.prepare('SELECT 1 FROM sqlite_schema').get();
    return false;
  } catch (e) {
    return db !== undefined && errorCode(e) === CANNOT_OPEN;
  } finally { db?.close(); }
}

export function version(file: string): string {
  const s = stat(file);
  return s ? [s.ino, s.size, s.mtimeNs].join() : '';
}

/** File times move in small steps. Milliseconds in which a second write could leave the time unchanged. */
const STEP = 50;
/** Some drives, such as USB sticks, keep only whole seconds, or every second one. */
const LARGE_STEP = 2100;

export async function untilSettled(file: string): Promise<void> {
  if (couldChangeUnseen(stat(file), STEP)) await sleep(STEP);
}

/** True if the file was written so recently that another write could leave its times as they are. */
export function couldChangeUnseen(times: { readonly mtimeNs: bigint; readonly ctimeNs: bigint } | undefined, step?: number, now = Date.now()): boolean {
  if (!times) return false;
  const last = times.mtimeNs > times.ctimeNs ? times.mtimeNs : times.ctimeNs;
  return Math.abs(now - Number(last / 1_000_000n)) < (step ?? (last % 1_000_000_000n === 0n ? LARGE_STEP : STEP));
}

let looks = 0;

/**
 * Changes with every commit, without opening the file or taking a lock.
 * - With a write-ahead log, a commit writes to the -wal file.
 * - Without one, it writes to the database and then removes, empties or marks the -journal file.
 * A file that was written a moment ago could be written again without a new time. So such a look is
 * repeated, and if the file is still that fresh, the answer differs from every other one.
 */
export async function activity(file: string): Promise<string> {
  const files = [file, `${file}-wal`, `${file}-journal`];
  const isFresh = (): boolean => files.some((f) => couldChangeUnseen(stat(f)));
  if (isFresh()) await sleep(STEP);
  const now = files.map((f) => `${version(f)},${stat(f)?.ctimeNs ?? ''}`).join(';');
  // Asked after taking the versions: a write in between makes the file fresh.
  return isFresh() ? `${now};${++looks}` : now;
}

/** The side files that exist, by name, with the number that tells a new file from an old one. */
export function sideFiles(file: string): Map<string, bigint> {
  const found = new Map<string, bigint>();
  for (const name of [`${file}-wal`, `${file}-shm`]) {
    const s = stat(name);
    if (s) found.set(path.basename(name), s.ino);
  }
  return found;
}

/**
 * True if the side files are there but no program uses them. The first program to use them rebuilds
 * the -shm file, which holds only locks and an index. So if our opening rebuilt it, we are alone.
 * Asked twice, because the app may touch the file at the same moment.
 */
export async function isAbandoned(file: string): Promise<boolean> {
  for (let i = 0; i < 2; i++) {
    await sleep(10);
    const wal = version(`${file}-wal`);
    const shm = stat(`${file}-shm`);
    if (!wal || !shm) return false;
    try {
      const db = openWith(file, '');
      try { db.prepare('SELECT 1 FROM sqlite_schema').get(); } finally { db.close(); }
    } catch { return false; }
    const now = stat(`${file}-shm`);
    if (version(`${file}-wal`) !== wal || now?.ino !== shm.ino || now.ctimeNs === shm.ctimeNs) return false;
  }
  return true;
}
