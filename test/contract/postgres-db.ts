/** A new Postgres database for each case, on the server named by ROWRIPPLE_TEST_PG. */
import assert from 'node:assert/strict';
import pg from 'pg';
import type { PostgresDatabase, TableRef } from '../../src/core/result.ts';
import { PASSWORD, until, type Db, type Session } from './harness.ts';

export const SERVER = process.env['ROWRIPPLE_TEST_PG'];
export const NO_SERVER = 'set ROWRIPPLE_TEST_PG to the address of a throwaway Postgres server, as a superuser. It must listen on 127.0.0.1 only';
const APP = 'rowripple-contract-app';
let made = 0;

export interface PgDb extends Db {
  readonly database: PostgresDatabase;
  query(sql: string, values?: unknown[]): Promise<Record<string, unknown>[]>;
  /** Adds a login and returns how it connects. `options` is SQL such as BYPASSRLS. */
  user(name: string, options?: string): Promise<{ database: PostgresDatabase; role: string }>;
  /** Waits until a reader is waiting for a lock on `table`, or `stop` says to give up. */
  readerWaitsFor(table: string, stop: () => boolean): Promise<boolean>;
}

async function connect(address: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: address, application_name: APP });
  client.on('error', () => {});
  await client.connect();
  return client;
}

/** Tables a user can have. Partitions belong to their parent. */
const TABLES = `SELECT n.nspname AS schema, c.relname AS name, c.relkind AS kind FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'p', 'm', 'f', 'v') AND NOT c.relispartition AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast') AND n.nspname NOT LIKE 'pg\\_toast\\_temp\\_%'`;

export async function freshPostgres(): Promise<PgDb> {
  const name = `rowripple_contract_${process.pid}_${++made}`;
  const admin = await connect(SERVER!);
  await admin.query(`CREATE DATABASE ${name} TEMPLATE template0 ENCODING 'UTF8' LOCALE 'C'`);
  const server = new URL(SERVER!);
  server.pathname = `/${name}`;
  const address = server.href;
  const login = (user: string, password: string): PostgresDatabase => ({
    kind: 'postgres', hosts: ['127.0.0.1'], port: Number(server.port || 5432), user, database: name, password: () => password, ssl: false,
  });
  const app = await connect(address);
  const roles: string[] = [];
  const query: PgDb['query'] = async (sql, values) => (await app.query(sql, values)).rows;
  /** Every connection to this database that isn't ours. */
  const others = `datname = '${name}' AND application_name <> '${APP}' AND backend_type = 'client backend'`;

  return {
    kind: 'postgres', schema: 'public', query,
    database: login(decodeURIComponent(server.username), decodeURIComponent(server.password)),
    run: async (sql) => { await app.query(sql); },
    async session(): Promise<Session> {
      const client = await connect(address);
      return { run: async (sql) => { await client.query(sql); }, close: () => client.end() };
    },
    async known() {
      const all = await query(TABLES) as unknown as (TableRef & { kind: string })[];
      const pick = (views: boolean): TableRef[] => all.filter((x) => (x.kind === 'v') === views).map((x) => ({ schema: x.schema, name: x.name }));
      return { tables: pick(false), views: pick(true), mayAlsoList: [] };
    },
    async fingerprint() {
      // Row positions and transaction numbers also show row locks and rewrites, which leave the values alone.
      const rows: unknown[] = [];
      for (const { schema, name: table, kind } of await query(TABLES)) {
        if (kind !== 'r' && kind !== 'm') continue;
        rows.push(schema, table, await query(`SELECT ctid::text, xmin::text, xmax::text, t::text AS row FROM ${pg.escapeIdentifier(schema as string)}.${pg.escapeIdentifier(table as string)} t ORDER BY ctid`));
      }
      return JSON.stringify([rows,
        await query('SELECT oid, relname, relkind, relfilenode, relacl::text, reloptions, relrowsecurity, relhastriggers FROM pg_class ORDER BY oid'),
        await query('SELECT oid, nspname, nspacl::text FROM pg_namespace ORDER BY oid'),
        await query('SELECT oid, proname FROM pg_proc WHERE oid >= 16384 ORDER BY oid'),
        await query('SELECT oid, evtname FROM pg_event_trigger ORDER BY oid'),
        await query('SELECT oid, pubname FROM pg_publication ORDER BY oid'),
        await query('SELECT schemaname, sequencename, last_value::text FROM pg_sequences ORDER BY 1, 2'),
        await query('SELECT objoid, classoid, objsubid, description FROM pg_description WHERE objoid >= 16384 ORDER BY 1, 2, 3'),
        await query('SELECT setconfig FROM pg_db_role_setting WHERE setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())'),
        await query('SELECT slot_name FROM pg_replication_slots WHERE database = current_database()'),
        await query('SELECT oid FROM pg_largeobject_metadata ORDER BY oid'),
      ], (_, v) => (typeof v === 'bigint' ? `${v}` : v));
    },
    async assertFree() {
      const open = async (): Promise<unknown[]> => query(`SELECT state, query FROM pg_stat_activity a WHERE ${others}
        AND (xact_start IS NOT NULL OR EXISTS (SELECT FROM pg_locks l WHERE l.pid = a.pid))`);
      await until(async () => (await open()).length === 0, 1000);
      assert.deepEqual(await open(), [], 'the reader left a transaction or a lock open');
    },
    async assertGone() {
      const left = async (): Promise<unknown[]> => query(`SELECT state, query FROM pg_stat_activity WHERE ${others}`);
      await until(async () => (await left()).length === 0, 2000);
      assert.deepEqual(await left(), [], 'the closed reader left a connection behind');
    },
    auditTrigger: `CREATE FUNCTION copy_id() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN INSERT INTO audit VALUES (NEW.id); RETURN NEW; END';
      CREATE TRIGGER copy_id AFTER INSERT ON orders FOR EACH ROW EXECUTE FUNCTION copy_id()`,
    async user(label, options = '') {
      const role = `${name}_${label}`;
      await query(`CREATE ROLE ${role} LOGIN PASSWORD '${PASSWORD}' ${options}`);
      roles.push(role);
      return { role, database: login(role, PASSWORD) };
    },
    readerWaitsFor: async (table, stop) => {
      const waiting = async (): Promise<boolean> => (await query('SELECT FROM pg_locks WHERE NOT granted AND relation = $1::regclass', [table])).length > 0;
      await until(async () => stop() || await waiting(), 8000);
      return !stop();
    },
    async close() {
      await app.end();
      await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
      for (const role of roles.reverse()) await admin.query(`DROP ROLE ${role}`);
      await admin.end();
    },
  };
}
