import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { sqlite } from '../readers/sqlite/driver.ts';
import { test } from '../../test/time-limit.ts';

const SERVER = process.env['ROWRIPPLE_TEST_PG'];
const skip = SERVER ? false : 'set ROWRIPPLE_TEST_PG to the address of a throwaway Postgres server';
const WATCH = path.join(import.meta.dirname, 'watch.ts');

/** Runs `watch` in its own process, with the database written as an address only for this test. */
function start(address: string) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `const { fileURLToPath } = await import('node:url'); const { watch } = await import(process.argv[1]); const u = new URL(process.argv[2]); try { await watch(u.protocol === 'file:' ? { kind: 'sqlite', file: fileURLToPath(u) } : { kind: 'postgres', hosts: [u.hostname], port: Number(u.port || 5432), user: u.username, database: u.pathname.slice(1), password: () => decodeURIComponent(u.password), ssl: false }); console.log('stopped'); } catch (e) { console.error(e.message); process.exitCode = 1; }`, WATCH, address]);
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

test('from the command to the changed row, then a clean stop', { skip }, async () => {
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
    const page = (await run.until(/yourself: (\S+)/))[1]!;
    await run.until(/Ready\. Click something/);
    await sql.query("INSERT INTO orders VALUES (42, 'pending')");
    // Nothing is pressed: the row must show by itself.
    let html = '';
    for (let i = 0; i < 100 && !html.includes('1 row changed'); i++) { await new Promise((r) => setTimeout(r, 100)); html = await (await fetch(page)).text(); }
    assert.match(html, /1 row changed in 1 table/); assert.match(html, /pending/);
    run.child.kill('SIGINT');
    const { code, out, err } = await run.ended;
    assert.deepEqual([code, err], [0, '']); assert.match(out, /stopped\n$/);
    if (url.password.length > 0) assert.ok(!out.includes(url.password));

    // Ctrl+C while the first reading still waits for a lock.
    await sql.query('BEGIN; LOCK TABLE orders IN ACCESS EXCLUSIVE MODE');
    const early = start(url.href);
    await early.until(/Getting ready/);
    early.child.kill('SIGINT');
    const stopped = await early.ended;
    assert.deepEqual([stopped.code, stopped.err], [0, '']); assert.match(stopped.out, /yourself: \S+\nstopped\n$/);
    await sql.query('ROLLBACK');
  } finally { await sql.end(); await admin.query(`DROP DATABASE ${name} WITH (FORCE)`); await admin.end(); }
});

test('a SQLite file: the changed row shows by itself, and nothing stays beside the file', async (t) => {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'rowripple-watch-'));
  t.after(() => rmSync(folder, { recursive: true }));
  const file = path.join(folder, 'shop.db');
  const app = (sql: string): void => { const db = new (sqlite().DatabaseSync)(file); db.exec(sql); db.close(); };
  app('CREATE TABLE orders(id INTEGER PRIMARY KEY, status TEXT)');
  const run = start(pathToFileURL(file).href);
  const page = (await run.until(/yourself: (\S+)/))[1]!;
  await run.until(/Ready\. Click something/);
  app("INSERT INTO orders VALUES (42, 'pending')");
  let html = '';
  for (let i = 0; i < 100 && !html.includes('1 row changed'); i++) { await new Promise((r) => setTimeout(r, 100)); html = await (await fetch(page)).text(); }
  assert.match(html, /1 row changed in 1 table/); assert.match(html, /pending/);
  run.child.kill('SIGINT');
  const { code, err } = await run.ended;
  assert.deepEqual([code, err, readdirSync(folder)], [0, '', ['shop.db']]);
});

test('a database that is not there gives one plain sentence', async () => {
  const { code, out, err } = await start('postgres://u:Hunter2@127.0.0.1:1/x').ended;
  assert.deepEqual([code, out, err], [1, '', 'No database answers at 127.0.0.1:1. Start it (with Docker: "docker compose up"), or correct the port in the address.\n']);
});
