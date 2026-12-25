import type { Link, NotChecked, TableRef } from '../../core/result.ts';
import type { DatabaseSync } from './driver.ts';
import { columnsPart, special } from './search.ts';
import { fold, quoteName, tokens } from './sql.ts';

/** Under this name the user's file is attached. */
export const APP = 'app';

export interface Column {
  readonly name: string;
  readonly type: string;
  /** SQLite turns numbers into text here, so digits are always text. */
  readonly textOnly: boolean;
}

export interface Source {
  readonly table: TableRef;
  readonly columns: readonly Column[];
  readonly key: readonly string[];
  /** Computed columns that are left out, because working them out could take very long. */
  readonly leftOut: readonly string[];
}

export interface Catalog {
  /** Definitions of the tables to read, by name. */
  readonly tables: ReadonlyMap<string, string>;
  readonly notChecked: readonly NotChecked[];
  readonly views: readonly TableRef[];
  /** Internal storage tables, by the search table or other special table they belong to. */
  readonly storage: ReadonlyMap<string, readonly string[]>;
}

export const refTo = (name: string): TableRef => ({ schema: null, name });

/** Reads only the list that SQLite stores. Asking SQLite about its tables would also work out every view. */
export function readCatalog(db: DatabaseSync): Catalog {
  const found = (db.prepare(`SELECT name, type, rootpage, sql FROM ${APP}.sqlite_schema WHERE type IN ('table', 'view') ORDER BY name`).all() as unknown as { name: unknown; type: string; rootpage: number; sql: unknown }[])
    .map((r) => ({ name: String(r.name), sql: String(r.sql ?? ''), type: r.type === 'view' ? 'view' : r.rootpage ? 'table' : 'special' }));
  const owners = new Map<string, { owner: string; columns: string }>();
  const notChecked: NotChecked[] = [];
  const tables = new Map<string, string>();
  for (const { name, sql } of found.filter((t) => t.type === 'special')) {
    const { problem, storage } = special(sql);
    for (const [part, columns] of storage) owners.set(part, { owner: name, columns });
    if (problem) notChecked.push({ table: refTo(name), code: 'unsupported', reason: problem });
  }
  const refused = new Set(notChecked.map((n) => n.table.name));
  const storage = new Map<string, string[]>();
  for (const { name, sql, type } of found) {
    if (type === 'view' || refused.has(name)) continue;
    const part = type === 'table' ? owners.get(fold(name)) : undefined;
    if (part && part.columns === columnsPart(sql)) storage.set(part.owner, [...storage.get(part.owner) ?? [], name]);
    else if (/^sqlite_/i.test(name)) notChecked.push({ table: refTo(name), code: 'unsupported', reason: "it is SQLite's own bookkeeping, not a table of the app" });
    else tables.set(name, sql);
  }
  return { tables, notChecked, storage, views: found.filter((t) => t.type === 'view').map((t) => refTo(t.name)) };
}

interface ColumnInfo { readonly name: string; readonly type: string; readonly pk: number; readonly hidden: number }
/** What the numbers in `hidden` mean. A stored computed column has 3, and is read like any other. */
const INPUT_ONLY = 1;
const COMPUTED = 2;

export function readSource(db: DatabaseSync, name: string, sql: string): Source {
  const info = columnInfo(db, name).filter((c) => c.hidden !== INPUT_ONLY);
  const computed = info.filter((c) => c.hidden === COMPUTED).map((c) => c.name);
  const leftOut = computed.length > 0 && !areQuick(db, name, sql, computed) ? computed : [];
  return {
    table: refTo(name), leftOut, key: keyOf(info),
    columns: info.filter((c) => !leftOut.includes(c.name)).map((c) => ({ name: c.name, type: String(c.type), textOnly: /CHAR|CLOB|TEXT/i.test(c.type) && !/INT/i.test(c.type) })),
  };
}

/** Functions that take no longer than their input is long, and whose result is not much longer. */
const QUICK = /^(json_extract|->>?|json_type|json_valid|json_array_length|coalesce|ifnull|nullif|iif|lower|upper|substr|substring|length|octet_length|round|abs|sign|floor|ceil|ceiling|typeof|unicode|date|time|datetime|julianday|unixepoch|strftime|min|max|[lr]?trim\(1\)$)(\(|$)/;
const MOST_STEPS = 1000;
/** Joining a long text to itself costs the square of the number of parts. A full name needs two joins. */
const MOST_JOINS = 10;

/** A computed column is worked out while it is read, and nothing can stop SQLite once it has started. */
function areQuick(db: DatabaseSync, table: string, sql: string, computed: readonly string[]): boolean {
  // Computed columns that build on each other can double the work with each one, even for making the plan.
  const words = tokens(sql).map(fold);
  if (computed.some((c) => words.filter((w) => w === fold(c)).length > 1)) return false;
  try {
    const steps = db.prepare(`EXPLAIN SELECT ${computed.map(quoteName).join(', ')} FROM ${APP}.${quoteName(table)} NOT INDEXED`).all();
    return steps.length <= MOST_STEPS && steps.filter((s) => s['opcode'] === 'Concat').length <= MOST_JOINS && steps.every((s) => !/Func/.test(String(s['opcode'])) || QUICK.test(String(s['p4'])));
  } catch { return false; } // The column needs a function that only the app has.
}

const columnInfo = (db: DatabaseSync, name: string): ColumnInfo[] =>
  db.prepare(`PRAGMA ${APP}.table_xinfo(${quoteName(name)})`).all() as unknown as ColumnInfo[];
const keyOf = (info: readonly ColumnInfo[]): string[] => info.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);

/** The declared links between the tables with these names, with every name spelled as in the catalog. */
export function readLinks(db: DatabaseSync, names: readonly string[]): { links: Link[]; notes: string[] } {
  const spelled = new Map(names.map((n) => [fold(n), n]));
  const links: Link[] = [];
  const notes: string[] = [];
  for (const name of names) {
    const parts = db.prepare(`PRAGMA ${APP}.foreign_key_list(${quoteName(name)})`).all() as unknown as { id: number; seq: number; table: string; from: string; to: string | null }[];
    for (const id of new Set(parts.map((p) => p.id))) {
      const mine = parts.filter((p) => p.id === id).sort((a, b) => a.seq - b.seq);
      const target = spelled.get(fold(mine[0]!.table));
      const info = target === undefined ? [] : columnsIfReadable(db, target);
      // Without a column name, a link points at the primary key.
      const toColumns = mine.flatMap(({ to }, i) => (to === null ? keyOf(info)[i] ?? [] : info.find((c) => fold(c.name) === fold(to))?.name ?? to));
      if (toColumns.length === mine.length) links.push({ from: refTo(name), fromColumns: mine.map((p) => p.from), to: refTo(target ?? mine[0]!.table), toColumns });
      else notes.push(`${name} declares a link to ${target ?? mine[0]!.table}, which has no matching primary key. The link is not shown.`);
    }
  }
  return { links, notes };
}

/** Empty for a table whose special type is not available here. */
function columnsIfReadable(db: DatabaseSync, name: string): ColumnInfo[] {
  try { return columnInfo(db, name); } catch { return []; }
}
