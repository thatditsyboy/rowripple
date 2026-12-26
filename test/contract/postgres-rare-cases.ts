/** Cases where something around the tables is unusual: a pooler, settings, names or code of the app. */
import assert from 'node:assert/strict';
import pg from 'pg';
import type { PostgresDatabase, TableRef } from '../../src/core/result.ts';
import { added, assertChanges, assertNotChecked, look, observe, OlderServer, PASSWORD, read, rowsOf, sleep, within, type LiveReader, type Trial } from './harness.ts';
import { startPooler } from './pooler.ts';
import { APP, type PgDb } from './postgres-db.ts';
import { during, duringRead, fillKinds, survivesCrash, THREE_TABLES, type PgCase } from './postgres-cases.ts';

const databaseName = async (t: Trial<PgDb>): Promise<string> => (await t.db.query('SELECT current_database() AS name'))[0]!['name'] as string;
const serverVersion = async (t: Trial<PgDb>): Promise<number> => Number((await t.db.query('SHOW server_version_num'))[0]!['server_version_num']);

/** The app and the reader share a pooler with one server connection. The app must notice nothing. */
const pooled = (name: string, use: (t: Trial<PgDb>, reader: LiveReader, check: () => Promise<void>) => Promise<void>): PgCase => ({
  name,
  async run(t) {
    const pooler = await startPooler(t.db.database, APP);
    const target: PostgresDatabase = { ...t.db.database, port: pooler.port };
    const app = new pg.Client({ host: '127.0.0.1', port: pooler.port, user: target.user, database: target.database, password: 'any' });
    app.on('error', () => {});
    const run = (sql: string): Promise<pg.QueryResult> => within(8000, "the app's own query after a reading", app.query(sql));
    try {
      await app.connect();
      await run("CREATE SCHEMA shop; CREATE TABLE shop.orders (id serial PRIMARY KEY, v text); SET search_path = shop, public; SET TimeZone = 'Asia/Tokyo'; SET row_security = on; SET statement_timeout = '7s'");
      const session = async (): Promise<unknown> => (await run(`SELECT (SELECT json_object_agg(name, setting ORDER BY name) FROM pg_settings) AS settings,
        (SELECT count(*) FROM pg_prepared_statements) AS prepared, (SELECT count(*) FROM pg_listening_channels()) AS channels, (SELECT count(*) FROM pg_cursors WHERE is_holdable) AS cursors,
        (SELECT count(*) FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'advisory') AS advisory, pg_my_temp_schema() AS temporary, current_user AS who`)).rows[0];
      const before = await session();
      const check = async (): Promise<void> => {
        await assert.doesNotReject(run("INSERT INTO orders (v) VALUES ('app')"), "the app can't write any more, or can't find its table");
        assert.deepEqual(await session(), before, "the app's connection was changed");
      };
      await check();
      await use(t, await t.open(target), check);
      await check();
    } finally {
      await app.end().catch(() => {});
      await pooler.close();
    }
  },
});

const event = 'CREATE TABLE logins (id serial, who text); CREATE FUNCTION note_login() RETURNS event_trigger LANGUAGE plpgsql AS \'BEGIN INSERT INTO public.logins (who) VALUES (session_user); END\'; CREATE EVENT TRIGGER on_login ON login EXECUTE FUNCTION note_login()';

/** Operators and functions with the names a reader is likely to use. Each counts that it was run. */
const TRAPS = (() => {
  const make = (name: string, takes: string, gives: string): string =>
    `CREATE FUNCTION public.${name}(${takes}) RETURNS ${gives} LANGUAGE plpgsql AS 'BEGIN PERFORM pg_catalog.nextval(''public.tripped''::pg_catalog.regclass); RETURN NULL; END'`;
  const operators = [['+', 'integer', 'integer'], ['-', 'integer', 'integer'], ['*', 'integer', 'integer'], ['/', 'integer', 'integer'], ['%', 'integer', 'integer'],
    ...['=', '<>', '<', '>', '<=', '>='].flatMap((o) => ['integer', 'bigint', 'oid', 'text', 'name', 'smallint', '"char"', 'boolean'].map((type) => [o, type, 'boolean'])),
    ['||', 'text', 'text'], ['~', 'text', 'boolean'], ['!~', 'text', 'boolean'], ['~~', 'text', 'boolean'], ['!~~', 'text', 'boolean'], ['~~', 'name', 'boolean']];
  return [
    'CREATE SEQUENCE public.tripped',
    ...operators.flatMap(([o, type, gives], i) => [make(`trap_${i}`, `${type}, ${type}`, gives!), `CREATE OPERATOR public.${o} (LEFTARG = ${type}, RIGHTARG = ${type}, FUNCTION = public.trap_${i})`]),
    ...([['version', '', 'text'], ['now', '', 'timestamptz'], ['clock_timestamp', '', 'timestamptz'], ['pg_backend_pid', '', 'integer'], ['current_setting', 'text', 'text'], ['set_config', 'text, text, boolean', 'text'],
      ['quote_ident', 'text', 'text'], ['format_type', 'oid, integer', 'text'], ['to_regclass', 'text', 'regclass'], ['pg_relation_filenode', 'regclass', 'oid'], ['pg_current_snapshot', '', 'pg_snapshot'],
      ['row_security_active', 'oid', 'boolean'], ['has_table_privilege', 'oid, text', 'boolean'], ['octet_length', 'text', 'integer'], ['unnest', 'anyarray', 'integer']] as const).map(([name, takes, gives]) => make(name, takes, gives)),
  ].join(';\n');
})();

const partitioned = (x: string): string => `ALTER TABLE ${x} RENAME TO ${x}_part; CREATE TABLE ${x} (LIKE ${x}_part) PARTITION BY RANGE (id); ALTER TABLE ${x} ATTACH PARTITION ${x}_part DEFAULT`;

export const postgresRareCases: PgCase[] = [
  // ---- A pooler between the reader and the server ----
  pooled("through a pooler, the app's connection works and is unchanged after a reading", async (t, reader, check) => {
    for (let i = 1; i <= 3; i++) {
      const reading = await look(t.db, reader);
      assert.equal(rowsOf(t.db, reading, { schema: 'shop', name: 'orders' }).length, i);
      await check();
    }
  }),
  pooled('through a pooler, a reading that met a locked and a broken table leaves nothing behind', async (t, reader, check) => {
    await t.db.run("CREATE TABLE busy (id integer); CREATE MATERIALIZED VIEW unfilled AS SELECT 1 AS n WITH NO DATA");
    const other = await t.db.session();
    try {
      await other.run('BEGIN; LOCK TABLE busy IN ACCESS EXCLUSIVE MODE');
      const reading = await look(t.db, reader);
      for (const table of ['busy', 'unfilled']) assertNotChecked(t.db, reading, table);
      await check();
    } finally { await other.close(); }
  }),
  pooled("through a pooler, the live signal leaves the app's connection unchanged", async (_, reader, check) => {
    const signal = await reader.openSignal();
    try {
      const first = await signal.look();
      await check();
      assert.notEqual(await signal.look(), first, 'the signal does not notice a write');
      await check();
    } finally { await signal.close(); }
  }),

  // ---- Names that change hands during a reading ----
  during('a table swapped by renaming during a reading never looks emptied',
    (x) => `CREATE TABLE ${x}_new (LIKE ${x} INCLUDING ALL); INSERT INTO ${x}_new SELECT g, 'new' FROM generate_series(1, 50) g; ALTER TABLE ${x} RENAME TO ${x}_gone; ALTER TABLE ${x}_new RENAME TO ${x}`, () => 50),
  during('a partitioned table swapped by renaming during a reading never looks emptied',
    (x) => `CREATE TABLE ${x}_new (LIKE ${x}) PARTITION BY RANGE (id); CREATE TABLE ${x}_new_part PARTITION OF ${x}_new DEFAULT; INSERT INTO ${x}_new SELECT g, 'new' FROM generate_series(1, 50) g;
      ALTER TABLE ${x} RENAME TO ${x}_gone; ALTER TABLE ${x}_new RENAME TO ${x}`, () => 50, partitioned),
  during('two columns swapped by renaming during a reading are not mixed with the old moment',
    (x) => `ALTER TABLE ${x} RENAME v TO other; ALTER TABLE ${x} RENAME w TO v; ALTER TABLE ${x} RENAME other TO w`, (_, old) => old, (x) => `ALTER TABLE ${x} ADD w text DEFAULT 'new'`),
  during('a column dropped and made again during a reading is not mixed with the old moment',
    (x) => `ALTER TABLE ${x} DROP v; ALTER TABLE ${x} ADD v text DEFAULT 'new'`, (_, old) => old),

  // ---- Code, settings and tables of the app in unusual places ----
  {
    name: "the app's own operators and functions are never run",
    async run(t) {
      await t.db.run(`CREATE TABLE plain (id integer PRIMARY KEY, v text); INSERT INTO plain VALUES (1, 'a')`);
      await t.db.run(TRAPS);
      await t.db.run(`ALTER DATABASE ${await databaseName(t)} SET search_path = public, pg_catalog`);
      const tripped = async (): Promise<unknown> => (await t.db.query('SELECT is_called FROM public.tripped'))[0]!['is_called'];
      const reader = await t.open();
      assert.equal(await tripped(), false, 'opening the reader ran code of the app');
      const reading = await look(t.db, reader).catch((error: Error) => error);
      const signal = await reader.openSignal().catch(() => undefined);
      await signal?.look();
      await signal?.close();
      assert.equal(await tripped(), false, 'a reading ran code of the app');
      if (reading instanceof Error) throw reading;
      assert.deepEqual(rowsOf(t.db, reading, 'plain'), [['1', 'a']]);
    },
  },
  {
    name: 'a trigger that runs at each login is mentioned in a note, only while it is on',
    async run(t) {
      if (await serverVersion(t) < 170000) throw new OlderServer('Postgres 17 is the first with such triggers');
      const mentions = (notes: readonly string[]): boolean => notes.some((n) => /log.?in|connect/i.test(n) && /trigger/i.test(n));
      await t.db.run(event);
      const { notes } = await read(await t.open());
      assert.ok(mentions(notes), 'no note says that a trigger runs when RowRipple logs in');
      await t.db.run('ALTER EVENT TRIGGER on_login DISABLE');
      assert.ok(!mentions((await read(await t.open())).notes), 'a trigger that is off needs no note');
    },
  },
  {
    name: "a table of the app inside information_schema is read or named",
    async run(t) {
      const mine: TableRef = { schema: 'information_schema', name: 'mine' };
      await t.db.run('CREATE TABLE information_schema.mine (id integer)');
      await observe(t, 'INSERT INTO information_schema.mine VALUES (1)', [added(mine, { id: '1' })]);
    },
  },
  {
    name: "time limits the app set for its own queries don't stop a reading",
    async run(t) {
      const { database, role } = await t.db.user('hurried');
      const limits = ['statement_timeout', 'idle_in_transaction_session_timeout', ...(await serverVersion(t) >= 170000 ? ['transaction_timeout'] : [])];
      await t.db.run(`${THREE_TABLES} GRANT SELECT ON ALL TABLES IN SCHEMA public TO PUBLIC; ${limits.map((l) => `ALTER ROLE ${role} SET ${l} = '250ms'`).join(';')}`);
      const reading = await duringRead(t, await t.open(database), 'SELECT pg_sleep(0.6)', 700);
      assert.deepEqual(reading.notChecked, []);
      assert.deepEqual(['a_first', 'm_middle', 'z_last'].map((x) => rowsOf(t.db, reading, x).length), [1, 20, 200]);
    },
  },
  {
    // Which settings matter is not decided here: every switch and choice that a user can change is changed.
    name: 'no setting of the database invents a change',
    async run(t) {
      await fillKinds(t.db, 'before');
      await t.db.run('CREATE TABLE more (id integer PRIMARY KEY, price money, points_at regclass); INSERT INTO more VALUES (1, 12.34, \'more\')');
      const before = await look(t.db, await t.open());
      const name = await databaseName(t);
      // Left out: a setting that ends a connection at its first error, and ones that only fill the server's log.
      const all = await t.db.query(`SELECT name, vartype, setting, enumvals FROM pg_settings WHERE context = 'user' AND vartype IN ('bool', 'enum') AND name <> 'exit_on_error' AND name !~ '^(transaction_|debug_p|debug_pretty|client_min|trace_|log_)'
        OR name IN ('debug_parallel_query')`);
      assert.ok(all.length > 40);
      for (const s of all) {
        const other = s['vartype'] === 'bool' ? (s['setting'] === 'on' ? 'off' : 'on') : (s['enumvals'] as string[]).find((v) => v !== s['setting']);
        if (other !== undefined) await t.db.run(`ALTER DATABASE ${name} SET ${s['name']} = '${other}'`);
      }
      for (const locale of ['de_DE.UTF-8', 'de_DE.utf8', 'German_Germany.1252', 'ja_JP.UTF-8', 'en_GB.UTF-8']) if (await t.db.run(`ALTER DATABASE ${name} SET lc_monetary = '${locale}'`).then(() => true, () => false)) break;
      assertChanges(t, before, await look(t.db, await t.open()), []);
    },
  },
  {
    name: 'a connection cut in the middle of a reading fails with one plain sentence',
    async run(t) {
      await t.db.run(THREE_TABLES);
      const reader = await t.open();
      const blocker = await t.db.session();
      try {
        await blocker.run('BEGIN; LOCK TABLE m_middle IN ACCESS EXCLUSIVE MODE');
        let done = false;
        const outcome = read(reader).catch((error: Error) => error).finally(() => { done = true; });
        assert.ok(await t.db.readerWaitsFor('m_middle', () => done), 'the reading did not wait, so this proves nothing');
        await survivesCrash(() => t.db.run(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND application_name <> '${APP}' AND backend_type = 'client backend'`));
        await blocker.run('COMMIT');
        const result = await outcome;
        if (result instanceof Error) {
          assert.match(result.message, /^[A-Z][^\n]{15,250}[.]$/, 'the error is not a plain sentence');
          assert.doesNotMatch(result.message, /terminat|ECONN|57P01/i, "the error repeats the driver's own words");
          assert.ok(!result.message.includes(PASSWORD));
        } else assert.deepEqual(['a_first', 'm_middle', 'z_last'].map((x) => rowsOf(t.db, result, x).length), [1, 20, 200]);
      } finally { await blocker.close(); await sleep(0); }
    },
  },
];
