// Everything in a database that could write by itself when somebody reads. Watching must not set any of it off.
import assert from 'node:assert/strict';
import { freshPostgres, NO_SERVER, SERVER } from '../contract/postgres-db.ts';
import { freshSqlite } from '../contract/sqlite-db.ts';
import { test } from '../time-limit.ts';
import { rowripple, watching } from './product.ts';

/** Raises a counter that a rollback does not reset, and tries to write a row. */
const trap = (name: string, takes: string, gives: string, answer: string, how = 'VOLATILE'): string =>
  `CREATE FUNCTION ${name}(${takes}) RETURNS ${gives} LANGUAGE plpgsql ${how} AS 'BEGIN PERFORM pg_catalog.nextval(''public.tripped''); INSERT INTO public.written VALUES (''${name}''); RETURN ${answer}; END'`;

const TRAPS = [
  'CREATE SEQUENCE tripped; CREATE TABLE written (by text)',
  // Views, and a rule in place of a view.
  `${trap('from_view', '', 'integer', '1')}; CREATE VIEW v AS SELECT from_view() AS x; CREATE VIEW nested AS SELECT * FROM v; CREATE MATERIALIZED VIEW later AS SELECT from_view() AS x WITH NO DATA`,
  // Casts to text, for a composite type, an enum and a domain over it.
  `CREATE TYPE pair AS (a integer); CREATE TYPE mood AS ENUM ('ok'); ${trap('pair_text', 'pair', 'text', "''x''")}; CREATE CAST (pair AS text) WITH FUNCTION pair_text(pair) AS IMPLICIT;
   ${trap('mood_text', 'mood', 'text', "''x''")}; CREATE CAST (mood AS text) WITH FUNCTION mood_text(mood) AS IMPLICIT; ${trap('mood_json', 'mood', 'json', "''1''::json")}; CREATE CAST (mood AS json) WITH FUNCTION mood_json(mood)`,
  // Comparing and sorting values of the app's types.
  `${trap('pair_lt', 'pair, pair', 'boolean', 'true', 'IMMUTABLE')}; CREATE OPERATOR < (LEFTARG = pair, RIGHTARG = pair, FUNCTION = pair_lt); ${trap('pair_eq', 'pair, pair', 'boolean', 'true', 'IMMUTABLE')}; CREATE OPERATOR = (LEFTARG = pair, RIGHTARG = pair, FUNCTION = pair_eq)`,
  // A policy, which runs for each row that somebody reads.
  `${trap('policy', '', 'boolean', 'true')}; CREATE TABLE guarded (id integer PRIMARY KEY, v text); INSERT INTO guarded VALUES (1, 'a'); ALTER TABLE guarded ENABLE ROW LEVEL SECURITY; CREATE POLICY p ON guarded USING (policy())`,
  // Defaults, checks, computed columns, indexes on functions and triggers belong to writes only.
  `CREATE TABLE kept (id integer PRIMARY KEY, p pair, m mood, n integer); INSERT INTO kept VALUES (1, ROW(1), 'ok', 1)`,
  `${trap('by_default', '', 'integer', '1')}; ALTER TABLE kept ADD COLUMN d integer; ALTER TABLE kept ALTER d SET DEFAULT by_default()`,
  `${trap('by_check', 'integer', 'boolean', 'true', 'IMMUTABLE')}; ALTER TABLE kept ADD CONSTRAINT c CHECK (by_check(n)) NOT VALID; CREATE DOMAIN checked AS integer; CREATE TABLE domains (v checked); INSERT INTO domains VALUES (1); ALTER DOMAIN checked ADD CHECK (by_check(VALUE)) NOT VALID`,
  `${trap('on_change', '', 'trigger', 'NULL')}; CREATE TRIGGER t BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON kept FOR EACH STATEMENT EXECUTE FUNCTION on_change()`,
  `CREATE FUNCTION quiet(integer) RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT $1'; CREATE INDEX i ON kept (quiet(n)); ALTER TABLE kept ADD COLUMN g integer GENERATED ALWAYS AS (quiet(n)) STORED;
   ${trap('quiet', 'integer', 'integer', '1', 'IMMUTABLE').replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION')}`,
].join(';\n');

test('Postgres: watching a database full of traps sets off none and writes nothing', { skip: !SERVER && NO_SERVER }, async () => {
  const db = await freshPostgres();
  try {
    await db.run(TRAPS);
    const { database } = await db.user('reader');
    await db.run('GRANT SELECT ON ALL TABLES IN SCHEMA public TO PUBLIC');
    const settled = await db.query('SELECT last_value::text AS n, is_called FROM tripped');
    const before = await db.fingerprint();
    for (const target of [db.database, database]) {
      await watching(target, async (w) => {
        await w.press('check');
        await (await w.saveScreen()).save([]);
        await w.press('next');
        assert.ok(w.session.state().start!.tables >= 3, 'too little was read to prove anything');
      });
      const ended = await rowripple(['run', '--db', `postgres://${encodeURIComponent(target.user)}:${encodeURIComponent(target.password()!)}@127.0.0.1:${target.port}/${target.database}`, '--', process.execPath, '--version']);
      assert.equal(ended.code, 0, ended.err);
    }
    assert.deepEqual(await db.query('SELECT last_value::text AS n, is_called FROM tripped'), settled, 'code of the app was run');
    assert.equal(await db.fingerprint(), before, 'something was written');
  } finally { await db.close(); }
});

test('SQLite: watching a file full of traps writes nothing', async () => {
  for (const journal of ['WAL', 'DELETE'] as const) {
    const db = await freshSqlite(journal)();
    try {
      await db.run(`CREATE TABLE written (by text); CREATE TABLE kept (id integer PRIMARY KEY, n integer DEFAULT (random()), twice integer AS (n * 2), CHECK (n > 0)); INSERT INTO kept (id, n) VALUES (1, 1);
        CREATE INDEX i ON kept (abs(n)) WHERE n > 0; CREATE VIEW v AS SELECT * FROM kept;
        CREATE TRIGGER a INSTEAD OF INSERT ON v BEGIN INSERT INTO written VALUES ('view'); END; CREATE TRIGGER b AFTER UPDATE ON kept BEGIN INSERT INTO written VALUES ('update'); END;
        CREATE TRIGGER c BEFORE DELETE ON kept BEGIN INSERT INTO written VALUES ('delete'); END; CREATE VIRTUAL TABLE pages USING fts5(body); INSERT INTO pages VALUES ('x');
        CREATE TABLE "x; DROP TABLE kept; --" (id integer); CREATE TABLE "y"") ; DELETE FROM kept; --" (id integer, "z"") ; DELETE FROM kept" text); INSERT INTO "y"") ; DELETE FROM kept; --" VALUES (1, 'a')`);
      db.stopApp();
      const before = await db.fingerprint();
      await watching(db.database, async (w) => { await w.press('check'); await w.press('next'); assert.ok(w.session.state().start!.tables >= 5); });
      const ended = await rowripple(['run', '--db', db.database.file, '--', process.execPath, '--version']);
      assert.equal(ended.code, 0, ended.err);
      assert.equal(await db.fingerprint(), before, `the file or its folder changed (${journal})`);
    } finally { await db.close(); }
  }
});
