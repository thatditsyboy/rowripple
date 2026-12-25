import type { DatabaseSync } from './driver.ts';
import { sqlite } from './driver.ts';
import { fold, quoteName, tokens } from './sql.ts';

/** What SQLite makes for a special table such as a search table. */
export interface Special {
  /** Why the table can't be read. */
  readonly problem?: string;
  /** The columns of each internal storage table, by its name in small letters. */
  readonly storage: ReadonlyMap<string, string>;
}

const seen = new Map<string, Special>();

/**
 * A name alone doesn't tell storage from a table of the app: an app may have its own page_stat beside
 * a search table called page. So SQLite makes the same special table again, empty and in memory. What
 * appears there is storage. Whether it keeps its text can be seen the same way, however it is defined.
 */
export function special(sql: string): Special {
  const known = seen.get(sql);
  if (known) return known;
  const made = inspect(sql);
  seen.set(sql, made);
  return made;
}

function inspect(sql: string): Special {
  const [create, virtual, , name = '', , module = 'unknown'] = tokens(sql);
  const none = new Map<string, string>();
  const isSearch = /^fts[345]$/i.test(module);
  if (!/^create virtual$/i.test(`${create} ${virtual}`) || !(isSearch || /^(rtree|rtree_i32|geopoly)$/i.test(module))) {
    return { problem: `it is a special table of the type "${module}", which can't be read reliably`, storage: none };
  }
  const db = new (sqlite().DatabaseSync)(':memory:');
  try {
    db.prepare(sql).run();
    const storage = new Map(db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND rootpage > 0").all()
      .map((r) => [fold(String(r['name'])), columnsPart(String(r['sql']))]));
    if (isSearch && !keepsText(db, name)) return { problem: 'it is a search table that keeps no text of its own, or not all of it', storage };
    return { storage };
  } catch {
    return { problem: `it is a search table whose definition doesn't work outside the app`, storage: none };
  } finally { db.close(); }
}

/** A search table stores the text of its first column in a column whose name starts with c0, and so on. */
function keepsText(db: DatabaseSync, name: string): boolean {
  const columns = (table: string) => db.prepare(`PRAGMA table_xinfo(${quoteName(table)})`).all();
  const stored = columns(`${name}_content`).map((c) => /^c(\d+)/.exec(String(c['name']))?.[1]);
  return columns(name).filter((c) => c['hidden'] !== 1).every((_, i) => stored.includes(String(i)));
}

/** A table's definition without its name, which SQLite quotes differently after a renaming. */
export const columnsPart = (sql: string): string => sql.replace(/^CREATE TABLE ("(?:[^"]|"")*"|'(?:[^']|'')*'|[^\s("']+)\s*/, '');
