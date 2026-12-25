/** What every reader must get right, in SQL that every supported database accepts. */
import assert from 'node:assert/strict';
import { tableId, type Link } from '../../src/core/result.ts';
import { added, assertChanges, assertNotChecked, changed, find, look, observe, read, ref, removed, rowsOf, type Case, type Db } from './harness.ts';

const NOTES = 'CREATE TABLE notes (id integer PRIMARY KEY, body text)';
const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;

const linkText = (l: Link): string => JSON.stringify([tableId(l.from), l.fromColumns, tableId(l.to), l.toColumns]);
export function assertLinks(db: Db, got: readonly Link[], want: [from: string, columns: string[], to: string, columns: string[]][]): void {
  const expected = want.map(([from, fromColumns, to, toColumns]) => linkText({ from: ref(db, from), fromColumns, to: ref(db, to), toColumns }));
  assert.deepEqual(got.map(linkText).sort(), expected.sort(), 'the declared links are wrong');
}

export const sharedCases: Case[] = [
  {
    name: 'rows added, changed and removed in one action',
    async run(t) {
      await t.db.run(`${NOTES}; INSERT INTO notes VALUES (1, 'stays'), (2, 'old'), (3, 'goes'); CREATE TABLE empty_one (id integer PRIMARY KEY)`);
      await observe(t, "INSERT INTO notes VALUES (4, 'comes'), (5, 'comes too'); UPDATE notes SET body = 'new' WHERE id = 2; DELETE FROM notes WHERE id = 3", [
        added('notes', { id: '4', body: 'comes' }), added('notes', { id: '5', body: 'comes too' }),
        changed('notes', { id: '2', body: 'old' }, { id: '2', body: 'new' }), removed('notes', { id: '3', body: 'goes' }),
      ]);
    },
  },
  {
    name: 'many rows changed by one action',
    async run(t) {
      const ids = Array.from({ length: 3000 }, (_, i) => i + 1);
      await t.db.run(`${NOTES}; INSERT INTO notes VALUES ${ids.map((i) => `(${i}, 'old ${i}')`).join(',')}`);
      await observe(t, "UPDATE notes SET body = 'new' WHERE id <= 2500", ids.slice(0, 2500).map((i) => changed('notes', { id: `${i}`, body: `old ${i}` }, { id: `${i}`, body: 'new' })));
    },
  },
  {
    name: 'nothing happened, or rows were rewritten with the same values',
    async run(t) {
      await t.db.run(`${NOTES}; INSERT INTO notes VALUES (1, 'a'), (2, NULL)`);
      await observe(t, async () => {}, []);
      await observe(t, "UPDATE notes SET body = body; DELETE FROM notes WHERE id = 1; INSERT INTO notes VALUES (1, 'a')", []);
    },
  },
  {
    name: 'a changed primary key is one row removed and one added',
    async run(t) {
      await t.db.run(`${NOTES}; INSERT INTO notes VALUES (1, 'a'), (2, 'b')`);
      await observe(t, 'UPDATE notes SET id = 9 WHERE id = 2', [removed('notes', { id: '2', body: 'b' }), added('notes', { id: '9', body: 'b' })]);
    },
  },
  {
    name: 'a composite key, in key order',
    async run(t) {
      await t.db.run("CREATE TABLE seats (hall text NOT NULL, note text, seat integer NOT NULL, PRIMARY KEY (seat, hall)); INSERT INTO seats VALUES ('A', 'x', 1), ('B', 'x', 1), ('A', 'x', 2)");
      const { after } = await observe(t, "UPDATE seats SET note = 'y' WHERE hall = 'B'; UPDATE seats SET hall = 'C' WHERE seat = 2", [
        changed('seats', { hall: 'B', note: 'x', seat: '1' }, { hall: 'B', note: 'y', seat: '1' }),
        removed('seats', { hall: 'A', note: 'x', seat: '2' }), added('seats', { hall: 'C', note: 'x', seat: '2' }),
      ]);
      assert.deepEqual(find(t.db, after, 'seats')?.key, ['seat', 'hall']);
    },
  },
  {
    name: 'parts of a composite key are not run together',
    async run(t) {
      await t.db.run("CREATE TABLE codes (a text NOT NULL, b text NOT NULL, v text, PRIMARY KEY (a, b)); INSERT INTO codes VALUES ('1', '23', 'x'), ('12', '3', 'x'), ('', '123', 'x')");
      await observe(t, "UPDATE codes SET v = 'y' WHERE a = '12'", [changed('codes', { a: '12', b: '3', v: 'x' }, { a: '12', b: '3', v: 'y' })]);
    },
  },
  {
    name: 'a table replaced by one without a common column: all old rows removed, all new ones added',
    async run(t) {
      await t.db.run("CREATE TABLE goods (id integer PRIMARY KEY, label text); INSERT INTO goods VALUES (1, 'x'), (2, 'y'); CREATE TABLE next (code text, size integer); INSERT INTO next VALUES ('a', 7), ('b', 8)");
      const { before, after } = await observe(t, 'ALTER TABLE goods RENAME TO old_goods; ALTER TABLE next RENAME TO goods', [
        removed('goods', { id: '1', label: 'x' }), removed('goods', { id: '2', label: 'y' }), added('goods', { code: 'a', size: '7' }), added('goods', { code: 'b', size: '8' }),
        removed('next', { code: 'a', size: '7' }), removed('next', { code: 'b', size: '8' }), added('old_goods', { id: '1', label: 'x' }), added('old_goods', { id: '2', label: 'y' }),
      ]);
      for (const [name, compare] of t.comparers) assert.ok(compare(before, after).notes.some((n) => /^\W*(public\.)?goods\b/.test(n) && /in common/.test(n)), `no note says that goods is another table now, with ${name}`);
    },
  },
  {
    name: 'no primary key: whole rows, and duplicates are counted',
    async run(t) {
      await t.db.run("CREATE TABLE log (line text, code integer UNIQUE); INSERT INTO log VALUES ('same', NULL), ('same', NULL), ('same', NULL), ('b', 1)");
      const { after } = await observe(t, "DELETE FROM log WHERE line = 'same'; INSERT INTO log VALUES ('same', NULL), ('same', NULL); UPDATE log SET line = 'c' WHERE code = 1", [
        removed('log', { line: 'same', code: null }), removed('log', { line: 'b', code: '1' }), added('log', { line: 'c', code: '1' }),
      ]);
      assert.deepEqual(find(t.db, after, 'log')?.key, [], 'a unique column is not a primary key');
      await observe(t, "INSERT INTO log VALUES ('same', NULL), ('same', NULL)", [added('log', { line: 'same', code: null }), added('log', { line: 'same', code: null })]);
    },
  },
  {
    name: 'missing, empty, blank and the word NULL are four different values',
    async run(t) {
      await t.db.run(`${NOTES}; INSERT INTO notes VALUES (1, NULL), (2, ''), (3, ' '), (4, 'NULL')`);
      await observe(t, "UPDATE notes SET body = CASE id WHEN 1 THEN '' WHEN 2 THEN ' ' WHEN 3 THEN 'NULL' END", [
        changed('notes', { id: '1', body: null }, { id: '1', body: '' }), changed('notes', { id: '2', body: '' }, { id: '2', body: ' ' }),
        changed('notes', { id: '3', body: ' ' }, { id: '3', body: 'NULL' }), changed('notes', { id: '4', body: 'NULL' }, { id: '4', body: null }),
      ]);
    },
  },
  {
    name: 'text keeps its spaces, capitals, line ends, emoji, accents and right-to-left letters',
    async run(t) {
      // The two spellings of é look the same but are stored differently, so that is a change too.
      const pairs: [string, string][] = [['a', 'a '], ['Anna', 'anna'], ['x\ny', 'x\r\ny'], ['👍', '👍🏽'], ['caf\u00e9', 'cafe\u0301'], ['שלום', 'שלום\u200f'], ['tab\t', 'tab'], ['back\\slash', 'back\\\\slash'], ["it's", 'it"s'], ['<b>', '&lt;b&gt;']];
      const literal = (s: string): string => `'${s.replaceAll("'", "''")}'`;
      await t.db.run(`${NOTES}; INSERT INTO notes VALUES ${pairs.map(([a], i) => `(${i}, ${literal(a)})`).join(',')}`);
      await observe(t, pairs.map(([, b], i) => `UPDATE notes SET body = ${literal(b)} WHERE id = ${i}`).join(';'),
        pairs.map(([a, b], i) => changed('notes', { id: `${i}`, body: a }, { id: `${i}`, body: b })));
    },
  },
  {
    name: 'whole numbers too large for JavaScript stay exact, as values and as keys',
    async run(t) {
      await t.db.run('CREATE TABLE big (id bigint PRIMARY KEY, n bigint); INSERT INTO big VALUES (9007199254740992, 9007199254740992), (9007199254740993, 9223372036854775806), (-9223372036854775808, 0)');
      await observe(t, 'UPDATE big SET n = n + 1 WHERE id > 0', [
        changed('big', { id: '9007199254740992', n: '9007199254740992' }, { id: '9007199254740992', n: '9007199254740993' }),
        changed('big', { id: '9007199254740993', n: '9223372036854775806' }, { id: '9007199254740993', n: '9223372036854775807' }),
      ]);
    },
  },
  {
    name: 'odd table and column names',
    async run(t) {
      const names = ['a.b', 'say "hi"', "it's", 'Mixed Case', 'select', '  spaces  ', 'emoji 🧾', 'semi;colon', '$1', '%s', 'back\\slash', 'new\nline', '[brackets]', 'constructor', '__proto__'];
      for (const n of names) await t.db.run(`CREATE TABLE ${quote(n)} (id integer PRIMARY KEY, ${quote(`${n}.x`)} text, "__proto__" text)`);
      await observe(t, names.map((n) => `INSERT INTO ${quote(n)} VALUES (1, 'v', 'w')`).join(';'),
        names.map((n) => added(n, { id: '1', [`${n}.x`]: 'v', ['__proto__']: 'w' })));
    },
  },
  {
    name: 'linked rows removed or emptied by the database itself',
    async run(t) {
      await t.db.run(`CREATE TABLE orders (id integer PRIMARY KEY);
        CREATE TABLE items (id integer PRIMARY KEY, order_id integer REFERENCES orders (id) ON DELETE CASCADE);
        CREATE TABLE emails (id integer PRIMARY KEY, order_id integer REFERENCES orders (id) ON DELETE SET NULL);
        INSERT INTO orders VALUES (1), (2); INSERT INTO items VALUES (10, 1), (11, 1), (12, 2); INSERT INTO emails VALUES (20, 1)`);
      await observe(t, 'DELETE FROM orders WHERE id = 1', [
        removed('orders', { id: '1' }), removed('items', { id: '10', order_id: '1' }), removed('items', { id: '11', order_id: '1' }),
        changed('emails', { id: '20', order_id: '1' }, { id: '20', order_id: null }),
      ]);
    },
  },
  {
    name: 'rows written by a trigger',
    async run(t) {
      await t.db.run(`CREATE TABLE orders (id integer PRIMARY KEY); CREATE TABLE audit (order_id integer); ${t.db.auditTrigger}`);
      await observe(t, 'INSERT INTO orders VALUES (7)', [added('orders', { id: '7' }), added('audit', { order_id: '7' })]);
    },
  },
  {
    name: 'work that was rolled back is not a change',
    async run(t) {
      await t.db.run(`${NOTES}; INSERT INTO notes VALUES (1, 'a')`);
      await observe(t, "BEGIN; INSERT INTO notes VALUES (2, 'b'); DELETE FROM notes WHERE id = 1; ROLLBACK", []);
      await observe(t, "BEGIN; INSERT INTO notes VALUES (3, 'kept'); SAVEPOINT s; INSERT INTO notes VALUES (4, 'undone'); ROLLBACK TO s; COMMIT", [added('notes', { id: '3', body: 'kept' })]);
    },
  },
  {
    name: 'two programs writing: committed work is shown, unfinished work is not',
    async run(t) {
      await t.db.run(NOTES);
      const reader = await t.open();
      const other = await t.db.session();
      try {
        const start = await look(t.db, reader);
        await t.db.run("INSERT INTO notes VALUES (1, 'app')");
        await other.run("BEGIN; INSERT INTO notes VALUES (2, 'other')");
        const middle = await look(t.db, reader);
        assertChanges(t, start, middle, [added('notes', { id: '1', body: 'app' })]);
        await other.run('COMMIT');
        const end = await look(t.db, reader);
        assertChanges(t, middle, end, [added('notes', { id: '2', body: 'other' })]);
        assertChanges(t, start, end, [added('notes', { id: '1', body: 'app' }), added('notes', { id: '2', body: 'other' })]);
      } finally { await other.close(); }
    },
  },
  {
    name: 'tables created, dropped and recreated between two readings',
    async run(t) {
      await t.db.run(`${NOTES}; INSERT INTO notes VALUES (1, 'a'); CREATE TABLE goes (id integer PRIMARY KEY); INSERT INTO goes VALUES (5); CREATE TABLE goes_empty (id integer)`);
      const { after } = await observe(t, `CREATE TABLE comes (id integer PRIMARY KEY); INSERT INTO comes VALUES (6); CREATE TABLE comes_empty (id integer);
        DROP TABLE goes; DROP TABLE goes_empty; DROP TABLE notes; ${NOTES}; INSERT INTO notes VALUES (1, 'a')`, [removed('goes', { id: '5' }), added('comes', { id: '6' })]);
      assert.deepEqual(rowsOf(t.db, after, 'comes_empty'), []);
    },
  },
  {
    name: 'columns added, dropped and renamed between two readings',
    async run(t) {
      await t.db.run("CREATE TABLE people (id integer PRIMARY KEY, first text, old_age integer, nick text); INSERT INTO people VALUES (1, 'Ann', 40, 'A'), (2, 'Bo', 50, 'B'); CREATE TABLE log (line text); INSERT INTO log VALUES ('same'), ('same')");
      const reader = await t.open();
      const before = await look(t.db, reader);
      await t.db.run("UPDATE people SET first = 'Bob', old_age = 51 WHERE id = 2; ALTER TABLE log ADD COLUMN size integer DEFAULT 7; ALTER TABLE people DROP COLUMN old_age; ALTER TABLE people RENAME COLUMN nick TO alias; ALTER TABLE people ADD COLUMN city text DEFAULT 'Oslo'");
      const after = await look(t.db, reader);
      assert.deepEqual(find(t.db, after, 'people')?.columns, ['id', 'first', 'alias', 'city']);
      assert.deepEqual([...rowsOf(t.db, after, 'people')].sort(), [['1', 'Ann', 'A', 'Oslo'], ['2', 'Bob', 'B', 'Oslo']]);
      // Only columns in both readings are compared, so the migration itself changes no row.
      for (const [name, compare] of t.comparers) {
        const { changes, notes } = compare(before, after);
        assert.deepEqual(changes.map((c) => [c.table.name, c.kind, c.key, c.kind === 'changed' && c.changedColumns]), [['people', 'changed', { id: '2' }, ['first']]], `wrong changes after a migration, compared with ${name}`);
        for (const [table, columns] of [['people', ['old_age', 'nick', 'alias', 'city']], ['log', ['size']]] as const) {
          for (const column of columns) assert.ok(notes.some((n) => n.includes(table) && n.includes(column) && /not compared/i.test(n)), `no note says that ${table}.${column} was not compared, with ${name}`);
        }
      }
    },
  },
  {
    name: "a changed column type is noted, even when every value reads the same",
    async run(t) {
      await t.db.run("CREATE TABLE goods (id integer PRIMARY KEY, amount integer, label text); INSERT INTO goods VALUES (1, 5, 'x')");
      const { before, after } = await observe(t, "DROP TABLE goods; CREATE TABLE goods (id integer PRIMARY KEY, amount text, label text); INSERT INTO goods VALUES (1, '5', 'x')", []);
      for (const [name, compare] of t.comparers) {
        const notes = compare(before, after).notes.filter((n) => /type/i.test(n));
        assert.ok(notes.some((n) => n.includes('goods') && n.includes('amount')), `no note says that the type of goods.amount changed, with ${name}`);
        assert.ok(!notes.some((n) => n.includes('label')), `a note names a column whose type did not change, with ${name}`);
      }
    },
  },
  {
    name: 'the note for a table that is gone does not claim that it was dropped',
    async run(t) {
      await t.db.run('CREATE TABLE clients (id integer PRIMARY KEY); INSERT INTO clients VALUES (1)');
      const { before, after } = await observe(t, 'ALTER TABLE clients RENAME TO customers', [removed('clients', { id: '1' }), added('customers', { id: '1' })]);
      for (const [name, compare] of t.comparers) {
        const notes = compare(before, after).notes.filter((n) => n.includes('clients'));
        assert.ok(notes.some((n) => /no longer listed/i.test(n) && /renamed/i.test(n)), `no note says that clients may have been renamed, with ${name}`);
        assert.ok(!notes.some((n) => /was dropped/i.test(n)), `a note claims that clients was dropped, with ${name}`);
      }
    },
  },
  {
    name: 'views are listed as views, never read as tables',
    async run(t) {
      await t.db.run(`${NOTES}; CREATE VIEW recent AS SELECT * FROM notes; CREATE VIEW "odd.view" AS SELECT id FROM notes`);
      await observe(t, "INSERT INTO notes VALUES (1, 'a')", [added('notes', { id: '1', body: 'a' })]);
    },
  },
  {
    name: 'declared links, with composite, self and odd-named ones',
    async run(t) {
      await t.db.run(`CREATE TABLE halls (city text, id integer, PRIMARY KEY (city, id), UNIQUE (id, city));
        CREATE TABLE shows (id integer PRIMARY KEY, hall integer, place text, follows integer REFERENCES shows (id), FOREIGN KEY (hall, place) REFERENCES halls (id, city));
        CREATE TABLE "odd.child" ("show.id" integer REFERENCES shows (id));
        CREATE TABLE loose (show_id integer)`);
      const reading = await look(t.db, await t.open());
      assertLinks(t.db, reading.links, [
        ['shows', ['hall', 'place'], 'halls', ['id', 'city']], ['shows', ['follows'], 'shows', ['id']], ['odd.child', ['show.id'], 'shows', ['id']],
      ]);
    },
  },
  {
    name: 'a muted table is named as muted, and only that table',
    async run(t) {
      await t.db.run('CREATE TABLE jobs (id integer PRIMARY KEY); CREATE TABLE "a.jobs" (id integer PRIMARY KEY); CREATE TABLE "Jobs 2" (id integer PRIMARY KEY)');
      const reader = await t.open();
      const muted = [ref(t.db, 'jobs'), ref(t.db, 'Jobs 2')];
      const before = await look(t.db, reader, { muted });
      await t.db.run('INSERT INTO jobs VALUES (1); INSERT INTO "a.jobs" VALUES (1); INSERT INTO "Jobs 2" VALUES (1)');
      const after = await look(t.db, reader, { muted });
      for (const m of muted) assertNotChecked(t.db, after, m, 'muted');
      assertChanges(t, before, after, [added('a.jobs', { id: '1' })]);
      assert.equal(rowsOf(t.db, await look(t.db, reader), 'jobs').length, 1, 'a table that is no longer muted must be read again');
    },
  },
  {
    name: 'no transaction or lock is left open between readings',
    async run(t) {
      await t.db.run(`${NOTES}; INSERT INTO notes VALUES (1, 'a')`);
      const reader = await t.open();
      for (let i = 0; i < 3; i++) {
        await read(reader);
        await t.db.assertFree();
      }
    },
  },
  {
    name: 'nothing is written',
    async run(t) {
      await t.db.run(`${NOTES}; INSERT INTO notes VALUES (1, 'a'); CREATE TABLE log (line text); INSERT INTO log VALUES ('x'); CREATE VIEW v AS SELECT * FROM notes`);
      const before = await t.db.fingerprint();
      const reader = await t.open();
      for (let i = 0; i < 3; i++) await look(t.db, reader, i === 2 ? { muted: [ref(t.db, 'log')], noTimeLimit: [ref(t.db, 'notes')] } : {});
      await reader.close();
      assert.equal(await t.db.fingerprint(), before, 'the reader wrote to the database');
    },
  },
];
