/** What a SQLite reader must also get right. Expected answers come from the SQLite documentation. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { added, assertNotChecked, changed, find, look, observe, PLAIN, read, rowsOf, sleep, within, type Case } from './harness.ts';
import { assertLinks } from './shared-cases.ts';
import type { SqliteDb } from './sqlite-db.ts';

type SqliteCase = Case<SqliteDb>;

/** Declared type, value before, value after, and their text where it is fixed. */
type Sample = [type: string, before: string, after: string, text?: [string, string]];
const VALUES: Sample[] = [
  ['integer', '9223372036854775806', '9223372036854775807', ['9223372036854775806', '9223372036854775807']],
  ['real', '1.5', '-2.25', ['1.5', '-2.25']],
  ['real', '0.3', '0.30000000000000004'],
  ['real', '9e999', '-9e999'],
  ['blob', "x'00ff'", "x'00fe'", ["X'00FF'", "X'00FE'"]],
  ['blob', "x''", 'NULL'],
  ['text', "'a' || char(0) || 'b'", "'a' || char(0) || 'c'"],
  ['text', "CAST(x'61ff' AS text)", "CAST(x'61fe' AS text)"],
  // SQLite keeps the type of each value. In a column that allows several, a change of type is a change.
  ...['', 'blob'].flatMap((type): Sample[] => [
    [type, "'any type'", '42', ['any type', '42']],
    [type, '42', "'42'", ['42', "'42'"]],
    [type, "'1.5'", '1.5', ["'1.5'", '1.5']],
    [type, "'-7'", '-7', ["'-7'", '-7']],
    [type, '1', '1.0'],
    [type, "'42'", "'''42'''"],
    [type, "x'00ff'", "'X''00FF'''"],
    [type, "x'3432'", "'42'", ["X'3432'", "'42'"]],
    [type, 'NULL', "'NULL'"],
  ]),
  ['text', "'42'", "'42.0'", ['42', '42.0']],
  ['text', "x'00ff'", "'X''00FF'''"],
  ['real', '9e999', "'Inf'"],
  ['real', '9e999', "'Infinity'"],
  // INT anywhere in a type makes it a number type for SQLite, whatever else it says.
  ['charint', '9e999', "'Inf'"],
  ['charint', '9e999', "'Infinity'"],
  ['datetime', "'2026-01-02 03:04:05'", "'2026-01-02 03:04:06'", ['2026-01-02 03:04:05', '2026-01-02 03:04:06']],
];

/** Moves 1 from the first table to the last, over and over. Both are always 1000 together. */
const MOVER = `const { parentPort, workerData } = require('node:worker_threads');
  const db = new (require('node:sqlite').DatabaseSync)(workerData.file, { timeout: 5000 });
  const stop = new Int32Array(workerData.stop);
  db.exec('PRAGMA synchronous = OFF');
  for (let i = 0; Atomics.load(stop, 0) === 0; i++) {
    db.exec('BEGIN IMMEDIATE; UPDATE a_first SET n = n - 1; UPDATE z_last SET n = n + 1; COMMIT');
    if (i === 0) parentPort.postMessage('moving');
  }
  db.close();`;

export const sqliteCases: SqliteCase[] = [
  {
    name: 'every kind of value: its smallest change is seen',
    async run(t) {
      await t.db.run(`CREATE TABLE kinds (id integer PRIMARY KEY, ${VALUES.map(([type], i) => `c${i} ${type}`).join(', ')}); INSERT INTO kinds VALUES (1, ${VALUES.map(([, v]) => v).join(', ')})`);
      const reader = await t.open();
      const before = await look(t.db, reader);
      await t.db.run(`UPDATE kinds SET ${VALUES.map(([, , v], i) => `c${i} = ${v}`).join(', ')}`);
      const after = await look(t.db, reader);
      for (const [i, [type, from, to, text]] of VALUES.entries()) {
        const got = [before, after].map((r) => rowsOf(t.db, r, 'kinds')[0]![i + 1]);
        assert.notEqual(got[0], got[1], `the change from ${from} to ${to} (${type}) can't be seen`);
        if (text) assert.deepEqual(got, text);
      }
    },
  },
  {
    // Apart from the case above, because one odd value in a table can make a reader take care with all of them.
    name: 'text that is not valid text: its smallest change is seen',
    async run(t) {
      await t.db.run("CREATE TABLE raw (id integer PRIMARY KEY, v text); INSERT INTO raw VALUES (1, CAST(x'61ff' AS text)); CREATE TABLE zero (id integer PRIMARY KEY, v text); INSERT INTO zero VALUES (1, 'a' || char(0) || 'b')");
      const reader = await t.open();
      const before = await look(t.db, reader);
      await t.db.run("UPDATE raw SET v = CAST(x'61fe' AS text); UPDATE zero SET v = 'a' || char(0) || 'c'");
      const after = await look(t.db, reader);
      for (const table of ['raw', 'zero']) assert.notDeepEqual(rowsOf(t.db, before, table), rowsOf(t.db, after, table), `the change in ${table} can't be seen`);
    },
  },
  {
    name: 'generated columns are read',
    async run(t) {
      await t.db.run('CREATE TABLE lines (id integer PRIMARY KEY, n integer, twice integer AS (n * 2) STORED, more integer AS (n + 1)); INSERT INTO lines (id, n) VALUES (1, 2)');
      await observe(t, 'UPDATE lines SET n = 3', [changed('lines', { id: '1', n: '2', twice: '4', more: '3' }, { id: '1', n: '3', twice: '6', more: '4' })]);
    },
  },
  {
    name: 'a table without row numbers, and a key that may be missing',
    async run(t) {
      // Unlike other databases, SQLite allows NULL in a primary key, more than once.
      await t.db.run("CREATE TABLE pairs (a text, b text, PRIMARY KEY (b, a)) WITHOUT ROWID; CREATE TABLE odd (k text PRIMARY KEY, v text); INSERT INTO odd VALUES (NULL, 'x')");
      const { after } = await observe(t, "INSERT INTO pairs VALUES ('1', '2'); INSERT INTO odd VALUES (NULL, 'y')", [added('pairs', { a: '1', b: '2' }), added('odd', { k: null, v: 'y' })]);
      assert.deepEqual(find(t.db, after, 'pairs')?.key, ['b', 'a']);
    },
  },
  {
    name: 'a number and the same digits as text differ, also as keys and in a strict table',
    async run(t) {
      await t.db.run("CREATE TABLE loose (k PRIMARY KEY, v); INSERT INTO loose VALUES (42, 'n'), ('42', 't'); CREATE TABLE exact (id integer PRIMARY KEY, v any) STRICT; INSERT INTO exact VALUES (1, 42)");
      await observe(t, "UPDATE loose SET v = 'changed' WHERE k = '42'; UPDATE exact SET v = '42'", [
        changed('loose', { k: "'42'", v: 't' }, { k: "'42'", v: 'changed' }), changed('exact', { id: '1', v: '42' }, { id: '1', v: "'42'" }),
      ]);
    },
  },
  {
    name: 'a search table is read, and a note explains its storage tables',
    async run(t) {
      await t.db.run('CREATE VIRTUAL TABLE pages USING fts5(body); CREATE TABLE plain (id integer)');
      const reader = await t.open();
      await look(t.db, reader);
      await t.db.run("INSERT INTO pages VALUES ('hello')");
      const after = await look(t.db, reader);
      assert.deepEqual(rowsOf(t.db, after, 'pages'), [['hello']]);
      assert.ok(after.notes.some((n) => n.includes('pages') && /belong/i.test(n)), 'no note says that the storage tables belong to pages');
      const listed = [...after.tables, ...after.notChecked].map((x) => x.table.name).filter((n) => n.startsWith('pages_'));
      assert.deepEqual(listed, [], 'storage tables are listed next to the search table they belong to');
    },
  },
  {
    name: 'a search table that can not be read is named, and so are its storage tables',
    async run(t) {
      // The first has lost the table that holds its text. The second never keeps its text, and shows it as missing.
      await t.db.run("CREATE VIRTUAL TABLE lost USING fts5(body, content='gone'); CREATE VIRTUAL TABLE textless USING fts5(body, content=''); INSERT INTO textless (rowid, body) VALUES (1, 'hello')");
      const reading = await look(t.db, await t.open());
      const storage = (await t.db.known()).mayAlsoList.filter((x) => /^(lost|textless)_/.test(x.name));
      assert.ok(storage.length >= 6, 'SQLite made no storage tables, so this proves nothing');
      for (const table of ['lost', 'textless', ...storage]) assertNotChecked(t.db, reading, table);
    },
  },
  {
    name: 'a link that names no column points at the primary key, and names ignore capitals',
    async run(t) {
      await t.db.run('CREATE TABLE halls (city text, id integer, PRIMARY KEY (id, city)); CREATE TABLE shows (hall integer, place text, FOREIGN KEY (hall, place) REFERENCES HALLS)');
      assertLinks(t.db, (await look(t.db, await t.open())).links, [['shows', ['hall', 'place'], 'halls', ['id', 'city']]]);
    },
  },
  {
    name: 'a reading shows one moment, while another program keeps writing',
    async run(t) {
      const rows = Array.from({ length: 5000 }, (_, i) => `(${i})`).join(',');
      await t.db.run(`CREATE TABLE a_first (n integer); INSERT INTO a_first VALUES (1000); CREATE TABLE m_middle (n integer); INSERT INTO m_middle VALUES ${rows}; CREATE TABLE z_last (n integer); INSERT INTO z_last VALUES (0)`);
      const stop = new SharedArrayBuffer(4);
      const mover = new Worker(MOVER, { eval: true, workerData: { file: t.db.database.file, stop } });
      const ended = once(mover, 'exit');
      try {
        await once(mover, 'message');
        const reader = await t.open();
        const seen = new Set<string>();
        for (let i = 0; i < 30; i++) {
          const reading = await read(reader);
          const [a, z] = ['a_first', 'z_last'].map((x) => rowsOf(t.db, reading, x)[0]![0]!);
          assert.equal(Number(a) + Number(z), 1000, 'one reading mixes two moments');
          seen.add(a!);
          await sleep(2);
        }
        assert.ok(seen.size > 1, 'the other program wrote nothing, so this proves nothing');
      } finally {
        Atomics.store(new Int32Array(stop), 0, 1);
        await within(10_000, 'stopping the writer', ended);
      }
    },
  },
  {
    name: 'nothing is written, and no file is left behind, while the app is stopped',
    async run(t) {
      await t.db.run("CREATE TABLE plain (id integer); INSERT INTO plain VALUES (1)");
      t.db.stopApp();
      const before = await t.db.fingerprint();
      const reader = await t.open();
      for (let i = 0; i < 2; i++) assert.deepEqual(rowsOf(t.db, await read(reader), 'plain'), [['1']]);
      await reader.close();
      assert.equal(await t.db.fingerprint(), before, 'the reader changed the files');
      await t.db.run('INSERT INTO plain VALUES (2)');
      assert.equal(rowsOf(t.db, await read(await t.open()), 'plain').length, 2, 'the app started again, but its row is not seen');
    },
  },
];

/** On Windows, nobody can delete, replace or rename a file while somebody has it open. */
export const sqliteLetsGo: SqliteCase = {
  name: 'the file is let go after every reading, so the app can replace it',
  async run(t) {
    await t.db.run("CREATE TABLE plain (id integer); INSERT INTO plain VALUES (1); CREATE VIRTUAL TABLE lost USING fts5(body, content='gone'); CREATE VIEW v AS SELECT * FROM plain");
    const reader = await t.open();
    // The reader stays open all the time, as it does while somebody watches.
    await read(reader);
    t.db.stopApp();
    t.db.assertLetGo();
    await read(reader);
    t.db.assertLetGo();
    const signal = await reader.openSignal().catch(() => undefined);
    await signal?.look();
    await read(reader, { muted: [{ schema: null, name: 'plain' }] });
    t.db.assertLetGo();

    // A reading that fails because the file is held must let go as well.
    const other = await t.db.session();
    await other.run('BEGIN EXCLUSIVE');
    await reader.read().catch(() => {});
    await other.close();
    t.db.assertLetGo();
    await signal?.close();
  },
};

/** Only in the older journal mode can a writer keep readers out completely. */
export const sqliteBusyCases: SqliteCase[] = [
  {
    name: 'a file held by another program: the tables known from before are named as not checked',
    async run(t) {
      await t.db.run('CREATE TABLE plain (id integer); INSERT INTO plain VALUES (1); CREATE TABLE more (id integer)');
      const reader = await t.open();
      await look(t.db, reader);
      const other = await t.db.session();
      try {
        await other.run('BEGIN EXCLUSIVE; INSERT INTO plain VALUES (2)');
        for (const options of [{}, { noTimeLimit: [{ schema: null, name: 'plain' }] }]) {
          const reading = await read(reader, options);
          assert.deepEqual(reading.tables, []);
          for (const table of ['plain', 'more']) assertNotChecked(t.db, reading, table);
        }
        await other.run('COMMIT');
      } finally { await other.close(); }
      assert.equal(rowsOf(t.db, await look(t.db, reader), 'plain').length, 2);
    },
  },
  {
    name: 'a file held by another program from the start fails with one plain sentence',
    async run(t) {
      await t.db.run('CREATE TABLE plain (id integer)');
      const other = await t.db.session();
      try {
        await other.run('BEGIN EXCLUSIVE');
        const outcome = await within(15_000, 'a reading of a busy file', t.open().then((r) => r.read()).then(() => undefined, (error: Error) => error));
        assert.ok(outcome, 'a reading that could not see any table must fail');
        assert.match(outcome.message, PLAIN, 'the error is not one plain sentence');
        assert.doesNotMatch(outcome.message, /SQLITE|database is locked/i, "the error repeats SQLite's own words");
      } finally { await other.close(); }
    },
  },
];
