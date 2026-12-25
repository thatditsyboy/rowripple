import type { Link, NotChecked, TableRef } from '../../core/result.ts';
import type { DatabaseSync } from './driver.ts';
import { quoteName, type Column } from './rows.ts';

export interface Source {
  readonly table: TableRef;
  readonly columns: readonly Column[];
  readonly key: readonly string[];
}

export interface Catalog {
  /** Tables to read. */
  readonly names: readonly string[];
  readonly notChecked: readonly NotChecked[];
  readonly views: readonly TableRef[];
  /** Internal storage tables, by the search table or other special table they belong to. */
  readonly storage: ReadonlyMap<string, readonly string[]>;
}

export const refTo = (name: string): TableRef => ({ schema: null, name });

export function readCatalog(db: DatabaseSync): Catalog {
  const definitions = new Map(db.prepare('SELECT name, sql FROM main.sqlite_schema').all().map((r) => [r['name'], String(r['sql'] ?? '')]));
  const found = db.prepare('PRAGMA main.table_list').all().map((r) => ({ name: String(r['name']), type: r['type'] }))
    .filter((t) => t.name !== 'sqlite_schema').sort((a, b) => (a.name < b.name ? -1 : 1));
  const virtual = found.filter((t) => t.type === 'virtual').map((t) => t.name);
  const names: string[] = [];
  const notChecked: NotChecked[] = [];
  const storage = new Map<string, string[]>();
  for (const { name, type } of found) {
    if (type === 'view') continue;
    // SQLite names them after their owner, with one more word: pages_data belongs to pages.
    const owner = type === 'shadow' ? sameName(virtual, name.slice(0, name.lastIndexOf('_'))) : undefined;
    if (owner !== undefined) {
      storage.set(owner, [...storage.get(owner) ?? [], name]);
      continue;
    }
    const reason = /^sqlite_/i.test(name) ? "it is SQLite's own bookkeeping, not a table of the app"
      : type === 'virtual' ? whyNotVirtual(definitions.get(name) ?? '') : undefined;
    if (reason) notChecked.push({ table: refTo(name), code: 'unsupported', reason });
    else names.push(name);
  }
  return { names, notChecked, storage, views: found.filter((t) => t.type === 'view').map((t) => refTo(t.name)) };
}

/** SQLite ignores capitals in names, but only for the letters A to Z. */
const fold = (name: string): string => name.replace(/[A-Z]/g, (c) => c.toLowerCase());
const sameName = (names: readonly string[], written: string): string | undefined => names.find((n) => fold(n) === fold(written));

function whyNotVirtual(sql: string): string | undefined {
  const [, module = 'unknown', rest = ''] = /^CREATE\s+VIRTUAL\s+TABLE\s+(?:"(?:[^"]|"")*"|'(?:[^']|'')*'|`(?:[^`]|``)*`|\[[^\]]*\]|[^\s"'`[]+)\s*USING\s*["'`[]?(\w+)([\s\S]*)/i.exec(sql) ?? [];
  if (/^(rtree|rtree_i32|geopoly)$/i.test(module)) return undefined;
  if (!/^fts[345]$/i.test(module)) return `it is a special table of the type "${module}", which can't be read reliably`;
  return /[(,]\s*content\s*=/i.test(rest) ? 'it is a search table that keeps no text of its own' : undefined;
}

export function readSource(db: DatabaseSync, name: string): Source {
  // Hidden 1 marks the inputs of a special table, which aren't stored. 2 and 3 are generated columns.
  const info = columnInfo(db, name).filter((c) => c.hidden !== 1);
  return {
    table: refTo(name),
    columns: info.map((c) => ({ name: c.name, textOnly: /CHAR|CLOB|TEXT/i.test(c.type) && !/INT/i.test(c.type) })),
    key: keyOf(info),
  };
}

interface ColumnInfo { readonly name: string; readonly type: string; readonly pk: number; readonly hidden: number }
const columnInfo = (db: DatabaseSync, name: string): ColumnInfo[] =>
  db.prepare(`PRAGMA main.table_xinfo(${quoteName(name)})`).all() as unknown as ColumnInfo[];
/** Empty for a table that doesn't exist or whose special type is not available here. */
function columnsIfReadable(db: DatabaseSync, name: string): ColumnInfo[] {
  try { return columnInfo(db, name); } catch { return []; }
}
const keyOf = (info: readonly ColumnInfo[]): string[] => info.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);

/** The declared links, with every name spelled as in the catalog. */
export function readLinks(db: DatabaseSync, names: readonly string[]): { links: Link[]; notes: string[] } {
  const links: Link[] = [];
  const notes: string[] = [];
  for (const name of names) {
    const parts = db.prepare(`PRAGMA main.foreign_key_list(${quoteName(name)})`).all() as unknown as { id: number; seq: number; table: string; from: string; to: string | null }[];
    for (const id of new Set(parts.map((p) => p.id))) {
      const mine = parts.filter((p) => p.id === id).sort((a, b) => a.seq - b.seq);
      const target = sameName(names, mine[0]!.table) ?? mine[0]!.table;
      const info = columnsIfReadable(db, target);
      const known = info.map((c) => c.name);
      // Without a column name, a link points at the primary key.
      const toColumns = mine.flatMap(({ to }, i) => (to === null ? keyOf(info)[i] ?? [] : sameName(known, to) ?? to));
      if (toColumns.length === mine.length) links.push({ from: refTo(name), fromColumns: mine.map((p) => p.from), to: refTo(target), toColumns });
      else notes.push(`${name} declares a link to ${target}, which has no matching primary key. The link is not shown.`);
    }
  }
  return { links, notes };
}
