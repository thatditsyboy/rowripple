/**
 * The shapes every part of RowRipple shares.
 *
 * A reader turns a database into a Reading. The comparer turns two Readings into a Result.
 * Pages, reports and the terminal only show a Result; they never work out a change themselves.
 */

/** A value exactly as the database writes it as text. `null` is a missing value (NULL). */
export type Value = string | null;

/** `schema` is null for databases without schemas, such as SQLite. */
export interface TableRef { readonly schema: string | null; readonly name: string }

export type NotCheckedCode =
  | 'hidden-rows' | 'locked' | 'no-permission' | 'too-large' | 'too-slow'
  | 'muted' | 'other-database' | 'unsupported' | 'failed';

export interface NotChecked {
  readonly table: TableRef;
  readonly code: NotCheckedCode;
  /** One plain sentence for a person. Never contains a password or a row's contents. */
  readonly reason: string;
}

export interface TableRows {
  readonly table: TableRef;
  readonly columns: readonly string[];
  /** Each column's type as the database names it, in the order of `columns`. A changed type gets a note. */
  readonly types?: readonly string[];
  /** For a partitioned table: a lasting id for each part, so that a newly attached part can be noticed. */
  readonly partitions?: readonly string[];
  /** Primary key columns in key order. Empty when the table has none. */
  readonly key: readonly string[];
  /** One entry per row, in the order of `columns`. */
  readonly rows: readonly (readonly Value[])[];
}

/** A link the database itself declares (a foreign key). */
export interface Link {
  readonly from: TableRef; readonly fromColumns: readonly string[];
  readonly to: TableRef; readonly toColumns: readonly string[];
}

/** Everything one look at the database found. Every table is in `tables` or in `notChecked`. */
export interface Reading {
  readonly database: 'postgres' | 'sqlite';
  /** Milliseconds since 1970, when the consistent view was taken. */
  readonly at: number;
  readonly tables: readonly TableRows[];
  readonly notChecked: readonly NotChecked[];
  readonly links: readonly Link[];
  /** Views hold no rows of their own. They are listed so that nobody looks for them. */
  readonly views: readonly TableRef[];
  readonly notes: readonly string[];
}

export type Row = Readonly<Record<string, Value>>;

interface ChangeBase {
  readonly table: TableRef;
  /** Null when the table has no primary key. */
  readonly key: Row | null;
}
export type Change = ChangeBase & (
  | { readonly kind: 'added'; readonly before: null; readonly after: Row }
  | { readonly kind: 'removed'; readonly before: Row; readonly after: null }
  | { readonly kind: 'changed'; readonly before: Row; readonly after: Row; readonly changedColumns: readonly string[] }
);

export interface Finding {
  readonly rule: 'same-row-added-twice';
  readonly table: TableRef;
  /** Positions in `Result.changes`. */
  readonly changes: readonly number[];
  readonly message: string;
}

export const FORMAT = 1;

export interface Result {
  /** Raised when a reader of older results would misunderstand a newer one. */
  readonly format: typeof FORMAT;
  readonly database: Reading['database'];
  readonly from: number;
  readonly to: number;
  readonly checked: readonly { readonly table: TableRef; readonly rowsBefore: number; readonly rowsAfter: number }[];
  readonly notChecked: readonly NotChecked[];
  readonly views: readonly TableRef[];
  readonly changes: readonly Change[];
  readonly links: readonly Link[];
  readonly findings: readonly Finding[];
  readonly notes: readonly string[];
}

/** Two tables are the same only if both parts match. Safe for names that contain dots. */
export const tableId = (t: TableRef): string => JSON.stringify([t.schema, t.name]);

export const tableName = (t: TableRef): string => (t.schema === null ? t.name : `${t.schema}.${t.name}`);

/**
 * Lists every way a Result breaks the promise "each table is checked, or named as not checked".
 * `known` is every table seen in either reading. An empty list means the Result may be shown.
 */
export function problems(result: Result, known: readonly TableRef[]): string[] {
  const found: string[] = [];
  const checked = new Set<string>();
  const notChecked = new Set<string>();
  for (const { table } of result.checked) {
    if (checked.has(tableId(table))) found.push(`${tableName(table)} is listed as checked twice`);
    checked.add(tableId(table));
  }
  for (const { table, reason } of result.notChecked) {
    const id = tableId(table);
    if (notChecked.has(id)) found.push(`${tableName(table)} is listed as not checked twice`);
    if (checked.has(id)) found.push(`${tableName(table)} is listed as both checked and not checked`);
    if (reason.trim() === '') found.push(`${tableName(table)} is not checked, but no reason is given`);
    notChecked.add(id);
  }
  for (const table of known) {
    const id = tableId(table);
    if (!checked.has(id) && !notChecked.has(id)) found.push(`${tableName(table)} is missing from the result`);
  }
  for (const c of result.changes) {
    if (!checked.has(tableId(c.table))) found.push(`${tableName(c.table)} has a change but is not listed as checked`);
    if (c.kind !== 'changed') continue;
    if (c.changedColumns.length === 0) found.push(`${tableName(c.table)} has a changed row with no changed column`);
    for (const column of c.changedColumns) {
      if (!Object.hasOwn(c.before, column) || !Object.hasOwn(c.after, column) || c.before[column] === c.after[column]) {
        found.push(`${tableName(c.table)} names "${column}" as changed, but it did not change`);
      }
    }
  }
  for (const view of result.views) {
    if (checked.has(tableId(view)) || notChecked.has(tableId(view))) found.push(`${tableName(view)} is listed as a view and as a table`);
  }
  for (const f of result.findings) {
    const rows = new Set(f.changes);
    if (rows.size < 2 || rows.size !== f.changes.length) found.push(`a finding about ${tableName(f.table)} needs at least two different rows`);
    for (const i of rows) {
      const change = result.changes[i];
      if (!change) found.push(`a finding about ${tableName(f.table)} points at a change that does not exist`);
      else if (tableId(change.table) !== tableId(f.table)) found.push(`a finding about ${tableName(f.table)} points at a row of ${tableName(change.table)}`);
    }
  }
  return found;
}

/**
 * A database on this computer, fully worked out. A reader connects to exactly this and must not
 * fill anything in from the environment, a service file or the original text.
 */
export type Database = PostgresDatabase | SqliteDatabase;
export interface PostgresDatabase {
  readonly kind: 'postgres';
  /** Loopback IP addresses to try in this order, or one absolute path of a socket folder. Never a name. */
  readonly hosts: readonly string[];
  readonly port: number;
  readonly user: string;
  readonly database: string;
  /** A function, so that printing or saving this object can't show it. */
  readonly password: () => string | undefined;
  /** The certificate isn't checked: the connection never leaves this computer. */
  readonly ssl: false | { readonly rejectUnauthorized: false };
}
export interface SqliteDatabase {
  readonly kind: 'sqlite';
  /** Absolute path. Not a URI. */
  readonly file: string;
}

export interface ReadOptions {
  /** Tables the user muted. They are not read, and are named as not checked. */
  readonly muted?: readonly TableRef[];
  /** Tables the user asked for by name. Time limits don't apply to them. */
  readonly noTimeLimit?: readonly TableRef[];
}

/**
 * What every database reader offers. `readers/postgres/index.ts` exports `openPostgres(database)` and
 * `readers/sqlite/index.ts` exports `openSqlite(database)`; both return a promise of a Reader.
 *
 * - A reader never writes, and holds no transaction or lock between two reads.
 * - One read is one consistent view of the database.
 * - A table that can't be read becomes a `notChecked` entry. Only a lost connection makes `read` fail.
 */
export interface Reader {
  /** Can fail with `NoRoom`. */
  read(options?: ReadOptions): Promise<Reading>;
  /** Not every database has one. Without it, a session reads on request or on a timer. Can fail with `NoRoom`. */
  openSignal?(): Promise<ActivitySignal>;
  /** Drops every connection at once, before the program is paused. The next reading connects anew. */
  letGo?(): void;
  close(): Promise<void>;
}

/** The database has no connection to spare. Using the last one could make the app's next one fail. */
export class NoRoom extends Error {}

/** Tells only WHEN to read. What changed always comes from two full readings. */
export interface ActivitySignal {
  /** Milliseconds to leave between two looks at least, if a look is not free for the app. */
  readonly pace?: number;
  /** Differs from the look before if anything may have been committed. Fails if the connection is lost, or with `NoRoom`. */
  look(): Promise<string>;
  close(): Promise<void>;
}

/**
 * `core/compare.ts` exports `compare(before: Reading, after: Reading): Result`. Its rules:
 *
 * - Rows are matched by primary key. A changed key is one row removed and one added.
 * - Without a key, or if the key differs between the readings, whole rows are matched, counting duplicates.
 * - A table not checked in either reading is not checked in the Result.
 * - A table present in only one reading may be new, renamed or dropped: its rows are added or removed, with a note.
 * - Changes keep the table order of the readings, then: removed, changed, added.
 */
export type Compare = (before: Reading, after: Reading) => Result;
