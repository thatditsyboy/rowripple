/** What a SQLite reader must also get right. Expected answers come from the SQLite documentation. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import type { Reading } from '../../src/core/result.ts';
import { added, assertNotChecked, changed, find, look, observe, read, rowsOf, sleep, within, type Case } from './harness.ts';
import { assertLinks } from './shared-cases.ts';
import type { SqliteDb } from './sqlite-db.ts';

type SqliteCase = Case<SqliteDb>;

/** Declared type, value before, value after, and their text where SQLite leaves no doubt about it. */
const VALUES: [type: string, before: string, after: string, text?: [string, string]][] = [
  ['integer', '9223372036854775806', '9223372036854775807', ['9223372036854775806', '9223372036854775807']],
  ['real', '1.5', '-2.25', ['1.5', '-2.25']],
  ['real', '0.3', '0.30000000000000004'],
  ['real', '9e999', '-9e999'],
  ['blob', "x'00ff'", "x'00fe'"],
  ['blob', "x''", 'NULL'],
  ['text', "'a' || char(0) || 'b'", "'a' || char(0) || 'c'"],
  ['text', "CAST(x'61ff' AS text)", "CAST(x'61fe' AS text)"],
  ['', "'any type'", '42', ['any type', '42']],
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
    name: 'a search table is read or named',
    async run(t) {
      await t.db.run('CREATE VIRTUAL TABLE pages USING fts5(body); CREATE TABLE plain (id integer)');
      const reader = await t.open();
      await look(t.db, reader);
      await t.db.run("INSERT INTO pages VALUES ('hello')");
      const after = await look(t.db, reader);
      if (find(t.db, after, 'pages')) assert.deepEqual(rowsOf(t.db, after, 'pages'), [['hello']]);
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

/** Only in the older journal mode can a writer keep readers out completely. */
export const sqliteBusyCase: SqliteCase = {
  name: 'a file held by another program is never shown as empty',
  async run(t) {
    await t.db.run('CREATE TABLE plain (id integer); INSERT INTO plain VALUES (1)');
    const reader = await t.open();
    await look(t.db, reader);
    const other = await t.db.session();
    try {
      await other.run('BEGIN EXCLUSIVE; INSERT INTO plain VALUES (2)');
      const reading = await within(15_000, 'a reading of a busy file', reader.read()).catch((error: Error): Reading | undefined => {
        if (error instanceof assert.AssertionError) throw error;
        return undefined;
      });
      if (reading) assertNotChecked(t.db, reading, 'plain');
      await other.run('COMMIT');
    } finally { await other.close(); }
    assert.equal(rowsOf(t.db, await look(t.db, reader), 'plain').length, 2);
  },
};
