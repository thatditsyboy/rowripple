/** A new SQLite file for each case, in its own temporary folder. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SqliteDatabase, TableRef } from '../../src/core/result.ts';
import type { Db, Session } from './harness.ts';

export interface SqliteDb extends Db {
  readonly database: SqliteDatabase;
  /** Closes the app, as if it were not running. Later calls to `run` open it again. */
  stopApp(): void;
  /** Fails if this process still has the file, or one beside it, open. Only while the app is stopped. */
  assertLetGo(): void;
}

/** The files of a folder that this process has open. Each system has its own way to tell. */
function openFiles(folder: string): string[] {
  const real = realpathSync(folder);
  const inside = (name: string): string[] => (name.startsWith(real) ? [path.basename(name)] : []);
  if (process.platform === 'linux') return readdirSync('/proc/self/fd').flatMap((fd) => { try { return inside(readlinkSync(`/proc/self/fd/${fd}`)); } catch { return []; } });
  // Windows lets nobody rename a file that is open.
  if (process.platform === 'win32') return readdirSync(real).filter((name) => { const at = path.join(real, name); try { renameSync(at, `${at}.moved`); renameSync(`${at}.moved`, at); return false; } catch { return true; } });
  return spawnSync('lsof', ['-Fn', '-p', String(process.pid)], { encoding: 'utf8' }).stdout.split('\n').filter((l) => l.startsWith('n')).flatMap((l) => inside(l.slice(1)));
}

const program = (file: string): DatabaseSync => new DatabaseSync(file, { timeout: 2000 });

export const freshSqlite = (journal: 'WAL' | 'DELETE') => async (): Promise<SqliteDb> => {
  const folder = mkdtempSync(path.join(tmpdir(), 'rowripple-contract-'));
  const file = path.join(folder, 'app.db');
  let app: DatabaseSync | undefined;
  const running = (): DatabaseSync => (app ??= program(file));
  running().exec(`PRAGMA journal_mode = ${journal}`);
  const stopApp = (): void => { app?.close(); app = undefined; };
  const list = (where: string): TableRef[] => running().prepare(`SELECT name FROM pragma_table_list WHERE schema = 'main' AND ${where}`).all().map((r) => ({ schema: null, name: r['name'] as string }));

  return {
    kind: 'sqlite', schema: null, database: { kind: 'sqlite', file }, stopApp,
    assertLetGo() { assert.deepEqual(openFiles(folder), [], 'the reader still has the file open'); },
    run: async (sql) => { running().exec(sql); },
    async session(): Promise<Session> {
      const other = program(file);
      return { run: async (sql) => { other.exec(sql); }, close: async () => { other.close(); } };
    },
    known: async () => ({
      tables: list("type IN ('table', 'virtual') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'"), views: list("type = 'view'"),
      mayAlsoList: list("type = 'shadow' OR (type = 'table' AND name LIKE 'sqlite\\_%' ESCAPE '\\')"),
    }),
    async fingerprint() {
      // While an app is running, every SQLite reader uses the app's -shm file for its locks.
      const files = readdirSync(folder).sort().filter((f) => !(app && f.endsWith('-shm')));
      return JSON.stringify(files.map((f) => [f, createHash('sha256').update(readFileSync(path.join(folder, f))).digest('hex')]));
    },
    async assertFree() {
      const other = new DatabaseSync(file, { timeout: 0 });
      try {
        if (journal === 'DELETE') assert.doesNotThrow(() => other.exec('BEGIN EXCLUSIVE; ROLLBACK'), 'the reader left the file locked');
        else {
          // A finished reading lets the app fold its log back into the file; an open one makes it wait.
          other.exec('CREATE TABLE IF NOT EXISTS app_writes (n integer); INSERT INTO app_writes VALUES (1)');
          assert.equal(other.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()!['busy'], 0, 'the reader left a transaction open');
        }
      } finally { other.close(); }
    },
    assertGone: async () => {},
    auditTrigger: 'CREATE TRIGGER copy_id AFTER INSERT ON orders BEGIN INSERT INTO audit VALUES (NEW.id); END',
    async close() { stopApp(); rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); },
  };
};
