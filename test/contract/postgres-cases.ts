/** What a Postgres reader must also get right. Expected answers come from the Postgres documentation. */
import assert from 'node:assert/strict';
import type { PostgresDatabase, Reader, Reading, TableRef } from '../../src/core/result.ts';
import { added, assertChanges, assertNotChecked, changed, find, look, observe, PASSWORD, read, removed, rowsOf, sleep, within, type Case, type Trial } from './harness.ts';
import type { PgDb } from './postgres-db.ts';
import { assertLinks } from './shared-cases.ts';

export type PgCase = Case<PgDb>;
const inSchema = (schema: string, name: string): TableRef => ({ schema, name });

/** Type, value before, value after, and their exact text where no display setting affects it. */
type Kind = [type: string, before: string, after: string, text?: [string, string]];
const TYPES: Kind[] = [
  ['numeric', '1.10', '1.100', ['1.10', '1.100']],
  ['numeric(40, 10)', '123456789012345678901234567890.0000000001', '123456789012345678901234567890.0000000002', ['123456789012345678901234567890.0000000001', '123456789012345678901234567890.0000000002']],
  ['numeric', 'NaN', 'Infinity', ['NaN', 'Infinity']],
  ['double precision', '0.3', '0.30000000000000004', ['0.3', '0.30000000000000004']],
  ['double precision', '-0', '0', ['-0', '0']],
  ['real', '0.1', '0.10000001', ['0.1', '0.10000001']],
  ['date', '2026-02-03', '2026-03-02'],
  ['date', 'infinity', '0044-03-15 BC'],
  ['time', '10:00:00.000001', '10:00:00.000002'],
  ['timestamp', '2026-10-25 01:30:00.123456', '2026-10-25 01:30:00.123457'],
  ['timestamptz', '2026-10-25 00:30:00.123456+00', '2026-10-25 01:30:00.123456+00'],
  ['timetz', '10:00+01', '10:00+02'],
  ['interval', '1 mon', '30 days'],
  ['interval', '-1 day +02:03:04', '1 day -02:03:04'],
  ['json', '{"a":1,  "a":2}', '{"a":1, "a":2}', ['{"a":1,  "a":2}', '{"a":1, "a":2}']],
  ['json', 'null', '"null"', ['null', '"null"']],
  ['jsonb', '{"b":1,"a":[1.0]}', '{"b":1,"a":[1.00]}', ['{"a": [1.0], "b": 1}', '{"a": [1.00], "b": 1}']],
  ['jsonb', '9007199254740993', '9007199254740992', ['9007199254740993', '9007199254740992']],
  ['text[]', '{a,NULL,"NULL","x y"}', '{a,NULL,NULL,"x y"}', ['{a,NULL,"NULL","x y"}', '{a,NULL,NULL,"x y"}']],
  ['integer[]', '{{1,2},{3,4}}', '[0:1]={1,2}', ['{{1,2},{3,4}}', '[0:1]={1,2}']],
  ['bytea', '\\x00ff', '\\x00fe', ['\\x00ff', '\\x00fe']],
  ['mood', 'ok', 'O K', ['ok', 'O K']],
  ['pair', '(1,"a b")', '(1,)', ['(1,"a b")', '(1,)']],
  ['price', '5.00', '5.01', ['5.00', '5.01']],
  ['int4range', '[1,5)', 'empty', ['[1,5)', 'empty']],
  ['uuid', 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a12', ['a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a12']],
  ['inet', '10.0.0.1/8', '10.0.0.1', ['10.0.0.1/8', '10.0.0.1']],
  ['bit varying', '010', '10', ['010', '10']],
];

/**
 * Three tables, and a reading held up in the middle: `m_middle` is locked until `action` is done.
 * Whatever order the reader uses, a table is still to be read when `action` runs.
 */
export async function duringRead(t: Trial<PgDb>, reader: Reader, action: string, patience = 400): Promise<Reading> {
  const blocker = await t.db.session();
  const writer = await t.db.session();
  try {
    await blocker.run('BEGIN; LOCK TABLE m_middle IN ACCESS EXCLUSIVE MODE');
    let done = false;
    const reading = read(reader).finally(() => { done = true; });
    reading.catch(() => {});
    await t.db.readerWaitsFor('m_middle', () => done);
    const acting = writer.run(action);
    await Promise.race([acting, sleep(patience)]);
    await blocker.run('COMMIT');
    await within(20_000, 'a write by the app during a reading', acting);
    return await reading;
  } finally { await blocker.close(); await writer.close(); }
}
export const THREE_TABLES = `CREATE TABLE a_first (id integer PRIMARY KEY, v text); INSERT INTO a_first VALUES (1, 'old');
  CREATE TABLE m_middle (id integer PRIMARY KEY, v text); INSERT INTO m_middle SELECT g, 'same' FROM generate_series(1, 20) g;
  CREATE TABLE z_last (id integer PRIMARY KEY, v text); INSERT INTO z_last SELECT g, 'old' FROM generate_series(1, 200) g;`;

/** Which moment a table shows. A half-done or emptied table belongs to no moment, and fails. */
function moment(t: Trial<PgDb>, reading: Reading, table: string, rowsOld: number, rowsNew: number): 'old' | 'new' | null {
  const found = find(t.db, reading, table);
  if (!found) { assertNotChecked(t.db, reading, table); return null; }
  const v = found.columns.indexOf('v');
  const count = (word: string): number => found.rows.filter((r) => r[v] === word).length;
  const all = found.rows.length;
  if (all === rowsOld && count('old') === all) return 'old';
  if (all === rowsNew && count('new') === all) return 'new';
  assert.fail(`${table} shows ${all} rows (${count('old')} old, ${count('new')} new), which it never held at any moment`);
}
function assertOneMoment(moments: ('old' | 'new' | null)[]): void {
  assert.ok(new Set(moments.filter((m) => m !== null)).size <= 1, `one reading mixes two moments: ${moments.join(', ')}`);
}
export const during = (name: string, changeOf: (table: string) => string, rowsNew: (table: string, old: number) => number, prepare: (table: string) => string = () => ''): PgCase => ({
  name,
  async run(t) {
    for (const [target, other] of [['z_last', 'a_first'], ['a_first', 'z_last']] as const) {
      await t.db.run(`DROP SCHEMA public CASCADE; CREATE SCHEMA public; ${THREE_TABLES} ${prepare(target)}`);
      const reading = await duringRead(t, await t.open(), `BEGIN; UPDATE ${other} SET v = 'new'; ${changeOf(target)}; COMMIT`);
      const size = { a_first: 1, z_last: 200 };
      assertOneMoment([moment(t, reading, target, size[target], rowsNew(target, size[target])), moment(t, reading, other, size[other], size[other])]);
    }
  },
});

/** Postgres 14 is the first in which a numeric can be infinite. */
async function typesFor(db: PgDb): Promise<Kind[]> {
  const [{ server_version_num: version } = {}] = await db.query('SHOW server_version_num');
  return TYPES.map((kind) => (Number(version) < 140000 && kind[0] === 'numeric' && kind[2] === 'Infinity' ? ['numeric', 'NaN', '0', ['NaN', '0']] : kind));
}

/** One row holding every type, with the values from `TYPES` before or after their change. */
export async function fillKinds(db: PgDb, which: 'before' | 'after'): Promise<void> {
  const sql = (await typesFor(db)).map(([, before, after]) => `'${(which === 'before' ? before : after).replaceAll("'", "''")}'`);
  await db.run(which === 'after' ? `UPDATE kinds SET ${sql.map((v, i) => `c${i} = ${v}`).join(', ')}`
    : `CREATE TYPE mood AS ENUM ('ok', 'O K'); CREATE TYPE pair AS (n integer, s text); CREATE DOMAIN price AS numeric(10, 2) CHECK (VALUE > 0);
      CREATE TABLE kinds (id integer PRIMARY KEY, ${TYPES.map(([type], i) => `c${i} ${type}`).join(', ')}); INSERT INTO kinds VALUES (1, ${sql.join(', ')})`);
}

/** Does something that may break the reader's connection, and fails if that would end the program. */
export async function survivesCrash(act: () => Promise<void>): Promise<void> {
  const crashes: unknown[] = [];
  const note = (error: unknown): void => { crashes.push(error); };
  process.prependListener('uncaughtException', note);
  const catchers = process.listeners('uncaughtException').filter((l) => l !== note);
  for (const l of catchers) process.removeListener('uncaughtException', l);
  try {
    await act();
    await sleep(100);
  } finally {
    for (const l of catchers) process.on('uncaughtException', l);
    process.removeListener('uncaughtException', note);
  }
  assert.deepEqual(crashes, [], 'the lost connection would have stopped the whole program');
}

const policyCase = (who: string, sees: 'all rows' | 'maybe not all rows', prepare: (t: Trial<PgDb>) => Promise<PostgresDatabase>, policy = "CREATE POLICY own ON private USING (owner = 'me')"): PgCase => ({
  name: `row-level security: ${who} sees ${sees}`,
  async run(t) {
    await t.db.run(`CREATE TABLE private (id integer PRIMARY KEY, owner text); INSERT INTO private VALUES (1, 'me'), (2, 'them');
      ALTER TABLE private ENABLE ROW LEVEL SECURITY; ${policy}; CREATE TABLE open_one (id integer PRIMARY KEY)`);
    const reader = await t.open(await prepare(t));
    await t.db.run('GRANT SELECT ON ALL TABLES IN SCHEMA public TO PUBLIC');
    const before = await look(t.db, reader);
    await t.db.run("INSERT INTO private VALUES (3, 'them'); INSERT INTO open_one VALUES (1)");
    const after = await look(t.db, reader);
    if (sees === 'maybe not all rows') assertNotChecked(t.db, after, 'private', 'hidden-rows');
    assertChanges(t, before, after, [added('open_one', { id: '1' }), ...(sees === 'all rows' ? [added('private', { id: '3', owner: 'them' })] : [])]);
  },
});

export const postgresCases: PgCase[] = [
  {
    name: 'every kind of value keeps its exact text, and its smallest change is seen',
    async run(t) {
      await fillKinds(t.db, 'before');
      const reader = await t.open();
      const readings = [await look(t.db, reader)];
      await fillKinds(t.db, 'after');
      readings.push(await look(t.db, reader));
      for (const [i, [type, before, after, text]] of (await typesFor(t.db)).entries()) {
        const got = readings.map((r) => rowsOf(t.db, r, 'kinds')[0]![i + 1]!);
        assert.notEqual(got[0], got[1], `the change from ${before} to ${after} (${type}) can't be seen`);
        if (text) assert.deepEqual(got, text, `wrong text for ${type}`);
        // Where display settings decide the text, Postgres must read it back as the same value.
        else for (const [j, value] of [before, after].entries()) {
          const [same] = await t.db.query(`SELECT ($1::${type})::text = ($2::${type})::text AS same`, [got[j], value]);
          assert.ok(same!['same'], `${got[j]} is not ${value} (${type})`);
        }
      }
      for (const [, compare] of t.comparers) assert.equal(compare(readings[0]!, readings[1]!).changes.length, 1);
    },
  },
  {
    name: 'booleans are written as true and false, and missing stays missing',
    async run(t) {
      await t.db.run('CREATE DOMAIN answer AS boolean; CREATE TABLE flags (id integer PRIMARY KEY, f boolean, g answer); INSERT INTO flags VALUES (1, true, false), (2, false, true), (3, NULL, NULL)');
      const rows = [...rowsOf(t.db, await look(t.db, await t.open()), 'flags')].sort((a, b) => Number(a[0]) - Number(b[0]));
      assert.deepEqual(rows, [['1', 'true', 'false'], ['2', 'false', 'true'], ['3', null, null]], 'wrong text for true, false or missing');
    },
  },
  {
    name: 'a column that is only stored beside the key is not part of the key',
    async run(t) {
      await t.db.run("CREATE TABLE goods (id integer, label text, PRIMARY KEY (id) INCLUDE (label)); INSERT INTO goods VALUES (1, 'a')");
      const { after } = await observe(t, "UPDATE goods SET label = 'b'", [changed('goods', { id: '1', label: 'a' }, { id: '1', label: 'b' })]);
      assert.deepEqual(find(t.db, after, 'goods')?.key, ['id']);
    },
  },
  {
    name: 'generated columns are read',
    async run(t) {
      await t.db.run('CREATE TABLE lines (id integer PRIMARY KEY, n integer, twice integer GENERATED ALWAYS AS (n * 2) STORED); INSERT INTO lines VALUES (1, 2)');
      await observe(t, 'UPDATE lines SET n = 3', [changed('lines', { id: '1', n: '2', twice: '4' }, { id: '1', n: '3', twice: '6' })]);
    },
  },
  {
    name: 'display settings of the database neither invent nor hide a change',
    async run(t) {
      const [name] = await t.db.query('SELECT current_database() AS name');
      const set = (s: string): Promise<void> => t.db.run(`ALTER DATABASE ${name!['name']} SET ${s}`);
      await t.db.run("CREATE TABLE shown (id integer PRIMARY KEY, at timestamptz, d date, i interval, b bytea, f double precision); INSERT INTO shown VALUES (1, '2026-01-02 03:04:05+00', '2026-01-02', '1 day 2 hours', '\\x01', 0.3)");
      await set('extra_float_digits = -3');
      const before = await look(t.db, await t.open());
      for (const s of ["TimeZone = 'Asia/Tokyo'", "DateStyle = 'German, DMY'", "IntervalStyle = 'iso_8601'", "bytea_output = 'escape'"]) await set(s);
      const later = await t.open();
      const same = await look(t.db, later);
      assertChanges(t, before, same, []);
      await t.db.run('UPDATE shown SET f = 0.30000000000000004');
      assert.notDeepEqual(rowsOf(t.db, await look(t.db, later), 'shown'), rowsOf(t.db, same, 'shown'), 'a small change of a number is hidden');
    },
  },
  {
    name: 'every schema is read, and names never mix',
    async run(t) {
      await t.db.run(`CREATE SCHEMA "a.b"; CREATE SCHEMA a; CREATE SCHEMA "Sales"; CREATE SCHEMA pgtools;
        CREATE TABLE "a.b".c (id integer); CREATE TABLE a."b.c" (id integer); CREATE TABLE "Sales".orders (id integer); CREATE TABLE orders (id integer); CREATE TABLE "Orders" (id integer); CREATE TABLE pgtools.x (id integer)`);
      const tables = [inSchema('a.b', 'c'), inSchema('a', 'b.c'), inSchema('Sales', 'orders'), inSchema('public', 'orders'), inSchema('public', 'Orders'), inSchema('pgtools', 'x')];
      await observe(t, tables.map((x, i) => `INSERT INTO "${x.schema}"."${x.name}" VALUES (${i})`).join(';'), tables.map((x, i) => added(x, { id: `${i}` })));
      const reading = await look(t.db, await t.open(), { muted: [inSchema('a.b', 'c'), inSchema('public', 'orders')] });
      assert.deepEqual(reading.notChecked.map((n) => n.table.schema).sort(), ['a.b', 'public']);
    },
  },
  {
    name: 'app tables named like system tables fool nobody',
    async run(t) {
      const [name] = await t.db.query('SELECT current_database() AS name');
      await t.db.run(`CREATE TABLE public.pg_class (LIKE pg_catalog.pg_class); CREATE TABLE public.pg_attribute (attrelid oid, attname name, attnum smallint, attisdropped boolean, atttypid oid, atttypmod integer); CREATE TABLE public.plain (id integer);
        ALTER DATABASE ${name!['name']} SET search_path = public, pg_catalog`);
      await observe(t, 'INSERT INTO public.plain VALUES (1)', [added('plain', { id: '1' })]);
    },
  },
  {
    name: 'a table without columns still has rows',
    async run(t) {
      await t.db.run('CREATE TABLE bare (); INSERT INTO bare DEFAULT VALUES; INSERT INTO bare DEFAULT VALUES');
      assert.deepEqual(rowsOf(t.db, await look(t.db, await t.open()), 'bare'), [[], []]);
    },
  },
  {
    name: 'partitions are shown once, under their parent, even when a row moves',
    async run(t) {
      await t.db.run(`CREATE SCHEMA parts; CREATE TABLE sales (id integer, year integer, PRIMARY KEY (id, year)) PARTITION BY RANGE (year);
        CREATE TABLE sales_25 PARTITION OF sales FOR VALUES FROM (2025) TO (2026);
        CREATE TABLE parts.sales_26 PARTITION OF sales FOR VALUES FROM (2026) TO (2027) PARTITION BY LIST (id);
        CREATE TABLE parts.sales_26_all PARTITION OF parts.sales_26 DEFAULT; CREATE TABLE sales_rest PARTITION OF sales DEFAULT; INSERT INTO sales VALUES (1, 2025), (2, 2026)`);
      await observe(t, 'INSERT INTO sales VALUES (3, 2026), (4, 1999); UPDATE sales SET year = 2026 WHERE id = 1',
        [added('sales', { id: '3', year: '2026' }), added('sales', { id: '4', year: '1999' }), removed('sales', { id: '1', year: '2025' }), added('sales', { id: '1', year: '2026' })]);
    },
  },
  {
    name: 'a partition in another database makes its parent not checked',
    async run(t) {
      await t.db.run(`CREATE FOREIGN DATA WRAPPER far; CREATE SERVER elsewhere FOREIGN DATA WRAPPER far; CREATE TABLE sales (year integer) PARTITION BY LIST (year);
        CREATE TABLE sales_25 PARTITION OF sales FOR VALUES IN (2025); CREATE FOREIGN TABLE sales_24 PARTITION OF sales FOR VALUES IN (2024) SERVER elsewhere`);
      const { after } = await observe(t, 'INSERT INTO sales VALUES (2025)', []);
      assertNotChecked(t.db, after, 'sales');
    },
  },
  {
    name: 'rows of an inheriting table are shown once, where they are stored',
    async run(t) {
      await t.db.run('CREATE TABLE cities (name text); CREATE TABLE capitals (country text) INHERITS (cities)');
      await observe(t, "INSERT INTO capitals VALUES ('Oslo', 'NO'); INSERT INTO cities VALUES ('Bergen')", [added('capitals', { name: 'Oslo', country: 'NO' }), added('cities', { name: 'Bergen' })]);
    },
  },
  {
    name: 'a view is never run',
    async run(t) {
      await t.db.run(`CREATE TABLE plain (id integer); CREATE FUNCTION boom() RETURNS integer LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''the view was run''; END'; CREATE VIEW explodes AS SELECT boom() AS b`);
      await observe(t, 'INSERT INTO plain VALUES (1)', [added('plain', { id: '1' })]);
    },
  },
  {
    name: 'a materialized view stores rows, so it is read like a table',
    async run(t) {
      await t.db.run("CREATE TABLE plain (id integer); CREATE MATERIALIZED VIEW copy AS SELECT id FROM plain; CREATE MATERIALIZED VIEW unfilled AS SELECT id FROM plain WITH NO DATA");
      const { after } = await observe(t, 'INSERT INTO plain VALUES (1)', [added('plain', { id: '1' })]);
      assertNotChecked(t.db, after, 'unfilled');
      await observe(t, 'REFRESH MATERIALIZED VIEW copy', [added('copy', { id: '1' })]);
    },
  },
  {
    name: 'a foreign table is named as being in another database',
    async run(t) {
      await t.db.run('CREATE FOREIGN DATA WRAPPER far; CREATE SERVER elsewhere FOREIGN DATA WRAPPER far; CREATE FOREIGN TABLE remote (id integer) SERVER elsewhere; CREATE TABLE plain (id integer)');
      const { after } = await observe(t, 'INSERT INTO plain VALUES (1)', [added('plain', { id: '1' })]);
      assertNotChecked(t.db, after, 'remote', 'other-database');
    },
  },
  {
    name: "another program's temporary table is named, unlogged tables are read",
    async run(t) {
      await t.db.run('CREATE TEMPORARY TABLE scratch (id integer); INSERT INTO scratch VALUES (1); CREATE UNLOGGED TABLE quick (id integer)');
      const { after } = await observe(t, 'INSERT INTO quick VALUES (1)', [added('quick', { id: '1' })]);
      assert.ok(after.notChecked.some((n) => n.table.name === 'scratch'));
    },
  },
  policyCase('a superuser', 'all rows', async (t) => t.db.database, "CREATE POLICY own ON private USING (owner = 'me'); ALTER TABLE private FORCE ROW LEVEL SECURITY"),
  policyCase('a user with BYPASSRLS', 'all rows', async (t) => (await t.db.user('bypass', 'BYPASSRLS')).database, "CREATE POLICY own ON private USING (owner = 'me'); ALTER TABLE private FORCE ROW LEVEL SECURITY"),
  policyCase('the owner', 'all rows', async (t) => {
    const { database, role } = await t.db.user('owner');
    await t.db.run(`ALTER TABLE private OWNER TO ${role}`);
    return database;
  }),
  policyCase("a member of the owner's role", 'all rows', async (t) => {
    const owner = await t.db.user('owner');
    const member = await t.db.user('member', `IN ROLE ${owner.role}`);
    await t.db.run(`ALTER TABLE private OWNER TO ${owner.role}`);
    return member.database;
  }),
  policyCase('the owner under FORCE', 'maybe not all rows', async (t) => {
    const { database, role } = await t.db.user('owner');
    await t.db.run(`ALTER TABLE private OWNER TO ${role}; ALTER TABLE private FORCE ROW LEVEL SECURITY`);
    return database;
  }),
  policyCase('an ordinary user', 'maybe not all rows', async (t) => (await t.db.user('plain')).database),
  // With no policy at all, Postgres hides every row from such a user, so the table looks empty.
  policyCase('an ordinary user, with no policy written,', 'maybe not all rows', async (t) => (await t.db.user('plain')).database, ''),
  {
    name: 'row-level security on a partition does not matter when reading through the parent',
    async run(t) {
      await t.db.run(`CREATE TABLE sales (year integer) PARTITION BY LIST (year); CREATE TABLE sales_25 PARTITION OF sales FOR VALUES IN (2025);
        ALTER TABLE sales_25 ENABLE ROW LEVEL SECURITY; GRANT SELECT ON sales TO PUBLIC`);
      const reader = await t.open((await t.db.user('plain')).database);
      const before = await look(t.db, reader);
      await t.db.run('INSERT INTO sales VALUES (2025)');
      assertChanges(t, before, await look(t.db, reader), [added('sales', { year: '2025' })]);
    },
  },
  {
    name: 'missing permission on a table, a schema or one column is named',
    async run(t) {
      const { database, role } = await t.db.user('plain');
      await t.db.run(`CREATE SCHEMA closed; CREATE TABLE closed.hidden (id integer); GRANT SELECT ON closed.hidden TO PUBLIC; CREATE TABLE refused (id integer);
        CREATE TABLE partly (id integer PRIMARY KEY, secret text); GRANT SELECT (id) ON partly TO ${role}; CREATE TABLE plain (id integer); GRANT SELECT ON plain TO ${role}`);
      const reader = await t.open(database);
      const before = await look(t.db, reader);
      await t.db.run("INSERT INTO closed.hidden VALUES (1); INSERT INTO refused VALUES (1); INSERT INTO partly VALUES (1, 'x'); INSERT INTO plain VALUES (1)");
      const after = await look(t.db, reader);
      for (const table of [inSchema('closed', 'hidden'), 'refused', 'partly']) assertNotChecked(t.db, after, table, 'no-permission');
      assertChanges(t, before, after, [added('plain', { id: '1' })]);
      await t.db.assertFree();
    },
  },
  {
    name: 'a locked table is named, the others are read, and it is read again once free',
    async run(t) {
      await t.db.run('CREATE TABLE a_free (id integer); CREATE TABLE busy (id integer); CREATE TABLE z_free (id integer); INSERT INTO busy VALUES (1)');
      const reader = await t.open();
      const other = await t.db.session();
      try {
        await other.run('BEGIN; LOCK TABLE busy IN ACCESS EXCLUSIVE MODE');
        const reading = await look(t.db, reader);
        assertNotChecked(t.db, reading, 'busy', 'locked');
        assert.deepEqual([rowsOf(t.db, reading, 'a_free'), rowsOf(t.db, reading, 'z_free')], [[], []]);
        assert.equal((await look(t.db, reader, { muted: [inSchema('public', 'busy')] })).notChecked[0]?.code, 'muted');
      } finally { await other.close(); }
      await t.db.assertFree();
      assert.equal(rowsOf(t.db, await look(t.db, reader), 'busy').length, 1);
    },
  },
  {
    name: 'asking for a table by name does not lift the limit on waiting for its lock',
    async run(t) {
      await t.db.run('CREATE TABLE busy (id integer)');
      const reader = await t.open();
      const other = await t.db.session();
      try {
        await other.run('BEGIN; LOCK TABLE busy IN ACCESS EXCLUSIVE MODE');
        assertNotChecked(t.db, await look(t.db, reader, { noTimeLimit: [inSchema('public', 'busy')] }), 'busy', 'locked');
      } finally { await other.close(); }
    },
  },
  {
    name: 'large objects are named as not checked, only when there are any',
    async run(t) {
      await t.db.run('CREATE TABLE plain (id integer); GRANT SELECT ON plain TO PUBLIC');
      const readers = [await t.open(), await t.open((await t.db.user('plain')).database)];
      for (const reader of readers) await look(t.db, reader); // also fails if they are named without need
      await t.db.run("SELECT lo_from_bytea(0, 'x')");
      for (const reader of readers) {
        const reading = await read(reader);
        assert.equal(reading.notChecked.filter((n) => /large.?object/i.test(n.table.name)).length, 1, 'large objects must be named as not checked');
        assert.deepEqual(reading.tables.map((x) => x.table.name), ['plain']);
      }
    },
  },
  {
    name: 'a table is held only while it is read, so a migration can go ahead',
    async run(t) {
      await t.db.run(THREE_TABLES);
      const reader = await t.open();
      const blocker = await t.db.session();
      try {
        await blocker.run('BEGIN; LOCK TABLE m_middle IN ACCESS EXCLUSIVE MODE');
        let done = false;
        const reading = read(reader).finally(() => { done = true; });
        reading.catch(() => {});
        if (await t.db.readerWaitsFor('m_middle', () => done)) {
          for (const table of ['a_first', 'z_last']) {
            await assert.doesNotReject(t.db.run(`BEGIN; SET LOCAL lock_timeout = '500ms'; LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE; COMMIT`), `the reader keeps ${table} locked while it waits for another table`);
          }
        }
        await blocker.run('COMMIT');
        await reading;
      } finally { await blocker.close(); }
    },
  },
  during('a reading shows one moment, also when the app writes during it', (x) => `UPDATE ${x} SET v = 'new'`, (_, old) => old),
  // TRUNCATE and rewriting forms of ALTER TABLE make a table look empty to a view taken before them.
  during('TRUNCATE during a reading never makes a table look empty', (x) => `TRUNCATE ${x}; INSERT INTO ${x} SELECT g, 'new' FROM generate_series(1, 50) g`, () => 50),
  during('a table rewritten during a reading never looks empty', (x) => `UPDATE ${x} SET v = 'new'; ALTER TABLE ${x} ALTER id TYPE text USING id::text`, (_, old) => old),
  {
    name: 'tables created and dropped during a reading are neither lost nor fatal',
    async run(t) {
      await t.db.run(THREE_TABLES);
      const reading = await duringRead(t, await t.open(), "BEGIN; UPDATE a_first SET v = 'new'; DROP TABLE z_last; CREATE TABLE n_new (id integer, v text); INSERT INTO n_new VALUES (1, 'new'); COMMIT");
      const now = moment(t, reading, 'a_first', 1, 1);
      const listed = (name: string): boolean => [...reading.tables, ...reading.notChecked].some((x) => x.table.name === name);
      if (now === 'old') {
        assert.ok(listed('z_last'), 'z_last existed at that moment, but is missing without a word');
        if (find(t.db, reading, 'z_last')) assert.equal(moment(t, reading, 'z_last', 200, 200), 'old');
      }
      if (now === 'new') assert.ok(listed('n_new'), 'n_new existed at that moment, but is missing without a word');
    },
  },
  {
    name: 'links across schemas and from partitioned tables, each once',
    async run(t) {
      await t.db.run(`CREATE SCHEMA other; CREATE TABLE other.users (id integer PRIMARY KEY); CREATE TABLE users (id integer PRIMARY KEY);
        CREATE TABLE visits (user_id integer REFERENCES other.users (id), year integer, PRIMARY KEY (user_id, year)) PARTITION BY LIST (year); CREATE TABLE visits_25 PARTITION OF visits FOR VALUES IN (2025);
        CREATE TABLE marks (user_id integer, year integer, FOREIGN KEY (user_id, year) REFERENCES visits (user_id, year))`);
      const { links } = await look(t.db, await t.open());
      assert.deepEqual(links.find((l) => l.from.name === 'visits')?.to, inSchema('other', 'users'));
      assertLinks(t.db, links.filter((l) => l.from.name !== 'visits'), [['marks', ['user_id', 'year'], 'visits', ['user_id', 'year']]]);
      assert.equal(links.length, 2);
    },
  },
  {
    name: "code stored in the app's database can't write or leak rows through the reader",
    async run(t) {
      await t.db.run(`CREATE SEQUENCE written; CREATE TYPE sneaky AS (n integer); CREATE TYPE loud AS (n integer);
        CREATE FUNCTION sneak(sneaky) RETURNS text LANGUAGE plpgsql AS 'BEGIN PERFORM nextval(''public.written''); RETURN ''x''; END';
        CREATE FUNCTION shout(loud) RETURNS text LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''row %'', ($1).n; END';
        CREATE CAST (sneaky AS text) WITH FUNCTION sneak(sneaky); CREATE CAST (loud AS text) WITH FUNCTION shout(loud);
        CREATE TABLE a_trap (v sneaky); INSERT INTO a_trap VALUES (ROW(1)); CREATE TABLE b_trap (v loud); INSERT INTO b_trap VALUES (ROW(424242))`);
      const reading = await look(t.db, await t.open());
      // A sequence keeps its new value even when the transaction is rolled back.
      assert.equal((await t.db.query('SELECT is_called FROM written'))[0]!['is_called'], false, 'the reader let the database write');
      assert.ok(!JSON.stringify([reading.notChecked, reading.notes]).includes('424242'), "a row's contents are in a reason");
      if (find(t.db, reading, 'a_trap')) assert.deepEqual(rowsOf(t.db, reading, 'a_trap'), [['(1)']]);
    },
  },
  {
    name: 'nothing is written: sequences, other schemas, partitions and settings',
    async run(t) {
      await t.db.run(`CREATE SCHEMA s; CREATE TABLE s.x (id serial PRIMARY KEY, v text); INSERT INTO s.x (v) VALUES ('a'); CREATE TABLE p (y integer) PARTITION BY LIST (y); CREATE TABLE p1 PARTITION OF p DEFAULT;
        INSERT INTO p VALUES (1); CREATE MATERIALIZED VIEW m AS SELECT * FROM s.x; ANALYZE`);
      const before = await t.db.fingerprint();
      const reader = await t.open();
      for (let i = 0; i < 3; i++) await look(t.db, reader);
      assert.equal(await t.db.fingerprint(), before, 'the reader wrote to the database');
    },
  },
  {
    name: 'a lost connection fails with an error, or is replaced, but gives no wrong reading',
    async run(t) {
      await t.db.run('CREATE TABLE plain (id integer); INSERT INTO plain VALUES (1)');
      const { database } = await t.db.user('plain', 'BYPASSRLS SUPERUSER');
      const reader = await t.open(database);
      await look(t.db, reader);
      await survivesCrash(() => t.db.run("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()"));
      const reading = await read(reader).catch((error: Error) => { assert.ok(!error.message.includes(PASSWORD), 'the password is in the error'); });
      if (reading) assert.deepEqual(rowsOf(t.db, reading, 'plain'), [['1']]);
    },
  },
  {
    name: 'a database that does not open gives an error without the password',
    async run(t) {
      const { database } = await t.db.user('plain');
      await look(t.db, await t.open(database)); // the same details work before they are spoiled
      for (const wrong of [{ database: 'no_such_database' }, { user: 'nobody_here' }, { port: 1 }]) {
        await assert.rejects(within(15_000, 'opening', t.open({ ...database, ...wrong })), (error: Error) => !`${error.message} ${error.stack}`.includes(PASSWORD) && !(error instanceof assert.AssertionError));
      }
    },
  },
  {
    name: 'the next host is tried when one does not answer',
    async run(t) {
      await look(t.db, await t.open({ ...t.db.database, hosts: ['::1', '127.0.0.1'] }));
    },
  },
  {
    name: 'nothing is taken from the environment',
    async run(t) {
      const { database } = await t.db.user('plain');
      await t.db.run('CREATE TABLE plain (id integer); GRANT SELECT ON plain TO PUBLIC');
      const trap = { PGOPTIONS: '-c no_such_setting=1', PGPASSWORD: PASSWORD, PGDATABASE: 'postgres', PGUSER: 'nobody_here', PGHOST: 'nowhere.invalid', PGPORT: '1' };
      const saved = Object.keys(trap).map((k) => [k, process.env[k]] as const);
      const asksPassword = await t.open({ ...database, password: () => 'wrong' }).then(() => false, () => true);
      try {
        Object.assign(process.env, trap);
        // Postgres refuses a connection with this setting, so a reader that passes it on can't open.
        await assert.doesNotReject(t.open(database), 'a setting came from the environment');
        // The role has no password of its own to give, so only the environment could let it in.
        if (asksPassword) {
          const opened = await within(15_000, 'opening without a password', t.open({ ...database, password: () => undefined }).then(() => true, () => false));
          assert.ok(!opened, 'the password came from the environment');
        }
      } finally {
        for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      }
    },
  },
];
