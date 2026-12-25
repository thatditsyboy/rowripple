import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { test } from 'node:test';
import { inspect } from 'node:util';
import pg from 'pg';
import { compare } from '../../core/compare.ts';
import { problems, tableName, type Change, type PostgresDatabase, type Reading, type Result } from '../../core/result.ts';
import { connect } from './connection.ts';
import { openPostgres } from './index.ts';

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
function withDatabase(title: string, setup: string, run: (db: Database) => Promise<void>): void {
  test(title, { skip }, async () => {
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
      await run({ target: described({ database: name }), name, sql, as: (user) => described({ database: name, user, password: () => 'pw' }) });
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
    for (const write of ['INSERT INTO public.t(v) VALUES (1)', 'UPDATE public.t SET v = 1', 'TRUNCATE public.t', 'CREATE TABLE public.z(i int)', "SELECT nextval('public.t_id_seq')"]) await assert.rejects(client.query(write), /read-only transaction/);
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
  const reader = await openPostgres(db.target, 100_000);
  const r = await reader.read();
  await reader.close();
  assert.deepEqual([r.notChecked.map((n) => [n.table.name, n.code, n.roughRows]), r.tables.map((t) => t.table.name)], [[['big', 'too-large', 5000]], ['small']]);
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
  for (const host of ['localhost', 'db', '10.0.0.1', '0.0.0.0', '::2', '::1%lo0', '::ffff:10.0.0.1', '127.0.0.1.example.com', 'tmp/socket', '']) {
    await assert.rejects(openPostgres(described({ hosts: ['127.0.0.1', host] })), /only reads databases on this computer/, host);
    await assert.rejects(connect(described({ port: 1 }), host), /not an address of this computer/, host);
  }
  await assert.rejects(openPostgres(described({ hosts: [] })), /only reads databases on this computer/);
  await assert.rejects(openPostgres(described({ hosts: ['/no/such/folder'] })), /^Error: No database answers at \/no\/such\/folder\./);
  await assert.rejects(openPostgres(described({ hosts: ['::1', '127.0.0.1'], port: 1 })), /^Error: No database answers at 127\.0\.0\.1:1\. Start it, or check the address\.$/);
});
