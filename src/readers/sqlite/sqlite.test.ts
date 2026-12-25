// What the shared contract tests don't cover: side files, other processes, odd values and special tables.
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Reading } from '../../core/result.ts';
import { openSqlite } from './index.ts';

function folderFor(t: TestContext): string {
  const folder = mkdtempSync(path.join(tmpdir(), 'rowripple-sqlite-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

function make(t: TestContext, sql: string, name = 'app.db'): string {
  const file = path.join(folderFor(t), name);
  const db = new DatabaseSync(file);
  db.exec(sql);
  db.close();
  return file;
}

async function readOnce(file: string, limit?: number): Promise<Reading> {
  const reader = await openSqlite({ kind: 'sqlite', file }, limit);
  try { return await reader.read(); } finally { await reader.close(); }
}

const rows = (reading: Reading, table: string): unknown => reading.tables.find((x) => x.table.name === table)?.rows;
const reasons = (reading: Reading): Record<string, string> => Object.fromEntries(reading.notChecked.map((n) => [n.table.name, n.reason]));

/** Another program: runs SQL sent to it, one line at a time, and answers each. */
async function program(t: TestContext, file: string): Promise<{ run(sql: string): Promise<void>; quit(): Promise<void>; kill(): Promise<void> }> {
  const child: ChildProcess = spawn(process.execPath, ['--no-warnings', '-e', `
    const db = new (require('node:sqlite').DatabaseSync)(process.argv[1], { timeout: 5000 });
    require('node:readline').createInterface({ input: process.stdin }).on('line', (sql) => { db.exec(JSON.parse(sql)); console.log('done'); }).on('close', () => db.close());`, file], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  const ended = once(child, 'exit');
  return {
    async run(sql) { const answer = once(child.stdout!, 'data'); child.stdin!.write(`${JSON.stringify(sql)}\n`); await Promise.race([answer, ended.then(() => { throw new Error('the program stopped'); })]); },
    async quit() { child.stdin!.end(); await ended; },
    async kill() { child.kill('SIGKILL'); await ended; },
  };
}

const contents = (file: string): Record<string, string> => Object.fromEntries(readdirSync(path.dirname(file)).sort().map((f) => [f, readFileSync(path.join(path.dirname(file), f)).toString('base64')]));

test('values that Node or SQLite would cut, round or mix up', async (t) => {
  const file = make(t, `CREATE TABLE v (label text, any_type, words text);
    INSERT INTO v VALUES ('zero', 'a' || char(0) || 'b', 'a' || char(0)), ('broken', CAST(x'61ff' AS text), CAST(x'ff' AS text)),
      ('real', 1.0, '1.0'), ('large', 1e21, 'x'), ('small', 1.5e-7, 'x'), ('infinite', -9e999, '-Inf'), ('mark', char(65533), char(65279) || 'x'),
      ('bytes', x'0a', 'X''0A'''), ('quoted', '''7''', '''7'''), ('spelled', 'CAST(X''FF'' AS TEXT)', 'CAST(X''FF'' AS TEXT)'), ('plain', 'it''s', '''tis')`);
  const reading = await readOnce(file);
  assert.deepEqual(rows(reading, 'v'), [
    ['zero', 'a\0b', 'a\0'], ['broken', "CAST(X'61FF' AS TEXT)", "CAST(X'FF' AS TEXT)"],
    ['real', '1.0', '1.0'], ['large', '1.0e+21', 'x'], ['small', '1.5e-7', 'x'], ['infinite', '-Inf', '-Inf'], ['mark', '\uFFFD', '\uFEFFx'],
    ['bytes', "X'0A'", "'X''0A'''"], ['quoted', "'''7'''", "'7'"], ['spelled', "'CAST(X''FF'' AS TEXT)'", "'CAST(X''FF'' AS TEXT)'"], ['plain', "it's", "'tis"],
  ]);
});

test('a zero character is seen in a table where all text is valid', async (t) => {
  const file = make(t, "CREATE TABLE v (a text); INSERT INTO v VALUES ('a' || char(0) || 'b')");
  assert.deepEqual(rows(await readOnce(file), 'v'), [['a\0b']]);
});

test('text stored as UTF-16', async (t) => {
  const file = make(t, "PRAGMA encoding = 'UTF-16le'; CREATE TABLE v (a text); INSERT INTO v VALUES ('é 🧾'), ('a' || char(0) || 'é'); CREATE TABLE half (a text); INSERT INTO half VALUES (CAST(x'00d84100' AS text))");
  const reading = await readOnce(file);
  assert.deepEqual(rows(reading, 'v'), [['é 🧾'], ['a\0é']]);
  assert.deepEqual(rows(reading, 'half'), [["CAST(X'00D84100' AS TEXT)"]]);
});

test('special tables are read or named, together with their storage', async (t) => {
  const file = make(t, `CREATE TABLE auto (id integer PRIMARY KEY AUTOINCREMENT, body text); INSERT INTO auto VALUES (1, 'hi');
    CREATE VIRTUAL TABLE old USING fts4(body); INSERT INTO old VALUES ('text');
    CREATE VIRTUAL TABLE "using fts5(a, content='')" USING fts5(content, other); INSERT INTO "using fts5(a, content='')" VALUES ('c', 42);
    CREATE VIRTUAL TABLE outside USING fts5(body, content = "auto"); CREATE VIRTUAL TABLE words USING fts5vocab(old, row);
    CREATE VIRTUAL TABLE boxes USING rtree(id, x0, x1, +note); INSERT INTO boxes VALUES (1, 0.5, 2, 'n')`);
  const db = new DatabaseSync(file);
  if ('enableDefensive' in db) (db.enableDefensive as (on: boolean) => void)(false);
  db.exec("PRAGMA writable_schema = 1; INSERT INTO sqlite_schema VALUES ('table', 'vectors', 'vectors', 0, 'CREATE VIRTUAL TABLE vectors USING vec0(x)')");
  db.close();
  const reading = await readOnce(file);
  assert.deepEqual(rows(reading, 'old'), [['text']]);
  assert.deepEqual(rows(reading, "using fts5(a, content='')"), [['c', '42']]);
  assert.deepEqual(rows(reading, 'boxes'), [['1', '0.5', '2.0', 'n']]);
  const named = reasons(reading);
  assert.match(named['outside']!, /keeps no text/);
  assert.match(named['outside_data']!, /belongs to outside/);
  assert.match(named['words']!, /fts5vocab/);
  assert.match(named['vectors']!, /vec0/);
  assert.match(named['sqlite_sequence']!, /bookkeeping/);
  assert.ok(reading.notes.some((n) => /boxes_node.*belong to boxes/.test(n)));
});

test('a table whose generated column needs a function of the app is named, the others are read', async (t) => {
  const file = path.join(folderFor(t), 'app.db');
  const db = new DatabaseSync(file);
  db.function('secret', { deterministic: true }, (x) => x);
  db.exec("CREATE TABLE a (x, y AS (secret(x))); INSERT INTO a (x) VALUES (1); CREATE TABLE b (x); INSERT INTO b VALUES ('private'); ALTER TABLE b ADD COLUMN y AS (json_extract('{}', x)); CREATE TABLE c (x); INSERT INTO c VALUES (1)");
  db.close();
  const reading = await readOnce(file);
  assert.match(reasons(reading)['a']!, /secret/);
  assert.ok(reasons(reading)['b']);
  assert.ok(!JSON.stringify(reading).includes('private'));
  assert.deepEqual(rows(reading, 'c'), [['1']]);
});

test('links that point at nothing do not stop a reading', async (t) => {
  const file = make(t, 'CREATE TABLE Parent (Id integer PRIMARY KEY); CREATE TABLE child (a REFERENCES PARENT (ID), b REFERENCES gone (x), c REFERENCES gone)');
  const reading = await readOnce(file);
  const link = (from: string, to: string, column: string) => ({ from: { schema: null, name: 'child' }, fromColumns: [from], to: { schema: null, name: to }, toColumns: [column] });
  assert.deepEqual([...reading.links].sort((x, y) => (x.fromColumns[0]! < y.fromColumns[0]! ? -1 : 1)), [link('a', 'Parent', 'Id'), link('b', 'gone', 'x')]);
  assert.ok(reading.notes.some((n) => n.includes('gone')));
});

test('a table too large for memory is named, and leaves room for the others', async (t) => {
  const file = make(t, "CREATE TABLE a (x); INSERT INTO a VALUES (printf('%.5000c', 'x')); CREATE TABLE b (x); INSERT INTO b VALUES (1)");
  const reading = await readOnce(file, 2000);
  assert.equal(reading.notChecked[0]?.code, 'too-large');
  assert.deepEqual(rows(reading, 'b'), [['1']]);
});

test('mistakes in the path get a plain answer', async (t) => {
  const folder = folderFor(t);
  const text = path.join(folder, 'notes.txt');
  writeFileSync(text, 'just some text, long enough to be a file header, and then some more of it to fill a hundred bytes or so');
  await assert.rejects(readOnce(path.join(folder, 'none.db')), /no database file at/);
  await assert.rejects(readOnce(folder), /is not a file/);
  await assert.rejects(readOnce(text), /not a SQLite database/);
  assert.deepEqual(readdirSync(folder), ['notes.txt']);
});

test('a file name with signs that mean something in an address', async (t) => {
  const file = make(t, 'PRAGMA journal_mode = WAL; CREATE TABLE v (a); INSERT INTO v VALUES (1)', 'a b?mode=rwc#%41.db');
  assert.deepEqual(rows(await readOnce(file), 'v'), [['1']]);
  assert.equal(readdirSync(path.dirname(file)).length, 1);
});

test('an app that was killed: its last rows are seen and its files stay exactly as they were', async (t) => {
  const file = make(t, 'PRAGMA journal_mode = WAL; CREATE TABLE v (a)');
  const app = await program(t, file);
  await app.run('INSERT INTO v VALUES (1)');
  await app.kill();
  const before = contents(file);
  assert.equal(Object.keys(before).length, 3);
  const reader = await openSqlite({ kind: 'sqlite', file });
  for (let i = 0; i < 2; i++) {
    const reading = await reader.read();
    assert.deepEqual(rows(reading, 'v'), [['1']]);
    assert.deepEqual(reading.notes, []);
  }
  assert.deepEqual(contents(file), before);
});

test('side files that stayed because the app closed during a reading are mentioned once', async (t) => {
  const file = make(t, 'PRAGMA journal_mode = WAL; CREATE TABLE v (a)');
  const app = await program(t, file);
  await app.run('INSERT INTO v VALUES (1)');
  const reader = await openSqlite({ kind: 'sqlite', file });
  for (let i = 2; i < 5; i++) {
    await app.run(`INSERT INTO v VALUES (${i})`);
    assert.deepEqual((await reader.read()).notes, [], 'the app is still running');
  }
  // Stands in for a long reading. Like ours, it can't tidy up when it is the last one to leave.
  const slow = spawn(process.execPath, ['--no-warnings', '-e', `const db = new (require('node:sqlite').DatabaseSync)(process.argv[1], { readOnly: true });
    db.exec('BEGIN'); db.prepare('SELECT * FROM v').all(); console.log('reading'); process.stdin.on('data', () => { db.close(); process.exit(); });`, file], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => slow.kill('SIGKILL'));
  await once(slow.stdout, 'data');
  await app.run('INSERT INTO v VALUES (5)');
  await app.quit();
  slow.stdin.write('x');
  await once(slow, 'exit');
  const first = await reader.read();
  assert.equal((rows(first, 'v') as unknown[]).length, 5);
  assert.match(first.notes.join(), /app\.db-wal and app\.db-shm stayed/);
  assert.deepEqual((await reader.read()).notes, []);
});

test('a log without its index: the rows are right and the new file is mentioned', async (t) => {
  const file = make(t, 'PRAGMA journal_mode = WAL; CREATE TABLE v (a)');
  const app = await program(t, file);
  await app.run('INSERT INTO v VALUES (1)');
  const copy = path.join(folderFor(t), 'copy.db');
  for (const end of ['', '-wal']) copyFileSync(file + end, copy + end);
  const reader = await openSqlite({ kind: 'sqlite', file: copy });
  rmSync(`${copy}-shm`);
  const reading = await reader.read();
  assert.deepEqual(rows(reading, 'v'), [['1']]);
  assert.match(reading.notes.join(), /copy\.db-shm appeared/);
});

test('an app that opens and closes the file for every write: always read, never with mixed moments', async (t) => {
  const file = make(t, `PRAGMA journal_mode = WAL; CREATE TABLE a (n); INSERT INTO a VALUES (0); CREATE TABLE m (n);
    WITH RECURSIVE c (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 3000) INSERT INTO m SELECT i FROM c; CREATE TABLE z (n); INSERT INTO z VALUES (0)`);
  const app = spawn(process.execPath, ['--no-warnings', '-e', `const { DatabaseSync } = require('node:sqlite');
    setInterval(() => { const db = new DatabaseSync(process.argv[1], { timeout: 5000 }); db.exec('BEGIN; UPDATE a SET n = n + 1; UPDATE z SET n = n + 1; COMMIT'); db.close(); }, 3);`, file], { stdio: 'inherit' });
  t.after(() => app.kill('SIGKILL'));
  const reader = await openSqlite({ kind: 'sqlite', file });
  const seen = new Set<string>();
  for (let i = 0; i < 400 && seen.size < 10; i++) {
    const reading = await reader.read();
    assert.equal(reading.tables.length, 3, JSON.stringify(reading.notChecked));
    assert.deepEqual(rows(reading, 'a'), rows(reading, 'z'));
    seen.add(JSON.stringify(rows(reading, 'a')));
  }
  assert.ok(seen.size >= 10, 'the app wrote too little, so this proves nothing');
});

test('an app that stopped in the middle of a write: the tables are named, and nothing is repaired for it', async (t) => {
  const file = make(t, 'CREATE TABLE v (a)');
  const reader = await openSqlite({ kind: 'sqlite', file });
  const app = await program(t, file);
  await app.run("PRAGMA cache_size = 1; BEGIN; WITH RECURSIVE c (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 500) INSERT INTO v SELECT printf('%.500c', 'x') FROM c");
  await app.kill();
  assert.ok(statSync(`${file}-journal`).size > 0);
  const before = contents(file);
  assert.match(reasons(await reader.read())['v']!, /unfinished work/);
  await assert.rejects(readOnce(file), /unfinished work/);
  assert.deepEqual(contents(file), before);
});

test('the journal of an app that is writing its very first table is left alone, also after a crash', async (t) => {
  const file = path.join(folderFor(t), 'app.db');
  const app = await program(t, file);
  await app.run('BEGIN; CREATE TABLE v (a)');
  const before = contents(file);
  assert.deepEqual(Object.keys(before), ['app.db', 'app.db-journal']);
  assert.deepEqual((await readOnce(file)).tables, []);
  assert.deepEqual(contents(file), before);
  await app.kill();
  assert.deepEqual((await readOnce(file)).tables, []);
  assert.deepEqual(contents(file), before);
});

test('a short lock is waited for, without stopping the rest of the program', async (t) => {
  const file = make(t, 'CREATE TABLE v (a)');
  const reader = await openSqlite({ kind: 'sqlite', file });
  const app = await program(t, file);
  await app.run('BEGIN EXCLUSIVE; INSERT INTO v VALUES (1)');
  const reading = reader.read();
  await sleep(300);
  await app.run('COMMIT');
  assert.deepEqual(rows(await reading, 'v'), [['1']]);
});

test('only the warning about SQLite is hidden', () => {
  const code = `process.emitWarning('before'); const { openSqlite } = await import(${JSON.stringify(new URL('./index.ts', import.meta.url).href)});
    await openSqlite({ kind: 'sqlite', file: '/nowhere/x.db' }).catch(() => {}); process.emitWarning('SQLite of another kind');`;
  const { stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
  assert.match(stderr, /before/);
  assert.match(stderr, /SQLite of another kind/);
  assert.doesNotMatch(stderr, /SQLite is an experimental/);
});
