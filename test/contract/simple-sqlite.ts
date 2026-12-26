/** A small SQLite reader for the self-check only. Each fault turns one part of it wrong. */
import { existsSync, openSync, closeSync, readSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { tableId, type Database, type Link, type NotChecked, type Reader, type TableRef, type TableRows, type Value } from '../../src/core/result.ts';

export interface SqliteFaults {
  /** Each table shows a different moment. */
  separateMoments?: boolean;
  staysOpen?: boolean;
  /** Writes numbers with 15 digits, as older versions of SQLite do by themselves. */
  shortensNumbers?: boolean;
  /** Cuts text at a zero character, as older versions of Node do by themselves. */
  cutsText?: boolean;
  /** Shows bytes that are not text as Node returns them: replaced by a sign. */
  trustsText?: boolean;
  /** Turns binary data into text, which merges bytes that are not text. */
  decodesBinary?: boolean;
  /** Opens the file in the normal way, which can leave new files beside it. */
  leavesFiles?: boolean;
  /** Writes to the database. */
  leavesMark?: boolean;
  /** Skips tables that need special treatment, without a word. */
  skipsVirtual?: boolean;
  /** Leaves out generated columns, as PRAGMA table_info does. */
  forgetsGenerated?: boolean;
  /** Takes a link as it is written, without filling in what SQLite leaves out. */
  copiesLinksRaw?: boolean;
  /** Says nothing was found when the file is busy. */
  hidesBusy?: boolean;
  /** Fails when the file is busy, although it knows the tables. */
  forgetsKnown?: boolean;
  /** Passes on SQLite's own error text. */
  repeatsErrors?: boolean;
  /** Shows a number and the same digits as text alike. */
  mixesTypes?: boolean;
  /** Says nothing about the storage tables of search tables. */
  forgetsStorage?: boolean;
  /** Believes a search table that shows its text as missing. */
  trustsTextless?: boolean;
}

const id = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** Text that would look the same as a number, a binary value or quoted text in a column of this type. */
function confusing(v: string, type: string): boolean {
  if (/^'*X'([0-9A-F]{2})*'+$/.test(v)) return true;
  if (/CHAR|CLOB|TEXT/i.test(type) && !/INT/i.test(type)) return false;
  if (/^'*-?Infinity'*$/.test(v)) return true;
  return /^(BLOB)?$/i.test(type) && (/^'.*'$/s.test(v) || /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(v));
}

/** An idle WAL file can only be read without creating files if it is opened as unchangeable. */
function place(file: string): string | URL {
  const head = Buffer.alloc(20);
  const handle = openSync(file, 'r');
  readSync(handle, head, 0, 20, 0);
  closeSync(handle);
  return head[18] === 2 && !existsSync(`${file}-wal`) ? new URL(`${pathToFileURL(file).href}?immutable=1`) : file;
}

export async function openSimpleSqlite(database: Database, faults: SqliteFaults = {}): Promise<Reader> {
  if (database.kind !== 'sqlite') throw new Error('This reader is for SQLite.');
  const { file } = database;
  const open: DatabaseSync[] = [];
  let known: TableRef[] = [];

  const text = (v: unknown): Value => {
    if (v === null) return null;
    if (v instanceof Uint8Array) return faults.decodesBinary ? Buffer.from(v).toString() : `X'${Buffer.from(v).toString('hex').toUpperCase()}'`;
    return typeof v === 'number' && Number.isInteger(v) ? v.toFixed(1) : String(v);
  };

  /** Node cuts text at a zero character and replaces bytes that are not text, so then the bytes are shown. */
  const exact = (v: unknown, bytes: unknown, type: string): Value => {
    const shown = text(v);
    if (typeof v !== 'string') return shown;
    if (faults.cutsText) return v.split('\0')[0]!;
    if (!faults.trustsText && Buffer.from(v).toString('hex').toUpperCase() !== bytes) return `${shown} (bytes ${String(bytes)})`;
    return !faults.mixesTypes && confusing(v, type) ? `'${v}'` : v;
  };

  function readTable(db: DatabaseSync, table: TableRef): TableRows {
    const info = db.prepare(`PRAGMA table_xinfo(${id(table.name)})`).all().filter((c) => c['hidden'] !== 1 && !(faults.forgetsGenerated && c['hidden'] !== 0));
    const columns = info.map((c) => c['name'] as string);
    const strict = db.prepare('SELECT strict FROM pragma_table_list WHERE schema = \'main\' AND name = ?').get(table.name)!['strict'] === 1;
    const types = info.map((c) => (strict && c['type'] === 'ANY' ? '' : String(c['type'])));
    const key = info.filter((c) => c['pk'] !== 0).sort((a, b) => Number(a['pk']) - Number(b['pk'])).map((c) => c['name'] as string);
    const list = columns.map((c) => (faults.shortensNumbers ? `CASE typeof(${id(c)}) WHEN 'real' THEN CAST(printf('%.15g', ${id(c)}) AS real) ELSE ${id(c)} END` : id(c)));
    const query = db.prepare(`SELECT ${[...list, ...columns.map((c) => `hex(${id(c)})`)].join(', ')} FROM ${id(table.name)}`);
    query.setReadBigInts(true);
    query.setReturnArrays(true);
    return { table, columns, types: info.map((c) => String(c['type'])), key, rows: (query.all() as unknown as unknown[][]).map((r) => list.map((_, i) => exact(r[i], r[list.length + i], types[i]!))) };
  }

  function readLinks(db: DatabaseSync, tables: readonly TableRows[]): Link[] {
    return tables.flatMap(({ table }) => {
      const parts = db.prepare(`PRAGMA foreign_key_list(${id(table.name)})`).all().sort((a, b) => Number(a['seq']) - Number(b['seq']));
      return [...new Set(parts.map((p) => p['id']))].map((link): Link => {
        const mine = parts.filter((p) => p['id'] === link);
        const written = mine[0]!['table'] as string;
        const target = tables.find((x) => x.table.name.toLowerCase() === written.toLowerCase());
        const named = mine.map((p) => p['to'] as string | null);
        return {
          from: table, fromColumns: mine.map((p) => p['from'] as string),
          to: faults.copiesLinksRaw ? { schema: null, name: written } : target?.table ?? { schema: null, name: written },
          toColumns: named.includes(null) && !faults.copiesLinksRaw ? target?.key ?? [] : named.map(String),
        };
      });
    });
  }

  return {
    async read(options = {}) {
      const muted = new Set(options.muted?.map(tableId));
      const db = new DatabaseSync(faults.leavesFiles ? file : place(file), { readOnly: !faults.leavesMark, timeout: 1000 });
      open.push(db);
      const at = Date.now();
      try {
        if (faults.leavesMark) db.exec('PRAGMA user_version = 7');
        if (!faults.separateMoments) db.exec('BEGIN');
        const found = db.prepare("SELECT name, type FROM pragma_table_list WHERE schema = 'main' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").all() as { name: string; type: string }[];
        const tables: TableRows[] = [];
        const notChecked: NotChecked[] = [];
        const notes: string[] = [];
        const storageOf = (name: string): string[] => found.filter((f) => f.type === 'shadow' && f.name.startsWith(`${name}_`)).map((f) => f.name);
        for (const { name, type } of found) {
          const table: TableRef = { schema: null, name };
          if (type === 'view' || type === 'shadow' || (type === 'virtual' && faults.skipsVirtual)) continue;
          if (muted.has(tableId(table))) notChecked.push({ table, code: 'muted', reason: 'muted by you' });
          else {
            const storage = type === 'virtual' && !faults.forgetsStorage ? storageOf(name) : [];
            try {
              const { sql } = db.prepare('SELECT sql FROM main.sqlite_schema WHERE name = ?').get(name) as { sql: string };
              if (type === 'virtual' && !faults.trustsTextless && /content\s*=\s*(''|"")/i.test(sql)) throw new Error('It keeps no text.');
              tables.push(readTable(db, table));
              if (storage.length > 0) notes.push(`${storage.join(', ')} belong to the search table ${name}.`);
            } catch {
              for (const t of [name, ...storage]) notChecked.push({ table: { schema: null, name: t }, code: 'failed', reason: 'it could not be read' });
            }
          }
          if (faults.separateMoments) await nextTurn();
        }
        const links = readLinks(db, tables);
        known = [...tables, ...notChecked].map((x) => x.table);
        return { database: 'sqlite', at, tables, notChecked, links, views: found.filter((f) => f.type === 'view').map((f) => ({ schema: null, name: f.name })), notes };
      } catch (error) {
        if (faults.hidesBusy) return { database: 'sqlite', at, tables: [], notChecked: [], links: [], views: [], notes: [] };
        if (faults.repeatsErrors) throw error;
        if (known.length === 0 || faults.forgetsKnown) throw new Error('Another program is using the database file, so try again in a moment.');
        return { database: 'sqlite', at, tables: [], notChecked: known.map((table) => ({ table, code: 'locked', reason: 'another program has locked the file' })), links: [], views: [], notes: [] };
      } finally {
        if (!faults.staysOpen) { open.pop(); db.close(); }
      }
    },
    async close() { for (const db of open.splice(0)) db.close(); },
  };
}
