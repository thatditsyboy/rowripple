/**
 * A small Postgres reader for the self-check only. It is slow, but it is right. Each fault turns one part of it wrong, to prove that the contract notices.
 */
import pg from 'pg';
import type { Database, Link, NotChecked, NotCheckedCode, PostgresDatabase, Reading, TableRef, TableRows } from '../../src/core/result.ts';
import { tableId } from '../../src/core/result.ts';
import type { LiveReader } from './harness.ts';

export interface PostgresFaults {
  /** Each statement sees a different moment. */
  separateMoments?: boolean;
  /** Trusts a table that a TRUNCATE or a rewrite made look empty. */
  trustsEmptied?: boolean;
  /** Leaves the transaction open after the reading. */
  staysOpen?: boolean;
  /** Waits for a locked table as long as it takes. */
  waitsForever?: boolean;
  /** Keeps every table locked until the reading ends. */
  keepsLocks?: boolean;
  /** Lets row-level security hide rows without a word. */
  acceptsHiddenRows?: boolean;
  /** Reports every table with row-level security as hidden, even to users who see all rows. */
  distrustsAllPolicies?: boolean;
  /** Uses the display settings the database happens to have. */
  borrowsSettings?: boolean;
  /** Reads through `::text`, which runs casts the app defined, on a connection that may write. */
  runsAppCasts?: boolean;
  /** Passes the database's own error text on to the user. */
  repeatsErrors?: boolean;
  /** Reads partitions as tables of their own too. */
  readsPartitionsTwice?: boolean;
  /** Reads a parent table together with the tables that inherit from it. */
  readsHeirsTwice?: boolean;
  /** Finds tables through names the app can take over. */
  trustsSearchPath?: boolean;
  /** Counts something in a sequence of the app. */
  usesSequence?: boolean;
  /** Has no answer to a connection that breaks. */
  ignoresLostConnection?: boolean;
  /** Gives up on the whole reading when one table fails. */
  failsAltogether?: boolean;
  /** Lets the environment supply what is missing. */
  usesEnvironment?: boolean;
  /** Shows booleans as Postgres sends them: t and f. */
  shortBooleans?: boolean;
  /** Waits for the lock of a table that was asked for by name as long as it takes. */
  waitsWhenAsked?: boolean;
  /** Says nothing about large objects. */
  forgetsLargeObjects?: boolean;
  /** Makes its settings for the whole connection, which a pooler hands on to the app. */
  setsForSession?: boolean;
  /** The same, for the connection of the live signal. */
  signalSets?: boolean;
  /** Believes that a name still means the same table and column as at the start. */
  trustsNames?: boolean;
  /** Does arithmetic before its own settings are in place, with whatever `/` the app has. */
  dividesFirst?: boolean;
  /** Says nothing about a trigger that runs at each login. */
  forgetsLoginTrigger?: boolean;
  /** Takes every table in a schema of Postgres for a table of Postgres. */
  skipsSystemSchemas?: boolean;
  /** Keeps the time limits that the app set. */
  keepsTimeLimits?: boolean;
  /** Fixes only the settings that come to mind first. */
  fixesFewSettings?: boolean;
  /** Turns a lost connection into an empty reading. */
  hidesLoss?: boolean;
  /** Reads values of any size. */
  noSizeLimit?: boolean;
  /** Takes every column of the key's index for a part of the key. */
  widensKeys?: boolean;
  /** Lists the extra link entries Postgres keeps for partitions. */
  repeatsLinks?: boolean;
  /** Reads the columns of a table that the user may see, and says nothing about the rest. */
  skipsForbiddenColumns?: boolean;
}

type Rel = TableRef & { oid: string; kind: string; temporary: boolean; partition: boolean; policies: boolean; protectedRows: boolean; columns: string[]; numbers: number[]; types: string[]; allowed: string[]; key: string[] };
const id = pg.escapeIdentifier;
const BOOLEAN = 16;
const TOO_LARGE = 'too large';
/** Bytes of text and binary values in one table. */
const LARGEST = 100_000_000;

const RELATIONS = `SELECT c.oid::text AS oid, n.nspname AS schema, c.relname AS name, c.relkind AS kind, c.relispartition AS partition,
    c.relpersistence = 't' AS temporary, pg_catalog.row_security_active(c.oid) AS policies, c.relrowsecurity AS "protectedRows",
    ARRAY(SELECT a.attname::text FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum) AS columns,
    ARRAY(SELECT a.attnum::integer FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum) AS numbers,
    ARRAY(SELECT pg_catalog.format_type(a.atttypid, a.atttypmod) FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum) AS types,
    ARRAY(SELECT a.attname::text FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      AND pg_catalog.has_column_privilege(c.oid, a.attnum, 'SELECT') ORDER BY a.attnum) AS allowed,
    ARRAY(SELECT a.attname::text FROM pg_catalog.pg_index i, unnest(i.indkey) WITH ORDINALITY k (attnum, place), pg_catalog.pg_attribute a
      WHERE i.indrelid = c.oid AND i.indisprimary AND a.attrelid = c.oid AND a.attnum = k.attnum AND k.place <= i.indnkeyatts ORDER BY k.place) AS key
  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'p', 'm', 'f', 'v') AND c.oid >= 16384
  ORDER BY n.nspname, c.relname`;

const columnsOf = (keys: string, rel: string): string =>
  `ARRAY(SELECT a.attname::text FROM unnest(${keys}) WITH ORDINALITY k (attnum, place) JOIN pg_catalog.pg_attribute a ON a.attrelid = ${rel} AND a.attnum = k.attnum ORDER BY k.place)`;
const LINKS = `SELECT fn.nspname AS from_schema, f.relname AS from_name, ${columnsOf('x.conkey', 'x.conrelid')} AS from_columns,
    tn.nspname AS to_schema, t.relname AS to_name, ${columnsOf('x.confkey', 'x.confrelid')} AS to_columns, x.conparentid = 0 AS own
  FROM pg_catalog.pg_constraint x JOIN pg_catalog.pg_class f ON f.oid = x.conrelid JOIN pg_catalog.pg_namespace fn ON fn.oid = f.relnamespace
    JOIN pg_catalog.pg_class t ON t.oid = x.confrelid JOIN pg_catalog.pg_namespace tn ON tn.oid = t.relnamespace WHERE x.contype = 'f'`;

/** Tables whose storage was replaced after the view of the database was taken. */
const REPLACED = `SELECT FROM pg_catalog.pg_class c WHERE c.relkind IN ('r', 'm') AND c.oid >= 16384 AND c.relfilenode IS DISTINCT FROM pg_catalog.pg_relation_filenode(c.oid)`;

async function connect(target: PostgresDatabase, faults: PostgresFaults): Promise<pg.Client> {
  let failure: unknown;
  for (const host of target.hosts) {
    const client = new pg.Client({
      host, port: target.port, user: target.user, database: target.database, ssl: target.ssl,
      // `pg` looks in the environment for whatever is empty here.
      ...(faults.usesEnvironment ? { password: target.password() } : { options: '-c geqo=on', password: target.password() ?? 'none given' }),
    });
    if (!faults.ignoresLostConnection) client.on('error', () => {});
    try { await client.connect(); return client; } catch (error) { failure = error; }
  }
  throw failure;
}

export async function openSimplePostgres(database: Database, faults: PostgresFaults = {}): Promise<LiveReader> {
  if (database.kind !== 'postgres') throw new Error('This reader is for Postgres.');
  const client = await connect(database, faults);
  if (faults.dividesFirst) await client.query("SELECT current_setting('server_version_num')::integer / 10000");
  const settings = faults.borrowsSettings ? [] : ["TimeZone = 'UTC'", "DateStyle = 'ISO, YMD'", "IntervalStyle = 'postgres'", 'extra_float_digits = 1', "bytea_output = 'hex'"];
  if (!faults.borrowsSettings && !faults.fixesFewSettings) settings.push('quote_all_identifiers = off', "lc_monetary = 'C'");
  if (!faults.keepsTimeLimits) settings.push('statement_timeout = 0', 'idle_in_transaction_session_timeout = 0');
  if (!faults.waitsForever) settings.push("lock_timeout = '1s'");
  if (!faults.trustsSearchPath) settings.push("search_path = ''");
  if (!faults.acceptsHiddenRows) settings.push('row_security = off');
  const prepare = settings.map((s) => `SET ${faults.setsForSession ? '' : 'LOCAL '}${s}`).join('; ');

  const raw = { getTypeParser: (type: number) => (text: string) => (type !== BOOLEAN || faults.shortBooleans ? text : text === 't' ? 'true' : 'false') } as unknown as pg.CustomTypesConfig;

  let moved = false;
  async function readTable(rel: Rel): Promise<TableRows> {
    const columns = faults.skipsForbiddenColumns ? rel.allowed : rel.columns;
    const list = columns.map((c) => (faults.runsAppCasts || faults.repeatsErrors ? `${id(c)}::text` : id(c))).join(', ');
    const only = rel.kind === 'r' && !faults.readsHeirsTwice ? 'ONLY ' : '';
    const from = `${only}${id(rel.schema!)}.${id(rel.name)}`;
    const long = rel.columns.filter((_, i) => ['text', 'bytea'].includes(rel.types[i]!));
    if (long.length > 0 && !faults.noSizeLimit && !faults.skipsForbiddenColumns) {
      const sizes = await client.query({ text: `SELECT ${long.map((c) => `sum(octet_length(${id(c)}))`).join(', ')} FROM ${from}`, rowMode: 'array' });
      if (sizes.rows[0]!.reduce((sum: number, n: unknown) => sum + Number(n), 0) > LARGEST) throw Object.assign(new Error('too large'), { code: TOO_LARGE });
    }
    const { rows, fields } = await client.query({ text: `SELECT ${list} FROM ${from}`, rowMode: 'array', types: raw });
    // Every answer says which table and column its values came from. Names may have moved since the start.
    if (!faults.trustsNames && fields.some((f, i) => f.tableID !== 0 && (String(f.tableID) !== rel.oid || f.columnID !== rel.numbers[rel.columns.indexOf(columns[i]!)]))) moved = true;
    return { table: { schema: rel.schema, name: rel.name }, columns, types: columns.map((c) => rel.types[rel.columns.indexOf(c)]!), key: rel.key.filter((k) => columns.includes(k)), rows };
  }

  async function attempt(): Promise<{ reading: Reading; stale: boolean }> {
    await client.query(`BEGIN ISOLATION LEVEL ${faults.separateMoments ? 'READ COMMITTED' : 'REPEATABLE READ'} READ ${faults.runsAppCasts ? 'WRITE' : 'ONLY'}; ${prepare}`);
    const modern = Number((await client.query('SHOW server_version_num')).rows[0].server_version_num) >= 170000;
    if (modern && !faults.keepsTimeLimits) await client.query('SET LOCAL transaction_timeout = 0');
    if (waitForLocks) await client.query('SET LOCAL lock_timeout = 0');
    const at = Date.now();
    moved = false;
    const relations = faults.widensKeys ? RELATIONS.replace('AND k.place <= i.indnkeyatts', '') : RELATIONS;
    const all = (await client.query(faults.trustsSearchPath ? relations.replaceAll('pg_catalog.pg_', 'pg_') : relations)).rows as Rel[];
    const linkRows = (await client.query(LINKS)).rows as Record<string, never>[];
    const tables: TableRows[] = [];
    const notChecked: NotChecked[] = [];
    const views: TableRef[] = [];
    for (const rel of all) {
      if (faults.skipsSystemSchemas && rel.schema === 'information_schema') continue;
      const table: TableRef = { schema: rel.schema, name: rel.name };
      const skip = (code: NotCheckedCode, reason: string): void => { notChecked.push({ table, code, reason }); };
      if (rel.kind === 'v') { views.push(table); continue; }
      if (rel.partition && !faults.readsPartitionsTwice) continue;
      if (muted.has(tableId(table))) { skip('muted', 'muted by you'); continue; }
      if (rel.kind === 'f') { skip('other-database', 'its rows are in another database'); continue; }
      if (rel.temporary) { skip('unsupported', 'a temporary table belongs to one connection'); continue; }
      if (faults.acceptsHiddenRows ? false : faults.distrustsAllPolicies ? rel.protectedRows : rel.policies) { skip('hidden-rows', 'rows may be hidden from this user'); continue; }
      await client.query('SAVEPOINT one_table');
      try { tables.push(await readTable(rel)); } catch (error) {
        const { code, message } = error as { code?: string; message: string };
        if (code === undefined || faults.failsAltogether) throw error;
        if (code === '55P03') skip('locked', 'another program has locked it');
        else if (code === '42501') skip('no-permission', 'this user may not read it');
        else if (code === TOO_LARGE) skip('too-large', 'it holds more than 100 MB');
        else skip('failed', faults.repeatsErrors ? message : 'it could not be read');
        await client.query('ROLLBACK TO SAVEPOINT one_table');
      }
      await client.query(faults.keepsLocks ? 'RELEASE SAVEPOINT one_table' : 'ROLLBACK TO SAVEPOINT one_table');
    }
    const { rowCount } = await client.query('SELECT FROM pg_catalog.pg_largeobject_metadata LIMIT 1');
    if (rowCount && !faults.forgetsLargeObjects) notChecked.push({ table: { schema: 'pg_catalog', name: 'pg_largeobject' }, code: 'unsupported', reason: 'large objects are not compared' });
    const stale = moved || (await client.query(REPLACED)).rowCount! > 0;
    const { rowCount: loginTriggers } = await client.query("SELECT FROM pg_catalog.pg_event_trigger WHERE evtevent = 'login' AND evtenabled <> 'D'");
    const notes = loginTriggers && !faults.forgetsLoginTrigger ? ['A trigger of this database runs at each login, also when RowRipple connects.'] : [];
    const links = linkRows.filter((l) => l['own'] || faults.repeatsLinks).map((l): Link => ({
      from: { schema: l['from_schema']!, name: l['from_name']! }, fromColumns: l['from_columns']!, to: { schema: l['to_schema']!, name: l['to_name']! }, toColumns: l['to_columns']!,
    }));
    if (faults.usesSequence) await client.query('SELECT nextval(oid::regclass) FROM pg_catalog.pg_class WHERE relkind = \'S\'').catch(() => {});
    return { stale, reading: { database: 'postgres', at, tables, notChecked, links, views, notes } };
  }

  let muted = new Set<string>();
  let waitForLocks = false;
  return {
    async read(options = {}) {
      muted = new Set(options.muted?.map(tableId));
      waitForLocks = faults.waitsWhenAsked === true && (options.noTimeLimit?.length ?? 0) > 0;
      for (let tries = 1; ; tries++) {
        const { reading, stale } = await attempt().catch(async (error: unknown) => {
          const lost = await client.query('ROLLBACK').then(() => false, () => true);
          if (lost && faults.hidesLoss) return { stale: false, reading: { database: 'postgres' as const, at: Date.now(), tables: [], notChecked: [], links: [], views: [], notes: [] } };
          throw lost ? new Error('The connection to the database was lost, so check that it is running and try again.') : error;
        });
        if (!faults.staysOpen) await client.query('COMMIT').catch((error: unknown) => { if (!faults.hidesLoss) throw error; });
        if (!stale || faults.trustsEmptied) return reading;
        if (tries === 10) throw new Error('The tables kept being replaced. Try again.');
      }
    },
    async openSignal() {
      const own = await connect(database, faults);
      if (faults.signalSets) await own.query("SET search_path = ''; SET default_transaction_read_only = on");
      return { look: async () => String((await own.query('SELECT pg_catalog.pg_current_snapshot()::pg_catalog.text AS now')).rows[0].now), close: () => own.end() };
    },
    close: () => client.end(),
  };
}
