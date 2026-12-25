import type pg from 'pg';
import type { Link, NotChecked, NotCheckedCode, TableRef } from '../../core/result.ts';

const PAGE = 8192;
const SMALL_ROW = 50;

/** `number` is the column's place in Postgres's own list. It stays the same when a column is renamed. */
export interface Column { readonly name: string; readonly type: string; readonly number: number }

/** A table to read. `members` are the tables that hold its rows: itself, or itself and its partitions. */
export interface Source {
  readonly table: TableRef;
  readonly oid: string;
  readonly columns: readonly Column[];
  readonly key: readonly string[];
  readonly partitioned: boolean;
  readonly members: readonly string[];
  readonly roughRows: number | undefined;
  /** Rough size in bytes, only good for reading small tables first. */
  readonly roughSize: number;
}

export interface Catalog {
  readonly sources: readonly Source[];
  readonly notChecked: readonly NotChecked[];
  readonly views: readonly TableRef[];
  readonly links: readonly Link[];
  readonly notes: readonly string[];
}

interface Relation {
  oid: string; schema: string; name: string; kind: 'r' | 'p' | 'f' | 'v' | 'm';
  is_partition: boolean; is_temporary: boolean; is_filled: boolean; counted_rows: number; live_rows: number; pages: number; parent: string | null;
  columns: Column[]; key: string[];
}

// Postgres numbers its own tables below 16384. Going by schema instead would hide a table that somebody put
// among them.
const RELATIONS = `
SELECT c.oid::text AS oid, n.nspname AS schema, c.relname AS name, c.relkind AS kind,
  c.relispartition AS is_partition, c.relpersistence = 't' AS is_temporary, c.relispopulated AS is_filled,
  c.reltuples::float8 AS counted_rows, pg_stat_get_live_tuples(c.oid)::float8 AS live_rows,
  c.relpages + COALESCE((SELECT s.relpages FROM pg_catalog.pg_class s WHERE s.oid = c.reltoastrelid), 0) AS pages,
  (SELECT i.inhparent::text FROM pg_catalog.pg_inherits i WHERE i.inhrelid = c.oid AND c.relispartition LIMIT 1) AS parent,
  COALESCE((SELECT json_agg(json_build_object('name', a.attname, 'type', format_type(a.atttypid, a.atttypmod), 'number', a.attnum) ORDER BY a.attnum) FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped), '[]') AS columns,
  COALESCE((SELECT json_agg(a.attname ORDER BY k.place) FROM pg_catalog.pg_index i
    CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, place)
    JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
    WHERE i.indrelid = c.oid AND i.indisprimary AND k.place <= i.indnkeyatts), '[]') AS key
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p', 'f', 'v', 'm')
  AND c.oid >= 16384 AND n.nspname !~ '^pg_toast'
ORDER BY n.nspname, c.relname`;

// conparentid: Postgres repeats a link for each partition; only the declared one is wanted.
const LINKS = `
SELECT fn.nspname AS from_schema, f.relname AS from_name, tn.nspname AS to_schema, t.relname AS to_name,
  (SELECT json_agg(a.attname ORDER BY k.place) FROM unnest(o.conkey) WITH ORDINALITY AS k(attnum, place)
    JOIN pg_catalog.pg_attribute a ON a.attrelid = o.conrelid AND a.attnum = k.attnum) AS from_columns,
  (SELECT json_agg(a.attname ORDER BY k.place) FROM unnest(o.confkey) WITH ORDINALITY AS k(attnum, place)
    JOIN pg_catalog.pg_attribute a ON a.attrelid = o.confrelid AND a.attnum = k.attnum) AS to_columns
FROM pg_catalog.pg_constraint o
  JOIN pg_catalog.pg_class f ON f.oid = o.conrelid JOIN pg_catalog.pg_namespace fn ON fn.oid = f.relnamespace
  JOIN pg_catalog.pg_class t ON t.oid = o.confrelid JOIN pg_catalog.pg_namespace tn ON tn.oid = t.relnamespace
WHERE o.contype = 'f' AND o.conparentid = 0
ORDER BY fn.nspname, f.relname, o.conname`;

/** Sorts everything in the database into: to read, can't be read, or holds no rows. */
export async function readCatalog(client: pg.Client): Promise<Catalog> {
  const { rows: relations } = await client.query<Relation>(RELATIONS);
  const { rows: links } = await client.query<{ from_schema: string; from_name: string; to_schema: string; to_name: string; from_columns: string[]; to_columns: string[] }>(LINKS);
  const { rows: [has] } = await client.query<{ large_objects: boolean; login_trigger: boolean }>(`SELECT EXISTS (SELECT FROM pg_catalog.pg_largeobject_metadata) AS large_objects,
    EXISTS (SELECT FROM pg_catalog.pg_event_trigger WHERE evtevent = 'login' AND evtenabled IN ('O', 'A')) AS login_trigger`);

  const family = familyOf(relations);
  const sources: Source[] = [];
  const notChecked: NotChecked[] = [];
  const views: TableRef[] = [];
  const notes: string[] = [];
  if (has!.login_trigger) notes.push('This database runs a trigger at every login. RowRipple logs in for each reading, so rows that this trigger writes can be listed here too.');
  for (const r of relations) {
    const table = { schema: r.schema, name: r.name };
    if (r.kind === 'v') { views.push(table); continue; }
    // A partitioned table is read once, through its top table.
    if (r.is_partition) continue;
    const members = r.kind === 'p' ? family(r) : [r];
    const obstacle = unreadable(r, members);
    if (obstacle) { notChecked.push({ table, ...obstacle }); continue; }
    if (r.kind === 'p') notes.push(`${r.schema}.${r.name} is split into partitions (${members.length - 1}). Their rows are listed under ${r.schema}.${r.name}.`);
    sources.push({
      table, oid: r.oid, columns: r.columns, key: r.key, partitioned: r.kind === 'p', members: members.map((m) => m.oid),
      ...roughly(members),
    });
  }
  if (has!.large_objects) notChecked.push({ table: { schema: 'pg_catalog', name: 'pg_largeobject' }, code: 'unsupported', reason: 'large objects are not compared' });
  return {
    sources, notChecked, views, notes,
    links: links.map((l) => ({
      from: { schema: l.from_schema, name: l.from_name }, fromColumns: l.from_columns,
      to: { schema: l.to_schema, name: l.to_name }, toColumns: l.to_columns,
    })),
  };
}

/**
 * Taken from what Postgres last noted, because asking for the real size would wait for locks. A new table
 * may not have been counted yet; then the running count of its rows has to do.
 */
function roughly(members: readonly Relation[]): { roughRows: number | undefined; roughSize: number } {
  const parts = members.filter((m) => m.kind !== 'p');
  const rowsIn = (m: Relation): number => (m.counted_rows < 0 ? m.live_rows : m.counted_rows);
  const rows = Math.round(parts.reduce((sum, m) => sum + rowsIn(m), 0));
  const size = parts.reduce((sum, m) => sum + Math.max(m.pages * PAGE, m.live_rows * SMALL_ROW), 0);
  return { roughRows: rows > 0 || parts.every((m) => m.counted_rows >= 0) ? rows : undefined, roughSize: size };
}

function familyOf(relations: readonly Relation[]): (r: Relation) => Relation[] {
  const children = new Map<string, Relation[]>();
  for (const r of relations) if (r.parent !== null) children.set(r.parent, [...(children.get(r.parent) ?? []), r]);
  const family = (r: Relation): Relation[] => [r, ...(children.get(r.oid) ?? []).flatMap(family)];
  return family;
}

function unreadable(r: Relation, members: readonly Relation[]): { code: NotCheckedCode; reason: string } | undefined {
  if (r.kind === 'f') return { code: 'other-database', reason: 'its rows are in another database' };
  if (members.some((m) => m.kind === 'f')) return { code: 'other-database', reason: 'some of its partitions are in another database, so none of its rows are read' };
  if (r.is_temporary) return { code: 'unsupported', reason: 'only the connection that made this temporary table can read it' };
  if (!r.is_filled) return { code: 'unsupported', reason: 'this materialized view has not been filled yet' };
  return undefined;
}
