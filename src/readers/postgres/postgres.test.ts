import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { inspect } from 'node:util';
import pg from 'pg';
import { compare } from '../../core/compare.ts';
import { NoRoom, problems, tableName, type Change, type PostgresDatabase, type Reading, type Result } from '../../core/result.ts';
import { connect, inReading } from './connection.ts';
import { RowGuard } from './guard.ts';
import { LIMITS, openPostgres } from './index.ts';
import { FREE } from './courtesy.ts';
import { test } from '../../../test/time-limit.ts';

const SERVER = process.env['ROWRIPPLE_TEST_PG'];
const skip = SERVER ? false : 'set ROWRIPPLE_TEST_PG to the address of a throwaway Postgres server';

interface Database { target: PostgresDatabase; name: string; sql: pg.Client; as(user: string): PostgresDatabase }

/** The test server, as the finder would describe it. */
function described(more: Partial<PostgresDatabase> = {}): PostgresDatabase {
  const url = new URL(SERVER ?? 'postgres://nobody:nothing@127.0.0.1:1/none');
  return {
    kind: 'postgres', hosts: [url.hostname], port: Number(url.port || 5432), user: decodeURIComponent(url.username), database: url.pathname.slice(1),
    password: () => decodeURIComponent(url.password), ssl: false, ...more,
  };
}

/** Every test gets its own new database, dropped at the end. */
function withDatabase(title: string, setup: string, run: (db: Database, t: TestContext) => Promise<void>): void {
  test(title, { skip }, async (t) => {
    const name = `rowripple_${process.pid}_${Math.random().toString(36).slice(2, 10)}`;
    const admin = new pg.Client(SERVER);
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(SERVER!);
    url.pathname = `/${name}`;
    const sql = new pg.Client(url.href);
    try {
      await sql.connect();
      await sql.query(setup);
      await run({ target: described({ database: name }), name, sql, as: (user) => described({ database: name, user, password: () => 'pw' }) }, t);
    } finally {
      await sql.end();
      await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
      await admin.end();
    }
  });
}

async function read(database: PostgresDatabase): Promise<Reading> {
  const reader = await openPostgres(database);
  try { return await reader.read(); } finally { await reader.close(); }
}
async function diff(db: Database, action: string | (() => Promise<unknown>)): Promise<Result> {
  const reader = await openPostgres(db.target);
  try {
    const before = await reader.read();
    await (typeof action === 'string' ? db.sql.query(action) : action());
    const after = await reader.read();
    const result = compare(before, after);
    assert.deepEqual(problems(result, [before, after].flatMap((r) => [...r.tables, ...r.notChecked]).map((x) => x.table)), []);
    return result;
  } finally { await reader.close(); }
}
const brief = (changes: readonly Change[]) => changes.map((c) => [tableName(c.table), c.kind, c.key, c.kind === 'changed' ? c.changedColumns.join() : '']);
const why = (r: { notChecked: Reading['notChecked'] }) => Object.fromEntries(r.notChecked.map((n) => [tableName(n.table), n.code]));

/** Runs `step` just before the reader opens `table`, which no timing could do reliably. */
async function justBefore(table: string, step: () => Promise<unknown>, run: () => Promise<void>): Promise<void> {
  const proto = pg.Client.prototype as unknown as { query(this: unknown, ...a: unknown[]): Promise<unknown> };
  const real = proto.query;
  proto.query = async function (...args) {
    if (typeof args[0] === 'string' && args[0].startsWith('DECLARE') && args[0].includes(`"${table}"`)) { proto.query = real; try { await step(); } finally { proto.query = hooked; } }
    return real.apply(this, args);
  };
  const hooked = proto.query;
  try { await run(); } finally { proto.query = real; }
}

withDatabase('rows added, changed, removed; triggers, linked deletions and generated columns', `
  CREATE TABLE p(id int PRIMARY KEY, a int, twice int GENERATED ALWAYS AS (a * 2) STORED); CREATE TABLE k(id int PRIMARY KEY, p int REFERENCES p ON DELETE CASCADE); CREATE TABLE log(id serial PRIMARY KEY, what text);
  CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN INSERT INTO log(what) VALUES (TG_OP); RETURN NULL; END$$; CREATE TRIGGER t AFTER INSERT OR UPDATE OR DELETE ON p FOR EACH ROW EXECUTE FUNCTION f();
  INSERT INTO p VALUES (1, 1), (2, 2); INSERT INTO k VALUES (10, 1), (12, 2); DELETE FROM log`, async (db) => {
  assert.deepEqual((await diff(db, 'BEGIN; DELETE FROM p; ROLLBACK')).changes, []);
  const r = await diff(db, 'TRUNCATE log RESTART IDENTITY; DELETE FROM p WHERE id = 1; UPDATE p SET a = 5; INSERT INTO p VALUES (3, NULL)');
  assert.deepEqual(brief(r.changes), [
    ['public.k', 'removed', { id: '10' }, ''], ['public.log', 'added', { id: '1' }, ''], ['public.log', 'added', { id: '2' }, ''], ['public.log', 'added', { id: '3' }, ''],
    ['public.p', 'removed', { id: '1' }, ''], ['public.p', 'changed', { id: '2' }, 'a,twice'], ['public.p', 'added', { id: '3' }, '']]);
  assert.deepEqual(r.changes.at(-1)!.after, { id: '3', a: null, twice: null });
  assert.deepEqual(r.links, [{ from: { schema: 'public', name: 'k' }, fromColumns: ['p'], to: { schema: 'public', name: 'p' }, toColumns: ['id'] }]);
});

const TYPES = [['bigint', '9007199254740992', '9007199254740993'], ['numeric', '1.10', '1.1'], ['float8', '0.1', '0.10000000000000002'], ['float8', 'NaN', 'Infinity'], ['text', 'x', 'x '], ['text', '', 'NULL'], ['text', '\u00e9', 'e\u0301'],
  ['text', '\u2028😀', '\u2029😀'], ['boolean', 'true', 'false'], ['timestamptz', '2026-01-01 00:00:00.000001+00', '2026-01-01 00:00:00.000002+00'], ['interval', '1 day', '24 hours'], ['json', '{"a":1}', '{"a": 1}'],
  ['jsonb', '[1,null]', '[1,"null"]'], ['text[]', '{NULL}', '{"NULL"}'], ['bytea', '\\x00ff', '\\x00fe'], ['mood', 'sad', 'Sad'], ['inet', '10.0.0.1', '10.0.0.1/24'], ['money', '1.00', '1.01'], ['pair', '(1,)', '(1,"")'], ['char(3)', 'a', 'b'], ['regclass', 'pg_class', 'pg_type']];
withDatabase('small differences in every kind of value, shown as the database writes them', "CREATE TYPE mood AS ENUM ('sad', 'Sad'); CREATE TYPE pair AS (a int, b text)", async (db) => {
  await db.sql.query("SET TimeZone = 'UTC'");
  const all = async (): Promise<string[]> => {
    const texts: string[] = [];
    for (const i of TYPES.keys()) texts.push((await db.sql.query<{ v: string }>(`SELECT format('%s', v) AS v FROM t${i}`)).rows[0]!.v);
    return texts;
  };
  for (const [i, [type, old]] of TYPES.entries()) { await db.sql.query(`CREATE TABLE t${i}(id int PRIMARY KEY, v ${type})`); await db.sql.query(`INSERT INTO t${i} VALUES (1, $1)`, [old]); }
  const before = await all();
  const r = await diff(db, async () => { for (const [i, [, , now]] of TYPES.entries()) await db.sql.query(`UPDATE t${i} SET v = $1`, [now]); });
  const after = await all();
  for (const texts of [before, after]) for (const [i, [type]] of TYPES.entries()) if (type === 'boolean') texts[i] = texts[i] === 't' ? 'true' : 'false';
  const found = new Map(r.changes.map((c) => [c.table.name, [c.kind, c.before?.['v'], c.after?.['v']]]));
  for (const [i, [type]] of TYPES.entries()) assert.deepEqual(found.get(`t${i}`), ['changed', before[i], after[i]], type);
});

withDatabase('booleans are written out, and only booleans', "CREATE DOMAIN yes_no AS boolean; CREATE TABLE b(id int PRIMARY KEY, v boolean, d yes_no, word text, letter \"char\"); INSERT INTO b VALUES (1, true, false, 't', 'f'), (2, false, true, 'f', 't'), (3, NULL, NULL, NULL, NULL)", async (db) => {
  assert.deepEqual([...(await read(db.target)).tables[0]!.rows].sort(), [['1', 'true', 'false', 't', 'f'], ['2', 'false', 'true', 'f', 't'], ['3', null, null, null, null]]);
});

withDatabase('schemas, odd names, old-style inheritance, partitions, views', `
  CREATE SCHEMA "a ""b"; CREATE TABLE "a ""b"."x; -- "("k ""1" int PRIMARY KEY, "é 😀" text); CREATE TABLE "Case"(id int, n int, PRIMARY KEY (n, id)); CREATE TABLE empty();
  CREATE TABLE par(id int PRIMARY KEY); CREATE TABLE chi(PRIMARY KEY (id)) INHERITS (par); CREATE VIEW v AS SELECT 1; CREATE MATERIALIZED VIEW m AS SELECT count(*) FROM par; CREATE MATERIALIZED VIEW unfilled AS SELECT 1 WITH NO DATA;
  CREATE TABLE ev(id int, d int, PRIMARY KEY (id, d)) PARTITION BY RANGE (d); CREATE TABLE ev1 PARTITION OF ev FOR VALUES FROM (0) TO (10); CREATE TABLE ev2 PARTITION OF ev DEFAULT PARTITION BY LIST (d); CREATE TABLE ev2a PARTITION OF ev2 DEFAULT`, async (db) => {
  const r = await diff(db, `INSERT INTO "a ""b"."x; -- " VALUES (1, 'y'); INSERT INTO "Case" VALUES (1, 2); INSERT INTO empty DEFAULT VALUES; INSERT INTO chi VALUES (5); INSERT INTO ev VALUES (1, 1), (2, 99); REFRESH MATERIALIZED VIEW m`);
  assert.deepEqual(brief(r.changes).map((c) => c.slice(0, 3)).sort(), [
    ['a "b.x; -- ', 'added', { 'k "1': '1' }], ['public.Case', 'added', { n: '2', id: '1' }], ['public.chi', 'added', { id: '5' }], ['public.empty', 'added', null],
    ['public.ev', 'added', { id: '1', d: '1' }], ['public.ev', 'added', { id: '2', d: '99' }], ['public.m', 'added', null], ['public.m', 'removed', null]]);
  assert.deepEqual([r.views, why(r)], [[{ schema: 'public', name: 'v' }], { 'public.unfilled': 'unsupported' }]);
  assert.deepEqual((await read(db.target)).tables.find((t) => t.table.name === 'Case')!.key, ['n', 'id']);
  assert.match(r.notes.join(), /public\.ev is split into partitions \(3\)/);
});

withDatabase('whatever can not be read is named with the reason', `
  CREATE TABLE fine(id int PRIMARY KEY); CREATE TABLE secret(id int); CREATE TABLE bad(id int); INSERT INTO bad VALUES (1);
  CREATE FOREIGN DATA WRAPPER w; CREATE SERVER s FOREIGN DATA WRAPPER w; CREATE FOREIGN TABLE far(id int) SERVER s;
  CREATE TABLE part(id int) PARTITION BY LIST (id); CREATE TABLE near PARTITION OF part FOR VALUES IN (1); CREATE FOREIGN TABLE away PARTITION OF part FOR VALUES IN (2) SERVER s;
  CREATE TEMP TABLE scratch(id int); SELECT lo_create(0)`, async (db) => {
  const r = await diff(db, 'INSERT INTO part VALUES (1)');
  const temporary = Object.keys(why(r)).find((k) => k.endsWith('.scratch'))!;
  assert.deepEqual(why(r), { 'public.far': 'other-database', 'public.part': 'other-database', [temporary]: 'unsupported', 'pg_catalog.pg_largeobject': 'unsupported' });
  assert.deepEqual(r.changes, []);

  const role = `${db.name}_weak`;
  await db.sql.query(`CREATE ROLE ${role} LOGIN PASSWORD 'pw'; GRANT SELECT ON fine TO ${role}`);
  try {
    const weak = why(await read(db.as(role)));
    assert.equal(weak['public.secret'], 'no-permission'); assert.equal(weak['public.fine'], undefined);
  } finally { await db.sql.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`); }

  const reader = await openPostgres(db.target);
  const muted = await reader.read({ muted: [{ schema: 'public', name: 'secret' }, { schema: 'public', name: 'far' }] });
  await reader.close();
  assert.deepEqual([why(muted)['public.secret'], why(muted)['public.far'], muted.tables.some((t) => t.table.name === 'secret')], ['muted', 'muted', false]);
});

withDatabase('hidden rows: exactly the users that a policy could filter are told', `
  CREATE TABLE pol(id int PRIMARY KEY); CREATE TABLE forced(id int PRIMARY KEY); CREATE TABLE nopolicy(id int PRIMARY KEY); INSERT INTO pol VALUES (1); INSERT INTO forced VALUES (1); INSERT INTO nopolicy VALUES (1);
  ALTER TABLE pol ENABLE ROW LEVEL SECURITY; ALTER TABLE forced ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY; ALTER TABLE nopolicy ENABLE ROW LEVEL SECURITY; CREATE POLICY p ON pol USING (id > 5); CREATE POLICY p ON forced USING (id > 5)`, async (db) => {
  const [own, bypass, member, other] = ['own', 'bypass', 'member', 'other'].map((r) => `${db.name}_${r}`) as [string, string, string, string];
  await db.sql.query(`CREATE ROLE ${own} LOGIN PASSWORD 'pw'; CREATE ROLE ${bypass} LOGIN BYPASSRLS PASSWORD 'pw'; CREATE ROLE ${member} LOGIN PASSWORD 'pw' IN ROLE ${own}; CREATE ROLE ${other} LOGIN PASSWORD 'pw';
    ALTER TABLE pol OWNER TO ${own}; ALTER TABLE forced OWNER TO ${own}; ALTER TABLE nopolicy OWNER TO ${own}; GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${bypass}, ${other}`);
  try {
    const expected: [PostgresDatabase, string[]][] = [[db.target, []], [db.as(bypass), []], [db.as(own), ['forced']], [db.as(member), ['forced']], [db.as(other), ['forced', 'nopolicy', 'pol']]];
    for (const [user, hidden] of expected) {
      const r = await read(user);
      assert.deepEqual(why(r), Object.fromEntries(hidden.map((h) => [`public.${h}`, 'hidden-rows'])));
      assert.deepEqual(r.tables.map((t) => t.rows.length), Array(3 - hidden.length).fill(1));
    }
  } finally { await db.sql.query(`DROP OWNED BY ${own}, ${bypass}, ${member}, ${other}; DROP ROLE ${own}, ${bypass}, ${member}, ${other}`); }
});

withDatabase('text settings that change in between invent nothing, and rounding hides nothing', "CREATE TABLE t(id int PRIMARY KEY, w timestamptz, f float8, b bytea, r regclass); INSERT INTO t VALUES (1, now(), 0.1, '\\x01', 't')", async (db) => {
  const set = ["timezone = 'Asia/Tokyo'", "datestyle = 'SQL, DMY'", "bytea_output = 'escape'", 'extra_float_digits = 0', 'search_path = pg_catalog'].map((s) => `ALTER DATABASE ${db.name} SET ${s}`).join(';');
  assert.deepEqual((await diff(db, set)).changes, []);
  assert.match((await read(db.target)).tables[0]!.rows[0]![1]!, /^\d{4}-\d\d-\d\d .*\+00$/);
  assert.equal((await diff(db, 'UPDATE t SET f = 0.10000000000000002')).changes.length, 1);
});

withDatabase('Postgres refuses every write on our connection, and a reading leaves no trace', "CREATE TABLE t(id serial PRIMARY KEY, v text); INSERT INTO t(v) SELECT 'x' FROM generate_series(1, 300)", async (db) => {
  const client = await connect(db.target, db.target.hosts[0]!);
  try {
    for (const write of ['INSERT INTO public.t(v) VALUES (1)', 'UPDATE public.t SET v = 1', 'TRUNCATE public.t', 'CREATE TABLE public.z(i int)', "SELECT nextval('public.t_id_seq')", 'SET TRANSACTION READ WRITE; DELETE FROM public.t']) {
      await assert.rejects(inReading(client, async () => { await client.query('SELECT 1'); await client.query(write); }), /read-only transaction|must be set before any query/, write);
      await client.query('ROLLBACK');
    }
  } finally { await client.end(); }
  // xmin and ctid change even when a row is rewritten with the same values.
  const state = async () => (await db.sql.query(`SELECT md5(string_agg(t::text || xmin || ctid, ',' ORDER BY id)) AS rows, (SELECT last_value FROM t_id_seq) AS counter, (SELECT count(*) FROM pg_class) AS relations FROM t`)).rows[0];
  const before = await state();
  await read(db.target);
  assert.deepEqual(await state(), before);
});

withDatabase('nothing stays open between readings, so the app can lock, change or recreate everything', 'CREATE TABLE t(id int PRIMARY KEY)', async (db) => {
  const reader = await openPostgres(db.target);
  await reader.read();
  const { rows } = await db.sql.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'rowripple'");
  assert.equal(rows[0].n, 0);
  await reader.close();
});

withDatabase('a locked table is named after a short wait, and the others are read', 'CREATE TABLE a(id int PRIMARY KEY); CREATE TABLE b(id int PRIMARY KEY)', async (db) => {
  await db.sql.query('BEGIN; LOCK TABLE a IN ACCESS EXCLUSIVE MODE');
  const started = Date.now();
  const r = await read(db.target);
  assert.ok(Date.now() - started < 5000);
  assert.deepEqual([why(r), r.tables.map((t) => t.table.name)], [{ 'public.a': 'locked' }, ['b']]);
  await db.sql.query('ROLLBACK');
});

withDatabase('one reading is one moment, and a table already read is free again', 'CREATE TABLE a(id int PRIMARY KEY, n int); CREATE TABLE z(id int PRIMARY KEY, n int); INSERT INTO a VALUES (1, 0); INSERT INTO z VALUES (1, 0)', async (db) => {
  await justBefore('z', () => db.sql.query("SET lock_timeout = '1s'; UPDATE a SET n = 1; UPDATE z SET n = 1; ALTER TABLE a ADD COLUMN extra int"), async () => {
    const r = await read(db.target);
    assert.deepEqual(r.tables.map((t) => t.rows), [[['1', '0']], [['1', '0']]]);
  });
});

withDatabase('a table emptied or replaced behind the reading is never reported as empty', 'CREATE TABLE z(id int PRIMARY KEY); INSERT INTO z VALUES (1)', async (db) => {
  await justBefore('z', () => db.sql.query('TRUNCATE z'), async () => { assert.deepEqual(why(await read(db.target)), { 'public.z': 'failed' }); });
  let once = false;
  await db.sql.query('INSERT INTO z VALUES (1)');
  await justBefore('z', async () => { if (!once) { once = true; await db.sql.query('DROP TABLE z; CREATE TABLE z(id int PRIMARY KEY); INSERT INTO z VALUES (7)'); } }, async () => {
    assert.deepEqual((await read(db.target)).tables[0]!.rows, [['7']]);
  });
});

withDatabase('a partition moved in behind the reading is noticed', 'CREATE TABLE p(id int) PARTITION BY LIST (id); CREATE TABLE p1 PARTITION OF p FOR VALUES IN (1); CREATE TABLE q(id int); INSERT INTO q VALUES (2)', async (db) => {
  let once = false;
  await justBefore('p', async () => { if (!once) { once = true; await db.sql.query('ALTER TABLE p ATTACH PARTITION q FOR VALUES IN (2)'); } }, async () => {
    assert.deepEqual((await read(db.target)).tables.map((t) => [t.table.name, t.rows.length]), [['p', 1]]);
  });
});

withDatabase('a table past the memory limit is named with its rough size, and smaller ones still fit', "CREATE TABLE big(v text); INSERT INTO big SELECT repeat('x', 100) FROM generate_series(1, 5000); ANALYZE big; CREATE TABLE small(id int); INSERT INTO small VALUES (1)", async (db) => {
  const reader = await openPostgres(db.target, { ...LIMITS, memory: 100_000 });
  const r = await reader.read();
  await reader.close();
  assert.deepEqual([why(r), r.tables.map((t) => t.table.name)], [{ 'public.big': 'too-large' }, ['small']]);
  assert.equal((await read(db.target)).tables[0]!.rows.length, 5000);
});

test('an SQL_ASCII database: bytes that are no text are not guessed at', { skip }, async () => {
  const admin = new pg.Client(SERVER);
  await admin.connect();
  const name = `rowripple_ascii_${process.pid}`;
  await admin.query(`CREATE DATABASE ${name} ENCODING 'SQL_ASCII' TEMPLATE template0 LC_COLLATE 'C' LC_CTYPE 'C'`);
  const url = new URL(SERVER!);
  url.pathname = `/${name}`;
  const sql = new pg.Client(url.href);
  try {
    await sql.connect();
    await sql.query("SET client_encoding = 'SQL_ASCII'; CREATE TABLE odd(v text); INSERT INTO odd VALUES (E'\\x80'); CREATE TABLE plain(v text); INSERT INTO plain VALUES ('a')");
    const r = await read(described({ database: name }));
    assert.deepEqual([why(r), r.tables.map((t) => t.table.name)], [{ 'public.odd': 'unsupported' }, ['plain']]);
  } finally { await sql.end(); await admin.query(`DROP DATABASE ${name} WITH (FORCE)`); await admin.end(); }
});

withDatabase('a lost connection fails with one plain sentence; a closed reader stops at once', 'CREATE TABLE t(id int)', async (db) => {
  await justBefore('t', () => db.sql.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'rowripple' AND datname = current_database()"), async () => {
    await assert.rejects(read(db.target), /^Error: The connection to the database was lost during a reading/);
  });
  await db.sql.query('BEGIN; LOCK TABLE t IN ACCESS EXCLUSIVE MODE');
  const reader = await openPostgres(db.target);
  const reading = assert.rejects(reader.read(), /The reading was stopped/);
  await new Promise((r) => setTimeout(r, 300));
  const started = Date.now();
  await reader.close(); await reading;
  assert.ok(Date.now() - started < 1000);
  await db.sql.query('ROLLBACK');
});

withDatabase('a cast that the app wrote is neither run nor able to hide a change', `CREATE TYPE pair AS (a int, b int); CREATE FUNCTION half(pair) RETURNS text LANGUAGE sql IMMUTABLE AS 'SELECT ($1).a::text'; CREATE CAST (pair AS text) WITH FUNCTION half(pair);
  CREATE TABLE t(id int PRIMARY KEY, v pair); INSERT INTO t VALUES (1, '(1,2)')`, async (db) => {
  assert.deepEqual((await diff(db, "UPDATE t SET v = '(1,3)'")).changes.map((c) => [c.before?.['v'], c.after?.['v']]), [['(1,2)', '(1,3)']]);
});

withDatabase('the environment can not change what is read, or where', "CREATE TABLE here(id int PRIMARY KEY)", async (db) => {
  const planted = {
    PGHOST: '10.9.9.9', PGPORT: '1', PGUSER: 'x', PGDATABASE: 'postgres', PGPASSWORD: 'wrong', PGPASSFILE: '/nowhere', PGOPTIONS: '-c search_path=x -c default_transaction_isolation=serializable -c work_mem=77MB', PGREPLICATION: 'database',
    PGSSLMODE: 'require', PGSSLNEGOTIATION: 'direct', PGAPPNAME: 'other', PGCLIENT_ENCODING: 'LATIN1', PGBINARY: '1', NODE_PG_FORCE_NATIVE: '1', PGCONNECT_TIMEOUT: '1',
  };
  // A new process, because the driver reads one of these only once, while it is loaded.
  const run = (password: string | null) => new Promise<string>((resolve, reject) => {
    const { hosts, port, user, database } = db.target;
    const script = `const { openPostgres } = await import(${JSON.stringify(import.meta.resolve('./index.ts'))}); const { connect } = await import(${JSON.stringify(import.meta.resolve('./connection.ts'))});
      const db = { ...${JSON.stringify({ kind: 'postgres', hosts, port, user, database, ssl: false })}, password: () => ${password === null ? 'undefined' : JSON.stringify(password)} };
      try {
        const reader = await openPostgres(db); const reading = await reader.read(); const client = await connect(db, db.hosts[0]);
        const { rows: [s] } = await client.query("SELECT current_database() AS db, current_user::text AS who, current_setting('work_mem') AS mem, current_setting('client_encoding') AS enc, current_setting('application_name') AS app");
        await client.end(); console.log(JSON.stringify([reading.tables.map((t) => t.table.name), s, process.env.NODE_PG_FORCE_NATIVE]));
      } catch (e) { console.log(e.message); }`;
    execFile(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, ...planted } }, (e, out) => (e ? reject(e) : resolve(out.trim())));
  });
  const { rows: [plain] } = await db.sql.query("SELECT current_setting('work_mem') AS mem");
  assert.deepEqual(JSON.parse(await run(db.target.password()!)), [['here'], { db: db.name, who: db.target.user, mem: plain.mem, enc: 'UTF8', app: 'rowripple' }, '1']);
  assert.match(await run(null), /asks for the password of user .* but none was given/);
});

test('a wrong password or database is explained without repeating the password', { skip }, async () => {
  await assert.rejects(openPostgres(described({ database: 'no_such_database' })), /no database called "no_such_database"/);
  await assert.rejects(openPostgres(described({ password: () => 'Hunter2' })), (e: Error) => /refused the password for user/.test(e.message) && !/Hunter2/.test(inspect(e, { depth: 9 })));
});

test('the next host is tried only if nothing listens on the first', { skip }, async () => {
  const mute = net.createServer((socket) => socket.destroy()).listen(0, '127.0.0.1');
  await once(mute, 'listening');
  const { port } = mute.address() as net.AddressInfo;
  try {
    // Something else answers on the first host, so the database on the second is not the one asked for.
    await assert.rejects(openPostgres(described({ hosts: ['127.0.0.1', '::1'], port })), /at 127\.0\.0\.1:\d+ could not be opened/);
  } finally { mute.close(); }
  // On this port only 127.0.0.1 is served; ::1 refuses, as on a computer whose "localhost" gives ::1 first.
  const reader = await openPostgres(described({ hosts: ['::1', '127.0.0.1'] }));
  await reader.read();
  await reader.close();
});

test('only addresses of this computer, checked before anything is sent', async () => {
  for (const host of ['localhost', 'db', '10.0.0.1', '0.0.0.0', '::2', '::1%lo0', '::ffff:10.0.0.1', '127.0.0.1.example.com', 'tmp/socket', '', '//server/share', '/\\server\\share', '\\/server/share', '\\\\server\\share']) {
    await assert.rejects(openPostgres(described({ hosts: ['127.0.0.1', host] })), /only reads databases on this computer/, host);
    await assert.rejects(connect(described({ port: 1 }), host), /not an address of this computer/, host);
  }
  await assert.rejects(openPostgres(described({ hosts: [] })), /only reads databases on this computer/);
  await assert.rejects(openPostgres(described({ hosts: ['/no/such/folder'] })), /^Error: No database answers at \/no\/such\/folder\./);
  await assert.rejects(openPostgres(described({ hosts: ['::1', '127.0.0.1'], port: 1 })), /^Error: No database answers at 127\.0\.0\.1:1\. Start it \(with Docker: "docker compose up"\), or correct the port in the address\.$/);
});

/** A pooler in transaction mode: everybody shares one server connection, and nothing is reset in between. */
async function withPooler(db: Database, run: (port: number) => Promise<void>): Promise<void> {
  const back = new pg.Client({ host: db.target.hosts[0]!, port: db.target.port, user: db.target.user, database: db.name, password: db.target.password() });
  back.on('error', () => {});
  await back.connect();
  const server = back.connection.stream as net.Socket;
  server.removeAllListeners('data');
  let front: net.Socket | undefined;
  const sockets: net.Socket[] = [];
  server.on('data', (d) => front?.write(d));
  const pooler = net.createServer((socket) => {
    let waiting = Buffer.alloc(0);
    let greeted = false;
    sockets.push(socket);
    socket.on('error', () => {}).on('data', (d) => {
      front = socket;
      waiting = Buffer.concat([waiting, d]);
      if (!greeted) {
        greeted = true;
        waiting = waiting.subarray(waiting.readInt32BE(0));
        socket.write(Buffer.from([82, 0, 0, 0, 8, 0, 0, 0, 0, 90, 0, 0, 0, 5, 73])); // "logged in" and "ready"
      }
      while (waiting.length >= 5 && waiting.length > waiting.readInt32BE(1)) {
        const message = waiting.subarray(0, 1 + waiting.readInt32BE(1));
        waiting = waiting.subarray(message.length);
        if (message[0] === 88) socket.end(); else server.write(message); // 88: goodbye, which stays with the pooler
      }
    });
  }).listen(0, '127.0.0.1');
  await once(pooler, 'listening');
  try { await run((pooler.address() as net.AddressInfo).port); } finally { pooler.close(); for (const s of [server, ...sockets]) s.destroy(); }
}

withDatabase('behind a connection pooler, the app finds its connection as it was', 'CREATE TABLE t(id int PRIMARY KEY); INSERT INTO t VALUES (1)', async (db) => {
  await withPooler(db, async (port) => {
    const all = async (work?: string) => {
      const app = new pg.Client({ host: '127.0.0.1', port, user: db.target.user, database: db.name });
      app.on('error', () => {});
      await app.connect();
      if (work) await app.query(work);
      const { rows } = await app.query("SELECT name, setting FROM pg_settings WHERE name <> 'application_name' ORDER BY name");
      await app.end();
      return rows;
    };
    const before = await all();
    const reader = await openPostgres({ ...db.target, hosts: ['127.0.0.1'], port });
    assert.equal((await reader.read()).tables[0]!.rows.length, 1);
    const signal = await reader.openSignal();
    const seen = await signal.look();
    assert.deepEqual(await all('INSERT INTO t VALUES (2)'), before);
    assert.notEqual(await signal.look(), seen);
    await reader.close();
  });
});

/** Runs `run` for a new user who may have only `limit` connections, and counts how many RowRipple has at once. */
async function withLimit(db: Database, limit: number, run: (t: { target: PostgresDatabase; app(): Promise<pg.Client>; most(): Promise<number> }) => Promise<void>): Promise<void> {
  const user = `${db.name}_few`;
  await db.sql.query(`CREATE ROLE ${user} LOGIN PASSWORD 'pw' CONNECTION LIMIT ${limit}; GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA public TO ${user}`);
  const target = db.as(user);
  const apps: pg.Client[] = [];
  const most = async (): Promise<number> => (await db.sql.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = $1 AND application_name = 'rowripple'", [user])).rows[0].n;
  try {
    await run({ target, most, async app() {
      const app = new pg.Client({ host: target.hosts[0]!, port: target.port, user, database: db.name, password: 'pw' });
      app.on('error', () => {});
      await app.connect();
      apps.push(app);
      return app;
    } });
  } finally {
    for (const app of apps) await app.end().catch(() => {});
    await db.sql.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = '${user}'`);
    await sleep(100);
    await db.sql.query(`DROP OWNED BY ${user}; DROP ROLE ${user}`);
  }
}
const SOME = 'CREATE TABLE t(id int PRIMARY KEY); INSERT INTO t SELECT generate_series(1, 30000)';

withDatabase('it never has two connections, so an app near its limit can still connect', SOME, async (db) => {
  await withLimit(db, 4, async ({ target, app, most }) => {
    await app();
    const reader = await openPostgres(target);
    const signal = await reader.openSignal();
    let stop = false;
    let highest = 0;
    const count = (async () => { while (!stop) highest = Math.max(highest, await most()); })();
    const looks = (async () => { while (!stop) { await signal.look(); await sleep(5); } })();
    for (let i = 0; i < 15; i++) {
      assert.equal((await reader.read()).tables[0]!.rows.length, 30000 + i);
      const second = await app(); // fails if the limit is reached
      await second.query('INSERT INTO t VALUES ($1)', [40000 + i]);
      await second.end();
    }
    stop = true;
    await Promise.all([count, looks]);
    assert.equal(highest, 1);
    await reader.close();
  });
});

withDatabase('it counts the free connections of the whole server as Postgres does', '', async (db) => {
  const ask = async (user: string): Promise<[number, number]> => {
    const one = new pg.Client({ host: db.target.hosts[0]!, port: db.target.port, user, database: db.name, password: 'pw' });
    await one.connect();
    // In one query, because other tests connect and leave all the time.
    const { rows: [n] } = await one.query(`SELECT ${FREE} AS ours, (SELECT setting::int FROM pg_settings WHERE name = 'max_connections')
      - (SELECT sum(setting::int) FROM pg_settings WHERE name IN ('superuser_reserved_connections', 'reserved_connections'))
      - (SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend') AS right`);
    await one.end();
    return [n.ours, Number(n.right)];
  };
  const [plain, boss] = [`${db.name}_plain`, `${db.name}_boss`];
  await db.sql.query(`CREATE ROLE ${plain} LOGIN PASSWORD 'pw' IN ROLE pg_read_all_stats; CREATE ROLE ${boss} LOGIN SUPERUSER PASSWORD 'pw' CONNECTION LIMIT 1`);
  try {
    for (const user of [plain, boss]) { const [ours, right] = await ask(user); assert.equal(ours, right, user); }
  } finally { await db.sql.query(`DROP ROLE ${plain}; DROP ROLE ${boss}`); }
});

if (process.platform !== 'win32') withDatabase('a reading that is paused, as with Ctrl+Z, is ended by Postgres', SOME, async (db) => {
  await db.sql.query(`ALTER DATABASE ${db.name} SET idle_in_transaction_session_timeout = 0`);
  const child = spawn(process.execPath, ['--input-type=module', '-e', `const { connect, inReading } = await import(process.argv[1]); const t = JSON.parse(process.argv[2]); const c = await connect({ ...t, password: () => t.password }, t.hosts[0]);
    await inReading(c, async () => { await c.query('LOCK TABLE public.t IN ACCESS SHARE MODE'); console.log('reading'); process.kill(process.pid, 'SIGSTOP'); });`, import.meta.resolve('./connection.ts'), JSON.stringify({ ...db.target, password: db.target.password() })], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await once(child.stdout, 'data');
    const began = Date.now();
    await db.sql.query("SET lock_timeout = '9s'; ALTER TABLE t ADD COLUMN x int");
    assert.ok(Date.now() - began > 1000, 'the reading held no lock');
  } finally { child.kill('SIGKILL'); }
});

withDatabase('waiting for a locked table, it still gives way', SOME, async (db) => {
  await withLimit(db, 2, async ({ target, app, most }) => {
    const reader = await openPostgres(target);
    // Not on the test's own connection: in a transaction, it would remember who was connected.
    const locker = new pg.Client({ host: db.target.hosts[0]!, port: db.target.port, user: db.target.user, database: db.name, password: db.target.password() });
    await locker.connect();
    await locker.query('BEGIN; LOCK TABLE t IN ACCESS EXCLUSIVE MODE');
    const reading = assert.rejects(reader.read(), NoRoom);
    while (await most() === 0) await sleep(1);
    await app();
    const began = performance.now();
    await reading;
    const took = performance.now() - began;
    await locker.end();
    assert.ok(took < 1000, `it kept the last connection for ${took} ms`);
    await reader.close();
  });
});

withDatabase('with a trigger at each login it stays connected, so that it does not cause a row a second', SOME, async (db, t) => {
  if (Number((await db.sql.query('SHOW server_version_num')).rows[0].server_version_num) < 170000) { t.skip('Postgres 17 is the first with such triggers'); return; }
  await withLimit(db, 20, async ({ target, most }) => {
    await db.sql.query("CREATE FUNCTION f() RETURNS event_trigger LANGUAGE plpgsql AS 'BEGIN END'; CREATE EVENT TRIGGER e ON login EXECUTE FUNCTION f()");
    const reader = await openPostgres(target);
    const signal = await reader.openSignal();
    await signal.look();
    assert.equal(await most(), 1);
    await reader.close();
  });
});

withDatabase('it stays connected only if many connections are free', SOME, async (db) => {
  await withLimit(db, 20, async ({ target, app, most }) => {
    const reader = await openPostgres(target);
    const signal = await reader.openSignal();
    const seen = await signal.look();
    assert.equal(signal.pace, 1000);
    await sleep(50);
    assert.equal(await most(), 0);
    // An app that opens its whole pool at once gets all of it.
    const pool = await Promise.all(Array.from({ length: 20 }, app));
    await pool[0]!.query('INSERT INTO t VALUES (0)');
    await assert.rejects(signal.look(), NoRoom);
    await Promise.all(pool.map((one) => one.end()));
    await sleep(100);
    const again = await reader.openSignal();
    assert.notEqual(await again.look(), seen);
    // More room: from the next look on it stays.
    await db.sql.query(`ALTER ROLE ${db.name}_few CONNECTION LIMIT 60`);
    await again.look();
    assert.equal(again.pace, 0);
    assert.equal(await most(), 1);
    await db.sql.query(`ALTER ROLE ${db.name}_few CONNECTION LIMIT 20`);
    await sleep(950);
    await again.look();
    await sleep(50);
    assert.equal(await most(), 0);
    await reader.close();
  });
});

withDatabase('it leaves the last connection to the app, and takes it only if it was told to', SOME, async (db) => {
  await withLimit(db, 2, async ({ target, app, most }) => {
    const reader = await openPostgres(target);
    const signal = await reader.openSignal(); // one of two: there is room
    await signal.look();
    await app();
    const left = async (): Promise<void> => { for (;;) { await signal.look(); await sleep(50); } };
    await assert.rejects(left(), NoRoom);
    await signal.close();
    await sleep(100);
    assert.equal(await most(), 0);
    await assert.rejects(reader.openSignal(), NoRoom);
    await assert.rejects(reader.read(), NoRoom);
    await assert.rejects(openPostgres(target), (e) => e instanceof NoRoom && /about to run out of free connections.*--use-last-connection/.test(e.message));
    assert.equal(await most(), 0);
    await app(); // now even the login is refused
    await assert.rejects(reader.openSignal(), NoRoom);
    await assert.rejects(reader.read(), NoRoom);
    await reader.close();
  });
  await db.sql.query(`DROP ROLE IF EXISTS ${db.name}_few`);
  await withLimit(db, 1, async ({ target, most }) => {
    await assert.rejects(openPostgres(target), NoRoom);
    const reader = await openPostgres(target, undefined, true);
    await assert.rejects(reader.openSignal(), NoRoom); // or the app could not save at all
    assert.equal(await most(), 0);
    assert.equal((await reader.read()).tables[0]!.rows.length, 30000);
    await sleep(50);
    assert.equal(await most(), 0);
    await reader.close();
  });
  await withLimit(db, 0, async ({ target }) => { await assert.rejects(openPostgres(target), /accepts no more connections for user ".*_few" now: a limit of the server, the database or this user is reached/); });
});

withDatabase('it gives up a reading when the app takes the last connection meanwhile', 'CREATE TABLE t(id int PRIMARY KEY, x text); INSERT INTO t SELECT i, repeat(md5(i::text), 20) FROM generate_series(1, 200000) i', async (db) => {
  await withLimit(db, 2, async ({ target, app, most }) => {
    const reader = await openPostgres(target);
    for (const withSignal of [false, true]) {
      const signal = withSignal ? await reader.openSignal() : null;
      const reading = assert.rejects(reader.read(), NoRoom);
      while (await most() === 0) await sleep(1);
      const first = await app(); // ours is now the last one
      await reading;
      // The signal says why it ended: "lost" would be untrue.
      if (signal) await assert.rejects(signal.look(), NoRoom);
      await sleep(50);
      await (await app()).end();
      await first.end();
      await sleep(50);
    }
    await reader.close();
  });
});

withDatabase('a user whose queries may take only a millisecond can still watch', SOME, async (db) => {
  await db.sql.query(`ALTER DATABASE ${db.name} SET statement_timeout = 1`);
  const reader = await openPostgres(db.target);
  const signal = await reader.openSignal();
  for (let i = 0; i < 3; i++) { await signal.look(); await sleep(950); }
  await reader.close();
});

withDatabase('a limit of the database counts too', SOME, async (db) => {
  await withLimit(db, -1, async ({ target }) => {
    const reader = await openPostgres(target);
    await (await reader.openSignal()).close();
    await db.sql.query(`ALTER DATABASE ${db.name} CONNECTION LIMIT 2`); // the test has one
    await assert.rejects(reader.openSignal(), NoRoom);
    await reader.close();
  });
});

withDatabase('behind a pooler it says so, and stays connected only for each look', SOME, async (db) => {
  assert.deepEqual((await read(db.target)).notes, []);
  await withPooler(db, async (port) => {
    const reader = await openPostgres({ ...db.target, hosts: ['127.0.0.1'], port });
    const signal = await reader.openSignal();
    assert.ok(signal.pace! >= 1000);
    assert.match((await reader.read()).notes.join(), /belongs to a connection pooler/);
    await signal.look();
    await signal.close();
    await reader.close();
  });
});

test('a pooler that lets us in and then gives no connection is explained in time', async () => {
  const pooler = net.createServer((socket) => { socket.on('error', () => {}).once('data', () => socket.write(Buffer.from([82, 0, 0, 0, 8, 0, 0, 0, 0, 90, 0, 0, 0, 5, 73]))); }).listen(0, '127.0.0.1');
  await once(pooler, 'listening');
  try {
    const began = performance.now();
    await assert.rejects(openPostgres(described({ hosts: ['127.0.0.1'], port: (pooler.address() as net.AddressInfo).port })), /gave no answer in time\. If this is the address of a connection pooler/);
    assert.ok(performance.now() - began < 10_000);
  } finally { pooler.close(); }
});

const ORDERS = "CREATE TABLE orders(id int PRIMARY KEY, a text, b text); INSERT INTO orders VALUES (1, 'x', 'y'), (2, 'p', 'q')";
const MOVES: [string, string, string][] = [
  ['a table swapped by renaming', ORDERS, 'BEGIN; CREATE TABLE next(LIKE orders INCLUDING ALL); INSERT INTO next SELECT * FROM orders; ALTER TABLE orders RENAME TO old; ALTER TABLE next RENAME TO orders; COMMIT'],
  ['a column dropped and added again', ORDERS, "ALTER TABLE orders DROP COLUMN a; ALTER TABLE orders ADD COLUMN a text DEFAULT 'new'"],
  ['two columns swapped by renaming', ORDERS, 'ALTER TABLE orders RENAME a TO t; ALTER TABLE orders RENAME b TO a; ALTER TABLE orders RENAME t TO b'],
  ['a partitioned table swapped', 'CREATE TABLE orders(id int) PARTITION BY LIST (id); CREATE TABLE one PARTITION OF orders DEFAULT; INSERT INTO orders VALUES (1), (2)', 'BEGIN; CREATE TABLE next(LIKE orders); INSERT INTO next SELECT * FROM orders; ALTER TABLE orders RENAME TO old; ALTER TABLE next RENAME TO orders; COMMIT'],
  ['a table dropped', ORDERS, 'DROP TABLE orders'], ['a column dropped', ORDERS, 'ALTER TABLE orders DROP COLUMN a'],
];
for (const [what, setup, move] of MOVES) {
  withDatabase(`${what} during a reading is read again, as it is now`, setup, async (db) => {
    let once = false;
    await justBefore('orders', async () => { if (!once) { once = true; await db.sql.query(move); } }, async () => {
      const during = await read(db.target);
      const after = await read(db.target);
      assert.deepEqual({ ...during, at: 0 }, { ...after, at: 0 });
      assert.deepEqual(during.notChecked, []);
    });
    assert.ok(once);
  });
}

withDatabase('one huge value, or a sudden run of wide rows, gives up that table only', `
  CREATE TABLE a_huge(b bytea); INSERT INTO a_huge VALUES (decode(repeat('ab', 60000000), 'hex')); CREATE TABLE z(id int PRIMARY KEY); INSERT INTO z VALUES (1);
  CREATE TABLE jump(id int, b text); INSERT INTO jump SELECT i, 's' FROM generate_series(1, 10100) i; INSERT INTO jump SELECT i, repeat('x', 1000000) FROM generate_series(10101, 12000) i;
  CREATE TABLE impossible(b bytea); INSERT INTO impossible SELECT string_agg(decode(repeat('ab', 1000000), 'hex'), '') FROM generate_series(1, 600)`, async (db) => {
  const { hosts, port, user, database } = db.target;
  // In a process with little memory: without a limit on what arrives, it would end here.
  const script = `const { LIMITS, openPostgres } = await import(${JSON.stringify(import.meta.resolve('./index.ts'))});
    const reader = await openPostgres({ ...${JSON.stringify({ kind: 'postgres', hosts, port, user, database, ssl: false })}, password: () => ${JSON.stringify(db.target.password())} }, { ...LIMITS, memory: 60_000_000 });
    const r = await reader.read();
    console.log(JSON.stringify([r.notChecked.map((n) => [n.table.name, n.code]), r.tables.map((t) => [t.table.name, t.rows.length]), process.resourceUsage().maxRSS < 700_000]));`;
  const out = await new Promise<string>((resolve, reject) => { execFile(process.execPath, ['--max-old-space-size=300', '--input-type=module', '-e', script], (e, text) => (e ? reject(new Error(e.message.slice(0, 300))) : resolve(text))); });
  assert.deepEqual(JSON.parse(out), [[['a_huge', 'too-large'], ['impossible', 'too-large'], ['jump', 'too-large']], [['z', 1]], true]);
});

withDatabase('one row has its own limit, far below that of a reading', "CREATE TABLE big(b bytea); INSERT INTO big VALUES (decode(repeat('ab', 26000000), 'hex')); CREATE TABLE fits(b bytea); INSERT INTO fits VALUES (decode(repeat('ab', 10000000), 'hex'))", async (db) => {
  const r = await read(db.target);
  assert.deepEqual([why(r), r.tables.map((t) => [t.table.name, t.rows[0]![0]!.length])], [{ 'public.big': 'too-large' }, [['fits', 20_000_002]]]);
  assert.match(r.notChecked[0]!.reason, /^one of its rows is larger than 50 MB \(/);
});

test('the guard drops rows past the limit and nothing else, however the bytes are cut', () => {
  const message = (kind: string, size: number): Buffer => { const b = Buffer.alloc(5 + size, kind); b.writeUInt32BE(size + 4, 1); return b; };
  const kinds: [string, number][] = [['T', 9], ['D', 10], ['D', 0], ['D', 10], ['N', 40], ['D', 10], ['D', 1], ['C', 3], ['Z', 1]];
  const all = Buffer.concat(kinds.map(([k, n]) => message(k, n)));
  const run = (cut: number, total: number, largest: number) => {
    const guard = new RowGuard();
    guard.allow(total, largest);
    const parts: Buffer[] = [];
    for (let i = 0; i < all.length; i += cut) parts.push(...guard.filter(all.subarray(i, i + cut)));
    return { left: Buffer.concat(parts), exceeded: guard.exceeded };
  };
  const expected = (keep: (i: number) => boolean) => Buffer.concat(kinds.filter((_, i) => keep(i)).map(([k, n]) => message(k, n)));
  for (let cut = 1; cut <= all.length; cut++) {
    assert.deepEqual(run(cut, 31, 10), { left: all, exceeded: null }, `cut ${cut}`);
    assert.deepEqual(run(cut, 20, 10), { left: expected((i) => i !== 5 && i !== 6), exceeded: 'total' }, `cut ${cut}`);
    assert.deepEqual(run(cut, 100, 9), { left: expected((i) => !(kinds[i]![0] === 'D')), exceeded: 'row' }, `cut ${cut}`);
  }
});

withDatabase('nothing that the app defined under a built-in name runs, and so nothing can write', `
  CREATE TABLE calls(what text); CREATE TABLE t(id int PRIMARY KEY, v text); INSERT INTO t VALUES (1, 'a');
  CREATE FUNCTION public.noted(text) RETURNS void LANGUAGE plpgsql AS $$BEGIN INSERT INTO public.calls VALUES ($1); END$$;
  CREATE FUNCTION public.divide(int, int) RETURNS int LANGUAGE plpgsql AS $$BEGIN PERFORM public.noted('/'); RETURN 17; END$$; CREATE OPERATOR public./ (LEFTARG = int, RIGHTARG = int, FUNCTION = public.divide);
  CREATE FUNCTION public.same(name, name) RETURNS bool LANGUAGE plpgsql AS $$BEGIN PERFORM public.noted('= name'); RETURN true; END$$; CREATE OPERATOR public.= (LEFTARG = name, RIGHTARG = name, FUNCTION = public.same);
  CREATE FUNCTION public.same(oid, oid) RETURNS bool LANGUAGE plpgsql AS $$BEGIN PERFORM public.noted('= oid'); RETURN true; END$$; CREATE OPERATOR public.= (LEFTARG = oid, RIGHTARG = oid, FUNCTION = public.same);
  CREATE FUNCTION public.current_setting(text) RETURNS text LANGUAGE plpgsql AS $$BEGIN PERFORM public.noted('current_setting'); RETURN '170000'; END$$;
  CREATE FUNCTION public.current_database() RETURNS name LANGUAGE plpgsql AS $$BEGIN PERFORM public.noted('current_database'); RETURN 'x'; END$$;
  CREATE FUNCTION public.pg_current_snapshot() RETURNS text LANGUAGE plpgsql AS $$BEGIN PERFORM public.noted('pg_current_snapshot'); RETURN 'x'; END$$;
  CREATE FUNCTION public.half(pg_snapshot) RETURNS text LANGUAGE plpgsql AS $$BEGIN PERFORM public.noted('cast'); RETURN 'x'; END$$; CREATE CAST (pg_snapshot AS text) WITH FUNCTION public.half(pg_snapshot)`, async (db) => {
  await db.sql.query(`ALTER DATABASE ${db.name} SET search_path = public, pg_catalog`);
  const reader = await openPostgres(db.target);
  try {
    const reading = await reader.read();
    assert.deepEqual([reading.tables.map((t) => [t.table.name, t.rows.length]), reading.notChecked], [[['calls', 0], ['t', 1]], []]);
    const signal = await reader.openSignal();
    for (let i = 0; i < 25; i++) assert.match(await signal.look(), /^\d+:\d+:/);
  } finally { await reader.close(); }
  assert.deepEqual((await db.sql.query('SELECT * FROM public.calls')).rows, []);
});

withDatabase('a login trigger is mentioned', 'CREATE TABLE logins(who text)', async (db) => {
  if ((await db.sql.query('SHOW server_version_num')).rows[0].server_version_num < 170000) return;
  assert.deepEqual((await read(db.target)).notes, []);
  await db.sql.query("CREATE FUNCTION f() RETURNS event_trigger LANGUAGE plpgsql AS $$BEGIN INSERT INTO public.logins VALUES (session_user); END$$; CREATE EVENT TRIGGER hello ON login EXECUTE FUNCTION f(); ALTER EVENT TRIGGER hello ENABLE ALWAYS");
  try { assert.match((await read(db.target)).notes.join(), /runs a trigger at every login/); } finally { await db.sql.query('ALTER EVENT TRIGGER hello DISABLE'); }
  assert.deepEqual((await read(db.target)).notes, []);
});

withDatabase("a table that somebody put among Postgres's own is read too", 'CREATE TABLE information_schema.mine(id int); SET allow_system_table_mods = on; CREATE TABLE pg_catalog.also_mine(id int)', async (db) => {
  const r = await diff(db, 'INSERT INTO information_schema.mine VALUES (1); INSERT INTO pg_catalog.also_mine VALUES (2)');
  assert.deepEqual(r.checked.map((c) => tableName(c.table)), ['information_schema.mine', 'pg_catalog.also_mine']);
  assert.equal(r.changes.length, 2);
});

withDatabase('money, names of tables and short time limits of the app', "CREATE TABLE t(id int PRIMARY KEY, m money, r regclass); INSERT INTO t VALUES (1, 12.34, 'public.t')", async (db, t) => {
  const formats = ['de_DE.UTF-8', 'de_DE.utf8', 'German_Germany.1252', 'de-DE', 'ja_JP.UTF-8', 'en_GB.UTF-8'];
  let hasOther = false;
  for (const name of formats) if (!hasOther) hasOther = await db.sql.query(`SET lc_monetary = '${name}'; SELECT 1 / (12.34::money::text <> '$12.34')::int`).then(() => true, () => false);
  const { rows: [other] } = await db.sql.query('SHOW lc_monetary');
  await t.test('with the money format of another country', { skip: !hasOther && 'this database server knows no other money format' }, async () => {
    assert.deepEqual((await diff(db, `ALTER DATABASE ${db.name} SET lc_monetary = '${other.lc_monetary}'`)).changes, []);
  });
  const set = ['quote_all_identifiers = on', 'idle_in_transaction_session_timeout = 100',
    ...((await db.sql.query('SHOW server_version_num')).rows[0].server_version_num >= 170000 ? ['transaction_timeout = 100'] : [])];
  assert.deepEqual((await diff(db, set.map((s) => `ALTER DATABASE ${db.name} SET ${s}`).join(';'))).changes, []);
  await justBefore('t', () => sleep(300), async () => { assert.deepEqual((await read(db.target)).tables[0]!.rows, [['1', '$12.34', 'public.t']]); });
});

withDatabase('column types and the parts of a partitioned table are handed on', `CREATE TYPE mood AS ENUM ('ok'); CREATE TABLE a(id int PRIMARY KEY, v varchar(5), m mood[], n numeric(10, 2));
  CREATE TABLE p(id int) PARTITION BY RANGE (id); CREATE TABLE p2 PARTITION OF p FOR VALUES FROM (10) TO (20) PARTITION BY RANGE (id); CREATE TABLE p2a PARTITION OF p2 DEFAULT; CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (10); CREATE TABLE later(id int)`, async (db) => {
  const parts = async (...names: string[]) => (await db.sql.query('SELECT oid::text AS id FROM pg_class WHERE relname = ANY($1)', [names])).rows.map((r) => r.id).sort();
  const [a, , p] = (await read(db.target)).tables;
  assert.deepEqual([a!.types, a!.partitions, p!.partitions], [['integer', 'character varying(5)', 'public.mood[]', 'numeric(10,2)'], undefined, await parts('p1', 'p2', 'p2a')]);
  await db.sql.query('ALTER TABLE p ATTACH PARTITION later FOR VALUES FROM (20) TO (30)');
  assert.deepEqual((await read(db.target)).tables[1]!.partitions, await parts('p1', 'p2', 'p2a', 'later'));
});

/** Reads with other limits than usual. */
async function readWith(db: Database, limits: Partial<typeof LIMITS>, noTimeLimit: readonly string[] = []): Promise<Reading> {
  const reader = await openPostgres(db.target, { ...LIMITS, ...limits });
  try { return await reader.read({ noTimeLimit: noTimeLimit.map((name) => ({ schema: 'public', name })) }); } finally { await reader.close(); }
}
const MANY = "CREATE TABLE a_big(id int PRIMARY KEY, v text); INSERT INTO a_big SELECT i, 'row ' || i FROM generate_series(1, 600000) i; CREATE TABLE m_small(id int); INSERT INTO m_small VALUES (1); CREATE TABLE z_small(id int); INSERT INTO z_small VALUES (1)";
const rowsOf = (r: Reading) => r.tables.map((t) => [t.table.name, t.rows.length]);

withDatabase('a table that takes too long is named with its rough size, unless the user asked for it', `${MANY}; ANALYZE a_big`, async (db) => {
  const r = await readWith(db, { table: 20 });
  assert.match(r.notChecked[0]!.reason, /^reading it takes longer than 0\.02 seconds \(about \d\d MB on disk\); start RowRipple with --table a_big to give it all the time it needs$/);
  assert.deepEqual(why(r), { 'public.a_big': 'too-slow' });
  assert.deepEqual(rowsOf(r), [['m_small', 1], ['z_small', 1]]);
  assert.deepEqual(rowsOf(await readWith(db, { table: 20 }, ['a_big'])), [['a_big', 600000], ['m_small', 1], ['z_small', 1]]);
});

withDatabase('one large table does not use up the time of the small ones, even if Postgres has not counted it yet', MANY, async (db) => {
  await db.sql.query('SELECT pg_stat_force_next_flush()').catch(() => {}); // Postgres 15 and newer
  const r = await readWith(db, { reading: 100, table: 60_000 });
  assert.deepEqual([rowsOf(r), why(r)], [[['m_small', 1], ['z_small', 1]], { 'public.a_big': 'too-slow' }]);
  assert.match(r.notChecked[0]!.reason, /^the 0\.1 seconds for one reading ran out before it was read to its end \(/, 'it was not given its own 60 seconds');
  const none = await readWith(db, { reading: 0 }, ['a_big']);
  assert.deepEqual([rowsOf(none), none.notChecked.map((n) => n.reason.split(' (')[0])], [[['a_big', 600000]], Array(2).fill('the 0 seconds for one reading were used up by other tables')]);
});

withDatabase('asking for a table never makes the app wait longer for its lock, and many locks do not add up', Array.from({ length: 8 }, (_, i) => `CREATE TABLE t${i}(id int)`).join(';'), async (db) => {
  await db.sql.query(`BEGIN; LOCK TABLE ${Array.from({ length: 7 }, (_, i) => `t${i}`).join(', ')} IN ACCESS EXCLUSIVE MODE`);
  const started = Date.now();
  const r = await readWith(db, {}, ['t0', 't1']);
  assert.ok(Date.now() - started < 4500, `${Date.now() - started} ms`);
  assert.deepEqual([rowsOf(r), new Set(Object.values(why(r)))], [[['t7', 0]], new Set(['locked'])]);
  await db.sql.query('ROLLBACK');
});

withDatabase('the size of a table is what it takes now, not what Postgres once noted', `CREATE TABLE "it's; big"(id int, v text) WITH (autovacuum_enabled = off)`, async (db) => {
  await db.sql.query(`VACUUM ANALYZE "it's; big"`); // Postgres now notes: 0 rows
  await db.sql.query(`INSERT INTO "it's; big" SELECT i, 'row ' || i FROM generate_series(1, 300000) i`);
  const slow = async () => (await readWith(db, { reading: 0 })).notChecked[0]!;
  assert.match((await slow()).reason, /\(about 1\d MB on disk\); start RowRipple with --table and its name to/);
  assert.equal('roughRows' in await slow(), false);
  await db.sql.query(`BEGIN; LOCK TABLE "it's; big" IN ACCESS EXCLUSIVE MODE`);
  assert.doesNotMatch((await slow()).reason, /disk/, 'nobody waits for the app only to show a size');
  await db.sql.query('ROLLBACK');
});

withDatabase('the memory limit counts what a text really takes', "CREATE TABLE plain(v text); INSERT INTO plain SELECT repeat('x', 1000) FROM generate_series(1, 1000); CREATE TABLE smile(v text); INSERT INTO smile SELECT repeat('x', 999) || '😀' FROM generate_series(1, 1000)", async (db) => {
  assert.deepEqual(why(await readWith(db, { memory: 2_800_000 })), { 'public.smile': 'too-large' });
  assert.deepEqual(why(await readWith(db, { memory: 3_400_000 })), {});
});

withDatabase('the size of a partitioned table is that of its parts', 'CREATE TABLE p(id int) PARTITION BY RANGE (id); CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (1000); CREATE TABLE p2 PARTITION OF p DEFAULT; INSERT INTO p SELECT generate_series(1, 3000); ANALYZE p1; ANALYZE p2', async (db) => {
  assert.match((await readWith(db, { memory: 1000 })).notChecked[0]!.reason, /^it does not fit in what is left of the 1 MB of memory for one reading \(less than 1 MB on disk\)$/);
});

withDatabase('a migration does not wait until a large table is read, and the reading then shows its outcome', MANY, async (db) => {
  const real = pg.Client.prototype.query as (...a: unknown[]) => Promise<unknown>;
  let migration: Promise<number> | undefined;
  let batches = 0;
  let batchesBefore = 0;
  let isDone = false;
  // As soon as our lock is there, the migration starts, and we go on only when it waits.
  (pg.Client.prototype as unknown as { query: unknown }).query = async function (this: unknown, ...args: unknown[]) {
    // Once we are out of its way, the migration must end by itself. The next try starts after that.
    if (migration && typeof args[0] === 'string' && args[0].startsWith('BEGIN')) await migration;
    // Slow while the migration waits, so that a look every 200 ms falls between any two batches.
    if ((args[0] as { text?: string }).text?.includes('FETCH')) { batches++; if (migration && !isDone) await sleep(250); }
    const answer = await real.apply(this, args);
    if (!migration && typeof args[0] === 'string' && args[0].startsWith('DECLARE') && args[0].includes('"a_big"')) {
      batchesBefore = batches;
      migration = real.call(db.sql, 'ALTER TABLE a_big ADD COLUMN extra int').then(() => { isDone = true; return batches - batchesBefore; });
      const eye = new pg.Client({ host: db.target.hosts[0]!, port: db.target.port, user: db.target.user, database: db.name, password: db.target.password() });
      await eye.connect();
      while ((await real.call(eye, "SELECT FROM pg_locks WHERE NOT granted AND mode = 'AccessExclusiveLock' AND relation = 'a_big'::regclass") as pg.QueryResult).rowCount === 0) await sleep(10);
      await eye.end();
    }
    return answer;
  };
  try {
    const r = await readWith(db, {}, ['a_big']);
    assert.deepEqual([r.tables[0]!.columns, r.tables[0]!.rows.length], [['id', 'v', 'extra'], 600000]);
    assert.ok(await migration! <= 3, `the migration waited for ${await migration} batches`);
  } finally { (pg.Client.prototype as unknown as { query: unknown }).query = real; }
});

/** Makes every answer with rows of a table take longer, as on a very busy computer or with a very large table. */
async function withSlowRows(ms: number, run: () => Promise<void>): Promise<void> {
  const proto = pg.Client.prototype as unknown as { query(this: unknown, ...a: unknown[]): Promise<unknown> };
  const real = proto.query;
  proto.query = async function (...args) {
    if ((args[0] as { text?: string }).text?.includes('FETCH')) await sleep(ms);
    return real.apply(this, args);
  };
  try { await run(); } finally { proto.query = real; }
}

withDatabase('the app can drop its database during a long reading, also of a table without a time limit', MANY, async (db) => {
  await db.sql.end();
  const admin = new pg.Client(SERVER);
  await admin.connect();
  try {
    await withSlowRows(300, async () => {
      const reading = assert.rejects(readWith(db, {}, ['a_big']), /^Error: The app wanted to replace or copy this database, so RowRipple stopped reading and left\. Try again when the app is done\.$/);
      while ((await admin.query("SELECT FROM pg_stat_activity WHERE datname = $1 AND state = 'idle in transaction' AND application_name = 'rowripple'", [db.name])).rowCount === 0) await sleep(20);
      await admin.query(`DROP DATABASE ${db.name}`); // fails after 5 seconds if anybody is still connected
      await reading;
    });
    await admin.query(`CREATE DATABASE ${db.name}`); // for the clean-up of this test
  } finally { await admin.end(); }
});

withDatabase("a reading holds no lock on Postgres's list of databases", MANY, async (db) => {
  await withSlowRows(300, async () => {
    const reading = readWith(db, {}, ['a_big']);
    let isOver = false;
    reading.catch(() => {}).finally(() => { isOver = true; });
    await sleep(1000);
    const lock = () => db.sql.query("SET lock_timeout = '2s'; BEGIN; LOCK TABLE pg_catalog.pg_database IN ACCESS EXCLUSIVE MODE; ROLLBACK").then(() => true, () => db.sql.query('ROLLBACK').then(() => false));
    // Another test may be creating a database just then, but not each time.
    assert.ok(await lock() || await lock() || await lock());
    assert.equal(isOver, false, 'the reading ended too soon to show anything');
    await db.sql.query('ALTER TABLE a_big ADD COLUMN stop int'); // also ends the slow reading
  });
});

withDatabase('a clean-up that is stopped by the time limit of a slow table is done again', 'CREATE TABLE a(id int); CREATE TABLE b(id int)', async (db) => {
  const proto = pg.Client.prototype as unknown as { query(this: unknown, ...a: unknown[]): Promise<unknown> };
  const real = proto.query;
  let failures = 0;
  proto.query = async function (...args) {
    if (typeof args[0] === 'string' && args[0].startsWith('ROLLBACK TO') && failures < 3) { failures++; throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }); }
    return real.apply(this, args);
  };
  try { assert.deepEqual(rowsOf(await read(db.target)), [['a', 0], ['b', 0]]); } finally { proto.query = real; }
  assert.equal(failures, 3);
});

withDatabase('tables that the user named come first for memory too', "CREATE TABLE small(v text); INSERT INTO small SELECT repeat('x', 1000) FROM generate_series(1, 800); CREATE TABLE large(v text); INSERT INTO large SELECT repeat('x', 1000) FROM generate_series(1, 1000); ANALYZE", async (db) => {
  assert.deepEqual(why(await readWith(db, { memory: 1_500_000 })), { 'public.large': 'too-large' });
  assert.deepEqual(why(await readWith(db, { memory: 1_500_000 }, ['large'])), { 'public.small': 'too-large' });
});

withDatabase('a migration in a copy of the database is none of our business', MANY, async (db) => {
  const url = new URL(SERVER!);
  const admin = new pg.Client(SERVER);
  const copy = `${db.name}_copy`;
  await admin.connect();
  // The tables of a copy have the same numbers as the originals.
  await db.sql.end();
  await admin.query(`CREATE DATABASE ${copy} TEMPLATE ${db.name}`);
  url.pathname = `/${copy}`;
  const [holder, migration] = [new pg.Client(url.href), new pg.Client(url.href)];
  for (const c of [holder, migration]) { c.on('error', () => {}); await c.connect(); }
  try {
    await holder.query('BEGIN; SELECT FROM a_big LIMIT 1');
    migration.query('ALTER TABLE a_big ADD COLUMN extra int').catch(() => {});
    assert.deepEqual(why(await readWith(db, {}, ['a_big'])), {});
  } finally {
    await admin.query(`DROP DATABASE ${copy} WITH (FORCE)`);
    for (const c of [admin, holder, migration]) await c.end().catch(() => {});
  }
});
