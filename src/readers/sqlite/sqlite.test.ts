// What the shared contract tests don't cover: side files, other processes, odd values and special tables.
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, fstatSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { test } from '../../../test/time-limit.ts';
import type { Reading } from '../../core/result.ts';
import { couldChangeUnseen } from './file.ts';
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

/** SQLite blocks the program it runs in, so only another program can notice that it hangs. */
async function readApart(file: string): Promise<{ reading?: Reading; error?: string }> {
  const code = `const { openSqlite } = await import(${JSON.stringify(new URL('./index.ts', import.meta.url).href)});
    try { console.log(JSON.stringify({ reading: await (await openSqlite({ kind: 'sqlite', file: process.argv[1] })).read() })); } catch (e) { console.log(JSON.stringify({ error: e.message })); }`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', code, file], { timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 1e8 });
  return JSON.parse(stdout);
}

/** Lets a test make tables that SQLite reserves for itself, as many programs can. */
function makeUnguarded(t: TestContext, sql: string): string {
  const file = path.join(folderFor(t), 'app.db');
  const db = new DatabaseSync(file);
  if ('enableDefensive' in db) (db.enableDefensive as (on: boolean) => void)(false);
  db.exec(sql);
  db.close();
  return file;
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

test('a computed column that needs a function of the app is left out, and one that fails names its table', async (t) => {
  const file = path.join(folderFor(t), 'app.db');
  const db = new DatabaseSync(file);
  db.function('secret', { deterministic: true }, (x) => x);
  db.exec("CREATE TABLE a (x, y AS (secret(x))); INSERT INTO a (x) VALUES (1); CREATE TABLE b (x); INSERT INTO b VALUES ('private'); ALTER TABLE b ADD COLUMN y AS (json_extract('{}', x)); CREATE TABLE c (x); INSERT INTO c VALUES (1)");
  db.close();
  const reading = await readOnce(file);
  assert.deepEqual(reading.tables.find((x) => x.table.name === 'a')?.columns, ['x']);
  assert.ok(reading.notes.some((n) => /^a has computed columns that are not shown.*: y\./.test(n)));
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

/** Everything we can know about files that stayed. Why they did can't be told. */
const STAYED = /^app\.db-wal and app\.db-shm were still beside the database at the end of this reading, although no program seemed to be using it\. SQLite made them for this database and they can hold its latest changes, so don't delete them\.$/;

test('side files that stayed because the app crashed are mentioned without a guess at the cause', async (t) => {
  const file = make(t, 'PRAGMA journal_mode = WAL; CREATE TABLE v (a)');
  const reader = await openSqlite({ kind: 'sqlite', file });
  const app = await program(t, file);
  await app.run('INSERT INTO v VALUES (1)');
  await app.kill();
  assert.match((await reader.read()).notes.join(), STAYED);
});

/** Finds an open handle here. On Windows, renaming the file fails while one is open. */
function assertNotOpen(file: string): void {
  if (process.platform !== 'win32') {
    const { ino, dev } = statSync(file);
    for (let handle = 3; handle < 200; handle++) {
      const open = (() => { try { return fstatSync(handle); } catch { return undefined; } })();
      assert.ok(!(open?.ino === ino && open.dev === dev), `${path.basename(file)} is still open`);
    }
  }
  renameSync(file, `${file}.moved`);
  renameSync(`${file}.moved`, file);
}

for (const mode of ['DELETE', 'WAL']) {
  test(`no file stays open after a reading, a failed one, or closing, journal ${mode}`, async (t) => {
    const file = make(t, `PRAGMA journal_mode = ${mode}; CREATE TABLE v (a); INSERT INTO v VALUES ('bad path'); ALTER TABLE v ADD COLUMN b AS (json_extract('{}', a)); CREATE TABLE w (a); INSERT INTO w VALUES (1)`);
    const reader = await openSqlite({ kind: 'sqlite', file });
    assertNotOpen(file);
    assert.equal((await reader.read()).notChecked.length, 1);
    assertNotOpen(file);
    await (await reader.openSignal!()).look();
    assertNotOpen(file);
    const unfinished = reader.read().catch(() => {});
    await reader.close();
    assertNotOpen(file);
    assert.equal(await Promise.race([unfinished.then(() => 'done'), sleep(0, 'still running')]), 'done');
    const text = path.join(path.dirname(file), 'text.db');
    writeFileSync(text, 'not a database, '.repeat(20));
    await assert.rejects(readOnce(text));
    assertNotOpen(text);
    writeFileSync(file, readFileSync(file));
    rmSync(file);
  });
}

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
  assert.match(first.notes.join(), STAYED);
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
  app.kill('SIGKILL');
  await once(app, 'exit');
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

test("a table of the app is read, even if its name looks like a search table's storage", async (t) => {
  const file = makeUnguarded(t, `CREATE VIRTUAL TABLE page USING fts3(body); CREATE TABLE page_stat (id integer PRIMARY KEY, hits); INSERT INTO page_stat VALUES (1, 7);
    CREATE VIRTUAL TABLE bare USING fts5(body, columnsize=0); CREATE TABLE bare_docsize (id integer PRIMARY KEY, hits); INSERT INTO bare_docsize VALUES (1, 8);
    CREATE TABLE notes_content (id integer PRIMARY KEY, body); INSERT INTO notes_content VALUES (1, 'mine'); CREATE VIRTUAL TABLE notes USING fts5(body, content='notes_content', content_rowid='id');
    CREATE VIRTUAL TABLE swapped USING fts5(body); DROP TABLE swapped_config; CREATE TABLE swapped_config (id integer PRIMARY KEY, hits); INSERT INTO swapped_config VALUES (1, 9);
    CREATE VIRTUAL TABLE first USING fts5(body); ALTER TABLE first RENAME TO "se'cond"`);
  const reading = await readOnce(file);
  assert.deepEqual(rows(reading, 'page_stat'), [['1', '7']]);
  assert.deepEqual(rows(reading, 'bare_docsize'), [['1', '8']]);
  assert.deepEqual(rows(reading, 'notes_content'), [['1', 'mine']]);
  assert.deepEqual(rows(reading, 'swapped_config'), [['1', '9']]);
  assert.match(reasons(reading)['notes']!, /no text of its own/);
  assert.ok(reading.notes.some((n) => /se'cond_data.* belong to se'cond/.test(n)), 'storage is still found after a renaming');
});

test('a search table without text is recognised, however its definition is written', async (t) => {
  const file = make(t, "CREATE VIRTUAL TABLE a USING /* fts4( */ fts5(body, /* x */ content=''); CREATE VIRTUAL TABLE b USING fts5(content, tokenize = 'unicode61'); INSERT INTO b VALUES ('kept')");
  const reading = await readOnce(file);
  assert.match(reasons(reading)['a']!, /no text of its own/);
  assert.deepEqual(rows(reading, 'b'), [['kept']]);
});

test('computed columns and views that would take for ever do not stop a reading', async (t) => {
  const many = (n: number, column: (i: number) => string) => Array.from({ length: n }, (_, i) => column(i)).join(', ');
  // SQLite itself could not finish making this one, but a file can hold it.
  const doubled = `CREATE TABLE doubled (a, ${many(20, (i) => `d${i} AS (${i === 0 ? 'a + a' : `d${i - 1} + d${i - 1}`})`)})`;
  const file = makeUnguarded(t, `CREATE TABLE doubled (a); PRAGMA writable_schema = 1; UPDATE sqlite_schema SET sql = '${doubled}' WHERE name = 'doubled'; PRAGMA writable_schema = 0; CREATE TABLE large (a, ${many(40, (i) => `c${i} AS (zeroblob(900000000))`)}); INSERT INTO large (a) VALUES (1);
    CREATE TABLE fine (a, b AS (lower(a))); INSERT INTO fine (a) VALUES ('X');
    CREATE VIEW v0 AS SELECT a FROM fine; ${Array.from({ length: 60 }, (_, i) => `CREATE VIEW v${i + 1} AS SELECT x.a FROM v${i} x, v${i} y`).join(';')}`);
  const { reading } = await readApart(file);
  assert.deepEqual(rows(reading!, 'large'), [['1']]);
  assert.deepEqual(rows(reading!, 'doubled'), []);
  assert.deepEqual(rows(reading!, 'fine'), [['X', 'x']]);
  assert.equal(reading!.views.length, 61);
});

test('computed columns that join a text many times are left out, a full name is not', async (t) => {
  const joined = Array.from({ length: 20 }, () => 'a').join(' || ');
  const file = make(t, `CREATE TABLE long (a, b AS (${joined})); INSERT INTO long (a) VALUES ('x');
    CREATE TABLE people (first, last, name AS (first || ' ' || last)); INSERT INTO people (first, last) VALUES ('Ada', 'Example')`);
  const reading = await readOnce(file);
  assert.deepEqual(rows(reading, 'long'), [["x"]]);
  assert.deepEqual(rows(reading, 'people'), [['Ada', 'Example', 'Ada Example']]);
  assert.match(reading.notes.join(), /long has computed columns that are not shown.*: b\./);
});

test('pipes in place of side files are refused, also after the start', { skip: process.platform === 'win32' && 'Windows has no such files' }, async (t) => {
  for (const ends of [['-journal'], ['-wal', '-shm']]) {
    const file = make(t, 'CREATE TABLE v (a)');
    const reader = await openSqlite({ kind: 'sqlite', file });
    for (const end of ends) assert.equal(spawnSync('mkfifo', [file + end]).status, 0);
    // In the other program first: if this hangs, the one below would hang the test itself.
    assert.match((await readApart(file)).error!, /not an ordinary file/);
    await assert.rejects(reader.read(), /not an ordinary file/);
  }
});

test('one very long text names its table, and the others are read', async (t) => {
  const file = make(t, "CREATE TABLE long (a); INSERT INTO long VALUES (printf('%.*c', 101000000, 'x')); CREATE TABLE v (a); INSERT INTO v VALUES (1)");
  const reading = await readOnce(file);
  assert.deepEqual(reading.notChecked.map((n) => [n.table.name, n.code]), [['long', 'too-large']]);
  assert.deepEqual(rows(reading, 'v'), [['1']]);
});

for (const mode of ['DELETE', 'TRUNCATE', 'PERSIST', 'MEMORY', 'WAL']) {
  test(`the signal changes with every commit and rests without one, journal ${mode}`, async (t) => {
    const file = make(t, `PRAGMA journal_mode = ${mode}; CREATE TABLE v (a); INSERT INTO v VALUES (0)`);
    const app = await program(t, file);
    await app.run(`PRAGMA journal_mode = ${mode}`);
    const signal = await (await openSqlite({ kind: 'sqlite', file })).openSignal!();
    let last = await signal.look();
    for (let i = 0; i < 20; i++) {
      await app.run('UPDATE v SET a = a + 1');
      const now = await signal.look();
      assert.notEqual(now, last, `commit ${i} was missed`);
      last = now;
    }
    assert.equal(await signal.look(), last, 'nothing happened, but the signal changed');
    // Reading must not look like a commit, or readings would never end.
    await readOnce(file);
    assert.equal(await signal.look(), last, 'our own reading changed the signal');
    await app.quit();
  });
}

test('a file time that could also belong to a later commit is never taken as final', async (t) => {
  const file = make(t, 'CREATE TABLE v (a)');
  const signal = await (await openSqlite({ kind: 'sqlite', file })).openSignal!();
  await sleep(100);
  assert.equal(await signal.look(), await signal.look());
  // As if the clock stood still since the last write.
  t.mock.method(Date, 'now', () => Math.floor(statSync(file).mtimeMs));
  assert.notEqual(await signal.look(), await signal.look());
});

test('how long a second write could stay unseen depends on how exact the file times are', () => {
  const at = (ms: number) => ({ mtimeNs: BigInt(ms) * 1_000_000n, ctimeNs: 0n });
  assert.equal(couldChangeUnseen(at(5_010), undefined, 5_050), true);
  assert.equal(couldChangeUnseen(at(5_010), undefined, 5_070), false);
  assert.equal(couldChangeUnseen(at(5_000), undefined, 7_050), true, 'whole seconds: the next step can be two seconds away');
  assert.equal(couldChangeUnseen(at(5_000), undefined, 7_200), false);
  assert.equal(couldChangeUnseen(at(9_000), undefined, 5_000), false, 'a drive whose clock runs ahead must not signal for ever');
});

test('an app without a write-ahead log waits only for the copy, not for the whole reading', async (t) => {
  const file = make(t, "CREATE TABLE v (a, b, c); WITH RECURSIVE c (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 200000) INSERT INTO v SELECT i, 'name ' || i, 'mail ' || i FROM c");
  const app = spawn(process.execPath, ['--no-warnings', '-e', `const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]); let since = 0, longest = 0; console.log('ready');
    process.stdin.on('data', () => { console.log(longest); longest = 0; });
    const attempt = () => { try { db.exec('BEGIN EXCLUSIVE; ROLLBACK'); if (since) longest = Math.max(longest, performance.now() - since); since = 0; } catch { since ||= performance.now(); } setTimeout(attempt, 1); }; attempt();`, file], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => app.kill('SIGKILL'));
  await once(app.stdout, 'data');
  const reader = await openSqlite({ kind: 'sqlite', file });
  await reader.read();
  const shares: number[] = [];
  for (let i = 0; i < 5; i++) {
    app.stdin.write('x');
    await once(app.stdout, 'data');
    const start = performance.now();
    await reader.read();
    const took = performance.now() - start;
    await sleep(50);
    app.stdin.write('x');
    shares.push(Number(String((await once(app.stdout, 'data'))[0])) / took);
  }
  assert.ok(Math.min(...shares) < 0.5, `the app waited for ${shares.map((s) => Math.round(s * 100)).join(', ')} % of each reading`);
});
