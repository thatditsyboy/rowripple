import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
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
const SETTINGS = { still: '?immutable=1', joined: '?readonly_shm=1', plain: '' };

export function open(file: string, way: Way): DatabaseSync {
  return openWith(file, SETTINGS[way]);
}

function openWith(file: string, settings: string): DatabaseSync {
  return new (sqlite().DatabaseSync)(new URL(pathToFileURL(file).href + settings), { readOnly: true });
}

const stat = (file: string) => statSync(file, { bigint: true, throwIfNoEntry: false });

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

/** File times move in small steps. A write right after another one could leave the time unchanged. */
export async function untilSettled(file: string): Promise<void> {
  const age = Date.now() - Number(stat(file)?.mtimeMs ?? 0n);
  if (age >= 0 && age < 50) await sleep(50);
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
      const db = open(file, 'plain');
      try { db.prepare('SELECT 1 FROM sqlite_schema').get(); } finally { db.close(); }
    } catch { return false; }
    const now = stat(`${file}-shm`);
    if (version(`${file}-wal`) !== wal || now?.ino !== shm.ino || now.ctimeNs === shm.ctimeNs) return false;
  }
  return true;
}
