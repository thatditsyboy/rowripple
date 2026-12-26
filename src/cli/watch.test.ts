import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { NO_CTRL_C, OWN_CONSOLE, pressCtrlC } from '../../test/ctrl-c.ts';
import { endsWith, folderFor } from '../../test/leftovers.ts';
import { sqlite } from '../readers/sqlite/driver.ts';
import { test } from '../../test/time-limit.ts';

const SERVER = process.env['ROWRIPPLE_TEST_PG'];
const skip = SERVER ? false : 'set ROWRIPPLE_TEST_PG to the address of a throwaway Postgres server';
const WATCH = import.meta.resolve('./watch.ts');

/** Runs `watch` in its own process, with the database written as an address only for this test. */
function start(address: string) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `const { fileURLToPath } = await import('node:url'); const { watch } = await import(process.argv[1]); const u = new URL(process.argv[2]); try { await watch(u.protocol === 'file:' ? { kind: 'sqlite', file: fileURLToPath(u) } : { kind: 'postgres', hosts: [u.hostname], port: Number(u.port || 5432), user: u.username, database: u.pathname.slice(1), password: () => decodeURIComponent(u.password), ssl: false }); console.log('stopped'); } catch (e) { console.error(e.message); process.exitCode = 1; }`, WATCH, address], OWN_CONSOLE);
  let out = '', err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const ended = new Promise<{ code: number | null; out: string; err: string }>((resolve) => child.on('close', (code) => resolve({ code, out, err })));
  const until = async (words: RegExp): Promise<RegExpExecArray> => {
    for (let i = 0; i < 200; i++) { const m = words.exec(out); if (m) return m; await new Promise((r) => setTimeout(r, 50)); }
    child.kill('SIGKILL');
    throw new Error(`not seen: ${words}\n${out}${err}`);
  };
  return { child, ended, until };
}

test('from the command to the changed row, then a clean stop', { skip }, async (t) => {
  const name = `rowripple_watch_${process.pid}`;
  const admin = new pg.Client(SERVER);
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(SERVER!);
  url.pathname = `/${name}`;
  const sql = new pg.Client(url.href);
  try {
    await sql.connect();
    await sql.query('CREATE TABLE orders(id int PRIMARY KEY, status text)');
    const run = start(url.href);
    endsWith(t, run.child);
    const page = (await run.until(/yourself: (\S+)/))[1]!;
    await run.until(/Ready\. Click something/);
    await sql.query("INSERT INTO orders VALUES (42, 'pending')");
    // Nothing is pressed: the row must show by itself.
    let html = '';
    for (let i = 0; i < 100 && !html.includes('1 row changed'); i++) { await new Promise((r) => setTimeout(r, 100)); html = await (await fetch(page)).text(); }
    assert.match(html, /1 row changed in 1 table/); assert.match(html, /pending/);
    await t.test('Ctrl+C ends it, also while the first reading waits for a lock', { skip: NO_CTRL_C }, async () => {
      pressCtrlC(run.child);
      const { code, out, err } = await run.ended;
      assert.deepEqual([code, err], [0, '']); assert.match(out, /stopped\n$/);
      if (url.password.length > 0) assert.ok(!out.includes(url.password));

      await sql.query('BEGIN; LOCK TABLE orders IN ACCESS EXCLUSIVE MODE');
      const early = start(url.href);
      endsWith(t, early.child);
      await early.until(/Getting ready/);
      pressCtrlC(early.child);
      const stopped = await early.ended;
      assert.deepEqual([stopped.code, stopped.err], [0, '']); assert.match(stopped.out, /yourself: \S+\nstopped\n$/);
      await sql.query('ROLLBACK');
    });
  } finally { await sql.end(); await admin.query(`DROP DATABASE ${name} WITH (FORCE)`); await admin.end(); }
});

test('Ctrl+Z in the middle of a large table gives up the reading, and it goes on afterwards', { skip: skip || (process.platform === 'win32' && 'Windows has no Ctrl+Z like this') }, async (t) => {
  const name = `rowripple_pause_${process.pid}`;
  const admin = new pg.Client(SERVER);
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(SERVER!);
  url.pathname = `/${name}`;
  const sql = new pg.Client(url.href);
  try {
    await sql.connect();
    await sql.query("CREATE TABLE big(id int PRIMARY KEY, x text) WITH (autovacuum_enabled = false); INSERT INTO big SELECT i, repeat('x', 1000) FROM generate_series(1, 150000) i");
    const run = start(url.href);
    endsWith(t, run.child);
    await run.until(/Ready\. Click something/);
    for (const moment of [0, 100]) {
      await sql.query('UPDATE big SET id = id WHERE id = 1');
      // Wait until it reads, then pause it while rows are on their way.
      const reads = async () => (await sql.query("SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND application_name = 'rowripple' AND query LIKE '%FETCH%' AND state <> 'idle'", [name])).rowCount! > 0;
      for (let i = 0; i < 2000 && !await reads(); i++) await new Promise((r) => setTimeout(r, 2));
      await new Promise((r) => setTimeout(r, moment));
      run.child.kill('SIGTSTP');
      await new Promise((r) => setTimeout(r, 200));
      await sql.query("SET lock_timeout = '3s'; ALTER TABLE big ALTER x SET DEFAULT 'y'");
      run.child.kill('SIGCONT');
      await new Promise((r) => setTimeout(r, 1500));
    }
    await sql.query("INSERT INTO big VALUES (0, 'after')");
    const page = (await run.until(/yourself: (\S+)/))[1]!;
    let html = '';
    for (let i = 0; i < 150 && !html.includes('1 row changed'); i++) { await new Promise((r) => setTimeout(r, 100)); html = await (await fetch(page)).text(); }
    assert.match(html, /1 row changed/);
  } finally { await sql.end(); await admin.query(`DROP DATABASE ${name} WITH (FORCE)`); await admin.end(); }
});

test('--use-last-connection reaches the reader, in both ways to start', { skip }, async (t) => {
  const user = `rowripple_last_${process.pid}`;
  const admin = new pg.Client(SERVER);
  await admin.connect();
  await admin.query(`CREATE ROLE ${user} LOGIN PASSWORD 'pw' CONNECTION LIMIT 1`);
  const url = new URL(SERVER!);
  url.username = user;
  url.password = 'pw';
  const program = (...args: string[]) => {
    const child = endsWith(t, spawn(process.execPath, [path.join(import.meta.dirname, 'main.ts'), ...args], OWN_CONSOLE));
    let all = '';
    for (const from of [child.stdout, child.stderr]) from.on('data', (d) => { all += d; if (/^Ready\./m.test(all)) child.kill('SIGKILL'); });
    return new Promise<string>((resolve) => child.on('close', () => resolve(all)));
  };
  try {
    for (const [before, after] of [[[], []], [['run'], ['--', process.execPath, '-e', '0']]] as const) {
      assert.match(await program(...before, '--db', url.href, ...after), /about to run out of free connections/);
      await new Promise((r) => setTimeout(r, 200));
      assert.match(await program(...before, '--use-last-connection', '--db', url.href, ...after), before.length ? /No rows changed in|no tables|Nothing could be checked/ : /^Ready\./m);
      await new Promise((r) => setTimeout(r, 200));
    }
  } finally {
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = '${user}'`);
    await new Promise((r) => setTimeout(r, 200));
    await admin.query(`DROP ROLE ${user}`);
    await admin.end();
  }
});

test('a SQLite file: the changed row shows by itself, and nothing stays beside the file', async (t) => {
  const folder = folderFor(t);
  const file = path.join(folder, 'shop.db');
  const app = (sql: string): void => { const db = new (sqlite().DatabaseSync)(file); db.exec(sql); db.close(); };
  app('CREATE TABLE orders(id INTEGER PRIMARY KEY, status TEXT)');
  const run = start(pathToFileURL(file).href);
  endsWith(t, run.child);
  const page = (await run.until(/yourself: (\S+)/))[1]!;
  await run.until(/Ready\. Click something/);
  app("INSERT INTO orders VALUES (42, 'pending')");
  let html = '';
  for (let i = 0; i < 100 && !html.includes('1 row changed'); i++) { await new Promise((r) => setTimeout(r, 100)); html = await (await fetch(page)).text(); }
  assert.match(html, /1 row changed in 1 table/); assert.match(html, /pending/);
  await t.test('Ctrl+C ends it and leaves nothing behind', { skip: NO_CTRL_C }, async () => {
    pressCtrlC(run.child);
    const { code, err } = await run.ended;
    assert.deepEqual([code, err, readdirSync(folder)], [0, '', ['shop.db']]);
  });
});

test('a database that is not there gives one plain sentence', async () => {
  const { code, out, err } = await start('postgres://u:Hunter2@127.0.0.1:1/x').ended;
  assert.deepEqual([code, out, err], [1, '', 'No database answers at 127.0.0.1:1. Start it (with Docker: "docker compose up"), or correct the port in the address.\n']);
});
