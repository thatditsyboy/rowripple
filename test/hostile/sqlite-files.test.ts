// SQLite files from somebody else: they must not hang or end the program, hide rows, or change anything.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type { Result } from '../../src/core/result.ts';
import { folderFor } from '../leftovers.ts';
import { test } from '../time-limit.ts';
import { randomFrom } from '../generated/random.ts';
import { rowripple } from './product.ts';

const WINDOWS = process.platform === 'win32';
function make(t: TestContext, sql: string, name = 'app.db'): string {
  const file = path.join(folderFor(t), name);
  const db = new DatabaseSync(file);
  db.exec(sql);
  db.close();
  return file;
}
/** Name, kind and content of everything in the folder of a file. A pipe is never opened. */
const contents = (file: string): string => JSON.stringify(readdirSync(path.dirname(file)).sort().map((name) => {
  const full = path.join(path.dirname(file), name);
  return [name, lstatSync(full).isFile() ? createHash('sha256').update(readFileSync(full)).digest('hex') : 'not a file'];
}));

/** Reads the file as a user would, around a command that does nothing. */
async function readUnharmed(file: string): Promise<{ code: number | null; err: string; result: Result | undefined }> {
  const before = contents(file);
  const { code, out, err } = await rowripple(['run', '--db', file, '--json', '-', '--', process.execPath, '-e', '0'], { limit: 15_000 });
  assert.notEqual(code, null, `still running after 15 seconds\n${err}`);
  assert.equal(contents(file), before, 'the file or its folder changed');
  assert.doesNotMatch(err, /^\s+at .*:\d+:\d+/m, 'a stack trace is shown');
  assert.doesNotMatch(err, /[\0-\x09\x0b-\x1f\x7f-\x9f\u2028-\u202e]/, 'a character could steer the terminal');
  return { code, err, result: code === 0 ? JSON.parse(out) as Result : undefined };
}

test('columns and views that would take for ever to work out', async (t) => {
  const columns = Array.from({ length: 40 }, (_, i) => `c${i} blob AS (zeroblob(900000000))`).join(', ');
  const views = Array.from({ length: 45 }, (_, i) => `CREATE VIEW v${i + 1} AS SELECT * FROM v${i} UNION ALL SELECT * FROM v${i}`).join('; ');
  const file = make(t, `CREATE TABLE wide (id integer PRIMARY KEY, ${columns}); INSERT INTO wide VALUES (1); CREATE TABLE plain (id integer); CREATE VIEW v0 AS SELECT 1 AS n; ${views};
    CREATE VIEW endless AS WITH RECURSIVE c (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c) SELECT count(*) AS n FROM c;
    CREATE TABLE slow (id integer PRIMARY KEY, n AS (length(replace(hex(zeroblob(100000000)), '0', 'ab')))); INSERT INTO slow VALUES (1)`);
  const { result } = await readUnharmed(file);
  assert.ok(result!.checked.some((c) => c.table.name === 'plain'), 'the harmless table was not read');
  assert.ok(result!.views.some((v) => v.name === 'endless'));
});

test('pipes in place of side files', { skip: WINDOWS && 'Windows has no pipes among files' }, async (t) => {
  for (const sides of [['-journal'], ['-wal'], ['-wal', '-shm']]) {
    const file = make(t, 'PRAGMA journal_mode = WAL; CREATE TABLE plain (id integer)');
    for (const side of sides) execFileSync('mkfifo', [`${file}${side}`]);
    const { code, err } = await readUnharmed(file);
    assert.notEqual(code, 0, sides.join());
    assert.match(err, /is not an ordinary file/);
  }
});

test('links in place of side files', async (t) => {
  for (const side of ['-journal', '-wal', '-shm']) {
    const file = make(t, 'PRAGMA journal_mode = WAL; CREATE TABLE plain (id integer)');
    const other = path.join(folderFor(t), 'diary.txt');
    writeFileSync(other, 'Dear diary');
    symlinkSync(other, `${file}${side}`);
    assert.match((await readUnharmed(file)).err, /is not an ordinary file/);
    assert.equal(readFileSync(other, 'utf8'), 'Dear diary');
  }
});

async function readNamed(t: TestContext, names: readonly string[]): Promise<void> {
  for (const name of names) {
    const { result, err } = await readUnharmed(make(t, 'CREATE TABLE plain (id integer)', name));
    assert.deepEqual(result?.checked.map((c) => c.table.name), ['plain'], `${JSON.stringify(name)}: ${err}`);
  }
}

test('file names with signs that Windows does not allow', { skip: WINDOWS && 'Windows allows no such file names' }, (t) => readNamed(t, ['a?mode=rwc&immutable=1.db', 'new\nline.db', '"<x>|*.db']));

test('file names that look like settings, and files that are no database', async (t) => {
  await readNamed(t, ['a&mode=rwc&immutable=1.db', 'a#b.db', '100%41.db', ' .db', "it's.db", '\u202egpj.db']);
  const folder = folderFor(t);
  for (const [name, bytes] of [['text.db', 'just text\n'.repeat(500)], ['short.db', 'SQLite format 3\0'], ['zeros.db', '\0'.repeat(8192)], ['header.db', `SQLite format 3\0${'\xff'.repeat(4096)}`]] as const) {
    writeFileSync(path.join(folder, name), bytes, 'latin1');
    const { err } = await readUnharmed(path.join(folder, name));
    assert.ok(err.trim().length > 20, 'nothing is said');
  }
  mkdirSync(path.join(folder, 'folder.db'));
  assert.match((await rowripple(['run', '--db', path.join(folder, 'folder.db'), '--', 'true'])).err, /is not a file|not a database/i);
});

test('damaged files give a result, a named gap or a sentence, never a crash or a hang', async (t) => {
  const random = randomFrom(4);
  const source = make(t, `CREATE TABLE a (id integer PRIMARY KEY, v text); CREATE TABLE b (k text PRIMARY KEY, v blob) WITHOUT ROWID; CREATE INDEX i ON a (v); CREATE VIRTUAL TABLE f USING fts5(body); INSERT INTO f VALUES ('hello');
    WITH RECURSIVE c (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 300) INSERT INTO a SELECT n, 'planted ' || n FROM c; INSERT INTO b SELECT v, zeroblob(id) FROM a`);
  const bytes = readFileSync(source);
  const folder = folderFor(t);
  for (let i = 0; i < 250; i++) {
    let copy = Buffer.from(bytes);
    for (let n = 1 + random.below(6); n > 0; n--) copy[random.chance(40) ? random.below(4096) : random.below(copy.length)] = random.below(256);
    if (random.chance(15)) copy = copy.subarray(0, random.below(copy.length));
    writeFileSync(path.join(folder, `${i}.db`), copy);
  }
  // In a program of its own, because SQLite blocks the one it runs in.
  const code = `const { openSqlite } = await import(process.argv[1]); const { readdirSync } = await import('node:fs');
    for (const name of readdirSync(process.argv[2])) { let said; try { const r = await (await openSqlite({ kind: 'sqlite', file: process.argv[2] + '/' + name })).read(); said = r.notChecked.map((n) => n.reason).join(' | '); } catch (e) { said = 'ERROR ' + e.message; } console.log(JSON.stringify([name, said])); }`;
  const reader = pathToFileURL(path.resolve(import.meta.dirname, '../../src/readers/sqlite/index.ts')).href;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', code, reader, folder], { timeout: 45_000, killSignal: 'SIGKILL', maxBuffer: 1e8 });
  const said = stdout.trim().split('\n').map((l) => JSON.parse(l) as [string, string]);
  assert.equal(said.length, 250);
  for (const [name, text] of said) {
    assert.doesNotMatch(text, /planted/, `${name}: a value is in a message`);
    if (text.startsWith('ERROR')) assert.match(text, /^ERROR [A-Z][^\n]+\.$/, `${name}: not a sentence`);
  }
  assert.ok(said.some(([, text]) => text !== ''), 'no damage was noticed, so this proves nothing');
  assert.deepEqual(readdirSync(folder).length, 250, 'a file was left behind');
});

test("an app's own table is not taken for the storage of a search table", async (t) => {
  // SQLite goes by the name alone. An app without its "defensive" mode can write to such a table.
  const file = make(t, `CREATE TABLE page_stat (id integer PRIMARY KEY, hits integer); CREATE VIRTUAL TABLE page USING fts3(body);
    CREATE TABLE doc_docsize (id integer PRIMARY KEY, hits integer); CREATE VIRTUAL TABLE doc USING fts5(body, columnsize=0);
    CREATE TABLE notes_content (id integer PRIMARY KEY, body text); CREATE VIRTUAL TABLE notes USING fts5(body, content='notes_content', content_rowid='id');
    CREATE VIRTUAL TABLE silent USING fts5(body, /* x */ content='')`);
  const app = `const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]); db.enableDefensive?.(false);
    for (const [table, value] of [['page_stat', 1], ['doc_docsize', 1], ['notes_content', "'x'"]]) db.exec('INSERT INTO ' + table + ' VALUES (1, ' + value + ')');`;
  const { code, out, err } = await rowripple(['run', '--db', file, '--json', '-', '--', process.execPath, '--no-warnings', '-e', app, file]);
  assert.equal(code, 0, err);
  const result = JSON.parse(out) as Result;
  for (const table of ['page_stat', 'doc_docsize', 'notes_content']) {
    assert.ok(result.changes.some((c) => c.table.name === table) || result.notChecked.some((n) => n.table.name === table), `the new row of ${table} is missing without a word`);
  }
  assert.ok(result.changes.some((c) => c.table.name === 'notes_content'), "the table that holds the app's text must be read");
  assert.ok(result.notChecked.some((n) => n.table.name === 'silent'), 'a search table without text of its own can not be checked');
});

test('a schema that was tampered with', async (t) => {
  const file = make(t, 'CREATE TABLE plain (id integer); CREATE TABLE victim (id integer); INSERT INTO victim VALUES (1)');
  const rewrite = (sql: string, name: string): string => {
    const copy = path.join(folderFor(t), name);
    copyFileSync(file, copy);
    const db = new DatabaseSync(copy);
    (db as unknown as { enableDefensive?(on: boolean): void }).enableDefensive?.(false);
    db.exec(`PRAGMA writable_schema = ON; ${sql}`);
    db.close();
    return copy;
  };
  for (const [i, sql] of ["UPDATE sqlite_schema SET sql = 'garbage' WHERE name = 'victim'", 'UPDATE sqlite_schema SET rootpage = 99999 WHERE name = \'victim\'', 'UPDATE sqlite_schema SET rootpage = 1 WHERE name = \'victim\'',
    "UPDATE sqlite_schema SET sql = 'CREATE TABLE victim (id integer, x AS (load_extension(''evil'')))' WHERE name = 'victim'", "UPDATE sqlite_schema SET name = 'plain', tbl_name = 'plain' WHERE name = 'victim'"].entries()) {
    const { code, err, result } = await readUnharmed(rewrite(sql, `${i}.db`));
    if (code === 0) assert.ok([...result!.checked, ...result!.notChecked].length >= 1);
    else assert.match(err, /[A-Z][^\n]+\./);
  }
});
