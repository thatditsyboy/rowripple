/**
 * A story is a random database and a list of random changes. It is only a list of numbers: each one
 * decides one table or one step, whatever came before. That is why steps can be left out to make a
 * failing story shorter, and what is left is still a valid story.
 */
import assert from 'node:assert/strict';
import { tableId, type Change, type Reading, type Row, type TableRef, type Value } from '../../src/core/result.ts';
import { read, type Comparer, type Session, type Trial } from '../contract/harness.ts';
import { plainCompare } from '../contract/plain-compare.ts';
import { randomFrom, type Random } from './random.ts';
import { asReading, at, cloned, complete, freshRow, isLow, LOW, POSTGRES_KINDS, restart, SQLITE_KINDS, withFreeKey, type Column, type Table } from './record.ts';

export interface Story { readonly tables: readonly number[]; readonly steps: readonly number[] }

export function storyFrom(seed: number): Story {
  const random = randomFrom(seed);
  const many = (n: number): number[] => Array.from({ length: n }, () => random.below(2 ** 31));
  return { tables: many(1 + random.below(5)), steps: many(20 + random.below(40)) };
}

const id = (name: string): string => `"${name.replaceAll('"', '""')}"`;
const full = (t: TableRef): string => (t.schema === null ? id(t.name) : `${id(t.schema)}.${id(t.name)}`);
const NAMES = ['plain', 'a.b', 'say "hi"', "it's", 'Mixed Case', 'select', '👍', '$1', 'back\\slash', '__proto__', 'new\nline'];
const SCHEMAS = ['public', 'other', 'a.b', 'Sales'];

/** Work of one connection that is not committed yet. `null` is a table it dropped. */
interface Open { tables: Map<number, Table | null>; locks: boolean; saved: Map<number, Table | null> | null }

export async function play(story: Story, trial: Trial, log: string[]): Promise<void> {
  const { db } = trial;
  const postgres = db.kind === 'postgres';
  const kinds = postgres ? POSTGRES_KINDS : SQLITE_KINDS;
  const committed = new Map<number, Table>();
  const open: (Open | undefined)[] = [undefined, undefined, undefined];
  let made = 0;
  restart();

  const others: Session[] = [await db.session(), await db.session()];
  const sessions: Session[] = [db, ...others];
  const run = async (who: number, sql: string): Promise<void> => {
    log.push(`${who}: ${sql}`);
    await sessions[who]!.run(sql).catch((error: Error) => { throw new Error(`the test itself wrote wrong SQL: ${error.message}\n${sql}`); });
  };

  // ---- What a connection may touch ----

  const heldBy = (uid: number): number => open.findIndex((o) => o?.tables.has(uid));
  /** Tables that no other connection is changing, as this connection sees them. */
  const free = (who: number): Table[] => [...new Set([...committed.keys(), ...(open[who]?.tables.keys() ?? [])])].filter((uid) => [-1, who].includes(heldBy(uid)))
    .map((uid) => (open[who]?.tables.has(uid) ? open[who]!.tables.get(uid)! : committed.get(uid)!)).filter((t) => t !== null);
  /** A copy to change. `keep` makes the change part of the open work, or commits it at once. */
  const keep = (who: number, uid: number, t: Table | null): void => {
    if (open[who]) open[who].tables.set(uid, t);
    else if (t) committed.set(uid, t);
    else committed.delete(uid);
  };
  const structure = (who: number): void => { if (open[who]) open[who].locks = true; };
  const finish = async (who: number, how: 'COMMIT' | 'ROLLBACK'): Promise<void> => {
    const work = open[who]!;
    open[who] = undefined;
    if (how === 'COMMIT') for (const [uid, t] of work.tables) keep(who, uid, t);
    await run(who, how);
  };

  // ---- Making tables ----

  const freshName = (random: Random): string => `${random.pick(NAMES)}${random.chance(20) && made === 0 ? '' : ` ${++made}`}`;
  const freshColumn = (t: Pick<Table, 'columns'>, random: Random): Column => {
    const name = random.pick(['v', 'a.b', 'Mixed', 'order', 'c"q', '__proto__', '👍']);
    return { name: t.columns.some((c) => c.name.toLowerCase() === name.toLowerCase()) ? `${name} ${++made}` : name, kind: random.pick(kinds) };
  };
  const definition = (t: Table): string => {
    const columns = t.columns.map((c) => `${id(c.name)} ${c.kind.name}${c.twiceOf === undefined ? '' : ` GENERATED ALWAYS AS (${id(c.twiceOf)} * 2) STORED`}`);
    const key = t.key.length > 0 ? [`CONSTRAINT ${id(t.keyName!)} PRIMARY KEY (${t.key.map(id).join(', ')})`] : [];
    return `CREATE TABLE ${full(t.ref)} (${[...columns, ...key].join(', ')})`;
  };
  const insert = (t: Table, rows: readonly (readonly Value[])[]): string => {
    const given = t.columns.map((c, i) => [c, i] as const).filter(([c]) => c.twiceOf === undefined);
    return `INSERT INTO ${full(t.ref)} (${given.map(([c]) => id(c.name)).join(', ')}) VALUES ${rows.map((r) => `(${given.map(([c, i]) => (r[i] === null ? 'NULL' : c.kind.sql(r[i]!))).join(', ')})`).join(', ')}`;
  };

  async function create(who: number, random: Random): Promise<void> {
    const t: Table = { uid: ++made, ref: { schema: postgres ? random.pick(SCHEMAS) : null, name: freshName(random) }, columns: [], key: [], rows: [] };
    const integer = kinds[0]!;
    if (random.chance(80)) t.columns.push({ name: 'id', kind: integer });
    for (let i = random.below(4) + (t.columns.length === 0 ? 1 : 0); i > 0; i--) t.columns.push(freshColumn(t, random));
    if (random.chance(70)) {
      const able = t.columns.filter((c) => c.kind.exact && c.kind.name !== 'boolean').map((c) => c.name);
      t.key = random.chance(60) ? able.slice(0, 1) : able.slice(0, 2).reverse();
      if (t.key.length > 0) t.keyName = `key ${t.uid}`;
    }
    const base = t.columns.find((c) => c.kind === integer);
    if (base && random.chance(30)) t.columns.splice(random.below(t.columns.length + 1), 0, { name: 'twice', kind: integer, twiceOf: base.name });
    let after = '';
    if (postgres && base && (t.key.length === 0 || t.key.includes(base.name)) && random.chance(30)) {
      const low = { schema: random.pick(SCHEMAS), name: `${t.ref.name} low` };
      t.parts = { column: base.name, low };
      after = ` PARTITION BY RANGE (${id(base.name)}); CREATE TABLE ${full(low)} PARTITION OF ${full(t.ref)} FOR VALUES FROM (MINVALUE) TO (${LOW});
        CREATE TABLE ${full({ ...t.ref, name: `${t.ref.name} rest` })} PARTITION OF ${full(t.ref)} DEFAULT`;
    }
    for (let i = random.below(6); i > 0; i--) t.rows.push(freshRow(t, random));
    await run(who, `${definition(t)}${after}${t.rows.length > 0 ? `; ${insert(t, t.rows)}` : ''}`);
    structure(who);
    keep(who, t.uid, t);
  }

  // ---- Changing rows ----

  const equals = (t: Table, column: string, v: Value | undefined): string =>
    (v === null || v === undefined ? `${id(column)} IS NULL` : `${id(column)} = ${t.columns[at(t, column)]!.kind.sql(v)}`);
  /** Rows with one value in one column, or one row by its key. Returns SQL and the same test for the record. */
  function some(t: Table, random: Random): [where: string, test: (row: readonly Value[]) => boolean] | null {
    const row = t.rows.length > 0 ? random.pick(t.rows) : null;
    const able = t.columns.filter((c) => c.kind.exact);
    if (!row || able.length === 0) return null;
    const by = t.key.length > 0 && random.chance(60) ? t.key : [random.pick(able).name];
    const wanted = by.map((c) => row[at(t, c)]);
    return [by.map((c, i) => equals(t, c, wanted[i])).join(' AND '), (r) => by.every((c, i) => r[at(t, c)] === wanted[i])];
  }
  const settable = (t: Table): Column[] => t.columns.filter((c) => c.twiceOf === undefined && !t.key.includes(c.name));

  function edit(t: Table, random: Random): string | null {
    const where = random.chance(85) ? some(t, random) : ['1 = 1', () => true] as const;
    const c = settable(t);
    if (!where || c.length === 0) return null;
    const column = random.pick(c);
    const v = random.chance(20) ? null : random.pick(column.kind.values);
    for (const r of t.rows) if (where[1](r)) { r[at(t, column.name)] = v; complete(t, r); }
    return `UPDATE ${full(t.ref)} SET ${id(column.name)} = ${v === null ? 'NULL' : column.kind.sql(v)} WHERE ${where[0]}`;
  }

  /** Each returns the SQL and changes the copy, or returns null if it makes no sense for this table. */
  const rowSteps: ((t: Table, random: Random) => string | null)[] = [
    function add(t, random) {
      const rows: Value[][] = [];
      for (let i = 1 + random.below(4); i > 0; i--) { const row = freshRow(t, random); t.rows.push(row); rows.push(row); }
      return insert(t, rows);
    },
    function addTwins(t, random) {
      if (t.key.length > 0 || t.rows.length === 0) return null;
      const row = random.pick(t.rows);
      t.rows.push([...row], [...row]);
      return insert(t, [row, row]);
    },
    edit,
    function editKey(t, random) {
      if (t.key.length === 0 || t.rows.length === 0) return null;
      const row = random.pick(t.rows);
      const where = t.key.map((k) => equals(t, k, row[at(t, k)])).join(' AND ');
      withFreeKey(t, row, random);
      const moved = withFreeKey(t, [...row], random);
      row.splice(0, row.length, ...moved);
      return `UPDATE ${full(t.ref)} SET ${t.key.map((k) => `${id(k)} = ${t.columns[at(t, k)]!.kind.sql(row[at(t, k)]!)}`).join(', ')} WHERE ${where}`;
    },
    function remove(t, random) {
      const where = some(t, random);
      if (!where) return null;
      t.rows = t.rows.filter((r) => !where[1](r));
      return `DELETE FROM ${full(t.ref)} WHERE ${where[0]}`;
    },
    function rewrite(t, random) {
      const able = settable(t);
      if (able.length === 0) return null;
      const name = id(random.pick(able).name);
      return `UPDATE ${full(t.ref)} SET ${name} = ${name}`;
    },
    function thereAndBack(t, random) {
      const row = freshRow(t, random);
      const back = t.rows.length > 0 ? `; ${insert(t, t.rows)}` : '';
      return `${insert(t, [row])}; DELETE FROM ${full(t.ref)}${back}`;
    },
  ];

  async function changeRows(who: number, random: Random): Promise<void> {
    const able = free(who);
    if (able.length === 0) return;
    const t = cloned(random.pick(able));
    // Edits are the most common change in an app, but many tables have nothing to edit.
    const sql = (random.chance(30) ? edit : random.pick(rowSteps))(t, random);
    if (sql === null) return;
    await run(who, sql);
    keep(who, t.uid, t);
  }

  // ---- Changing structure ----

  type StructureStep = (who: number, random: Random, t: Table) => Promise<void> | null;
  const detach: StructureStep = (who, _, t) => (!t.parts?.low ? null : (async function takeOut() {
    const { low, column } = t.parts!;
    await run(who, `ALTER TABLE ${full(t.ref)} DETACH PARTITION ${full(low!)}`);
    const child: Table = { uid: ++made, ref: low!, columns: t.columns.map((c) => ({ ...c })), key: [...t.key], rows: t.rows.filter((r) => isLow(t, column, r)).map((r) => [...r]), cameFrom: { parent: t.uid, column } };
    keep(who, child.uid, child);
    keep(who, t.uid, { ...t, rows: t.rows.filter((r) => !isLow(t, column, r)), parts: { column, low: null } });
  })());
  const attach: StructureStep = (who, _, t) => {
    const parent = free(who).find((x) => x.uid === t.cameFrom?.parent);
    const shape = (x: Table): string => JSON.stringify([x.columns.map((c) => [c.name, c.kind.name, c.twiceOf]), x.key]);
    if (!parent?.parts || parent.parts.low || parent.parts.column !== t.cameFrom!.column || shape(parent) !== shape(t)) return null;
    const { column } = parent.parts;
    if (parent.rows.some((r) => isLow(parent, column, r)) || t.rows.some((r) => !isLow(t, column, r))) return null;
    return (async function putBack() {
      await run(who, `ALTER TABLE ${full(parent.ref)} ATTACH PARTITION ${full(t.ref)} FOR VALUES FROM (MINVALUE) TO (${LOW})`);
      keep(who, t.uid, null);
      keep(who, parent.uid, { ...cloned(parent), rows: [...cloned(parent).rows, ...t.rows], parts: { column, low: t.ref } });
    })();
  };

  const structureSteps: StructureStep[] = [
    (who, random) => create(who, random),
    async function drop(who, _, t) { await run(who, `DROP TABLE ${full(t.ref)}`); keep(who, t.uid, null); },
    async function rename(who, random, t) {
      const name = freshName(random);
      await run(who, `ALTER TABLE ${full(t.ref)} RENAME TO ${id(name)}`);
      t.ref = { ...t.ref, name };
      keep(who, t.uid, t);
    },
    async function swapNames(who, random, t) {
      const twins = free(who).filter((x) => x.uid !== t.uid && x.ref.schema === t.ref.schema);
      if (twins.length === 0) return;
      const other = cloned(random.pick(twins));
      const rename = (from: TableRef, to: string): string => `ALTER TABLE ${full(from)} RENAME TO ${id(to)}`;
      await run(who, [rename(t.ref, 'between'), rename(other.ref, t.ref.name), rename({ ...t.ref, name: 'between' }, other.ref.name)].join('; '));
      [t.ref, other.ref] = [other.ref, t.ref];
      keep(who, t.uid, t);
      keep(who, other.uid, other);
    },
    (who, _, t) => (t.parts ? null : (async function makeAgain() {
      const partOf = t.keyName === undefined && t.key.length > 0 ? { ...t, keyName: `key ${t.uid}` } : t;
      await run(who, `DROP TABLE ${full(t.ref)}; ${definition(partOf)}${t.rows.length > 0 ? `; ${insert(t, t.rows)}` : ''}`);
      const { cameFrom: _gone, ...rest } = partOf;
      keep(who, t.uid, rest);
    })()),
    async function addColumn(who, random, t) {
      const c = freshColumn(t, random);
      const v = random.chance(40) ? null : random.pick(c.kind.values);
      await run(who, `ALTER TABLE ${full(t.ref)} ADD COLUMN ${id(c.name)} ${c.kind.name}${v === null ? '' : ` DEFAULT ${c.kind.sql(v)}`}`);
      t.columns.push(c);
      for (const r of t.rows) r.push(v);
      keep(who, t.uid, t);
    },
    (who, random, t) => {
      const able = settable(t).filter((c) => c.name !== t.parts?.column && c.name !== t.cameFrom?.column && !t.columns.some((x) => x.twiceOf === c.name));
      if (able.length === 0 || t.columns.length < 2) return null;
      const c = random.pick(able);
      const i = at(t, c.name);
      const choice = random.below(3);
      if (choice === 0) return (async function dropColumn() {
        await run(who, `ALTER TABLE ${full(t.ref)} DROP COLUMN ${id(c.name)}`);
        t.columns.splice(i, 1);
        for (const r of t.rows) r.splice(i, 1);
        keep(who, t.uid, t);
      })();
      if (choice === 1 || !postgres || !['integer', 'bigint', 'boolean', 'numeric'].includes(c.kind.name)) return (async function renameColumn() {
        const { name } = freshColumn(t, random);
        await run(who, `ALTER TABLE ${full(t.ref)} RENAME COLUMN ${id(c.name)} TO ${id(name)}`);
        t.columns[i] = { ...c, name };
        keep(who, t.uid, t);
      })();
      return (async function changeType() {
        await run(who, `ALTER TABLE ${full(t.ref)} ALTER COLUMN ${id(c.name)} TYPE text USING ${id(c.name)}::text`);
        t.columns[i] = { ...c, kind: kinds.find((k) => k.name === 'text')! };
        keep(who, t.uid, t);
      })();
    },
    (who, _, t) => (!postgres || t.parts || t.keyName === undefined ? null : (async function dropKey() {
      await run(who, `ALTER TABLE ${full(t.ref)} DROP CONSTRAINT ${id(t.keyName!)}, ${t.key.map((k) => `ALTER COLUMN ${id(k)} DROP NOT NULL`).join(', ')}`);
      const { keyName: _gone, ...rest } = t;
      keep(who, t.uid, { ...rest, key: [] });
    })()),
    (who, _, t) => (!postgres ? null : (async function empty() {
      await run(who, `TRUNCATE ${full(t.ref)}`);
      keep(who, t.uid, { ...t, rows: [] });
    })()),
  ];

  async function changeStructure(who: number, random: Random): Promise<void> {
    const able = free(who);
    if (able.length === 0) return create(who, random);
    // SQLite's ALTER TABLE doesn't notice by itself that another connection changed the columns.
    if (!postgres) await run(who, 'SELECT count(*) FROM sqlite_schema');
    // Few tables have partitions, so these two steps get a chance of their own.
    const parted = able.filter((t) => t.parts?.low || t.cameFrom);
    const step = parted.length > 0 && random.chance(50)
      ? ((t: Table) => (t.cameFrom ? attach : detach)(who, random, t))(cloned(random.pick(parted)))
      : random.pick(structureSteps)(who, random, cloned(random.pick(able)));
    if (step === null) return;
    structure(who);
    await step;
  }

  /** Every free connection changes a table of its own, all at the same time. */
  async function burst(random: Random): Promise<void> {
    const work: Promise<void>[] = [];
    const busy = new Set<number>();
    for (const who of sessions.keys()) {
      if (open[who]) continue;
      const able = free(who).filter((t) => !busy.has(t.uid));
      if (able.length === 0) continue;
      const t = cloned(random.pick(able));
      busy.add(t.uid);
      const sql = Array.from({ length: 3 }, () => random.pick(rowSteps)(t, random)).filter((s) => s !== null);
      if (sql.length === 0) continue;
      work.push(run(who, `BEGIN; ${sql.join('; ')}; COMMIT`));
      committed.set(t.uid, t);
    }
    await Promise.all(work);
  }

  // ---- Reading and checking ----

  const reader = await trial.open();
  let last: { reading: Reading; record: Reading } | undefined;
  async function check(random: Random): Promise<void> {
    // A reading would only find a lock on these tables, which the contract tests cover.
    for (const who of sessions.keys()) if (open[who]?.locks) await finish(who, random.chance(70) ? 'COMMIT' : 'ROLLBACK');
    const tables = [...committed.values()].map(cloned);
    const muted = tables.length > 0 && random.chance(10) ? [random.pick(tables).ref] : [];
    log.push(`-- reading${muted.length > 0 ? `, without ${full(muted[0]!)}` : ''}`);
    const record = asReading(db.kind, tables, muted);
    const reading = await read(reader, { muted });
    assert.deepEqual(outline(reading), outline(record), 'the reading differs from the record');
    if (last) for (const [name, compare] of trial.comparers) assertSame(compare, name, last, { reading, record });
    last = { reading, record };
  }

  try {
    if (postgres) await run(0, SCHEMAS.slice(1).map((s) => `CREATE SCHEMA ${id(s)}`).join('; '));
    for (const n of story.tables) await create(0, randomFrom(n));
    await check(randomFrom(0));
    for (const n of story.steps) {
      const random = randomFrom(n);
      // SQLite lets one connection write at a time, so there the one with open work goes on.
      const busy = open.findIndex((o) => o !== undefined);
      const who = !postgres && busy >= 0 ? busy : random.below(sessions.length);
      const work = open[who];
      const what = random.below(100);
      if (what < 42) await changeRows(who, random);
      else if (what < 60) await changeStructure(who, random);
      else if (what < 68) { if (postgres || busy < 0) await burst(random); }
      else if (what < 84) {
        if (!work) { open[who] = { tables: new Map(), locks: false, saved: null }; await run(who, postgres ? 'BEGIN' : 'BEGIN IMMEDIATE'); }
        else if (work.saved) {
          await run(who, 'ROLLBACK TO SAVEPOINT s');
          // Tables touched since then stay with this connection, as they were at the savepoint.
          for (const uid of work.tables.keys()) {
            const was = work.saved.has(uid) ? work.saved.get(uid)! : committed.get(uid) ?? null;
            work.tables.set(uid, was && cloned(was));
          }
          work.saved = null;
        } else if (random.chance(40)) {
          await run(who, 'SAVEPOINT s');
          work.saved = new Map([...work.tables].map(([uid, t]) => [uid, t && cloned(t)]));
        } else await finish(who, random.chance(60) ? 'COMMIT' : 'ROLLBACK');
      } else await check(random);
    }
    await check(randomFrom(1));
  } finally { for (const s of others) await s.close(); }
}

/** What a reading holds, in an order that doesn't depend on the database. */
const outline = (r: Reading): unknown => ({
  tables: r.tables.map((t) => [tableId(t.table), t.columns, t.key, t.rows.map((row) => JSON.stringify(row)).sort()] as const).sort(([a], [b]) => (a < b ? -1 : 1)),
  muted: r.notChecked.map((n) => tableId(n.table)).sort(),
});

type Moment = { reading: Reading; record: Reading };
function assertSame(compare: Comparer, name: string, before: Moment, after: Moment): void {
  // Among rows that are equal in every compared column, no answer to "which one was added" is wrong.
  const compared = new Map(after.record.tables.map((t) => {
    const old = before.record.tables.find((b) => tableId(b.table) === tableId(t.table));
    return [tableId(t.table), new Set(old && t.columns.some((c) => old.columns.includes(c)) ? t.columns.filter((c) => old.columns.includes(c)) : [...t.columns, ...old?.columns ?? []])];
  }));
  const cells = (c: Change, row: Row | null): unknown => row && Object.entries(row).filter(([name]) => compared.get(tableId(c.table))?.has(name) ?? true);
  const lines = (r: ReturnType<Comparer>): string[] => r.changes.map((c) => JSON.stringify([
    c.kind, tableId(c.table), c.key && Object.entries(c.key), cells(c, c.before), cells(c, c.after), c.kind === 'changed' ? c.changedColumns : [],
  ])).sort();
  const expected = plainCompare(before.record, after.record);
  const got = compare(before.reading, after.reading);
  assert.deepEqual(lines(got), lines(expected), `wrong changes from ${name}`);
  // The words differ, but each table that the test comparer has a note about needs one here too.
  for (const { table } of [...before.record.tables, ...after.record.tables]) {
    const about = (notes: readonly string[]): boolean => notes.some((n) => n.includes(table.name));
    if (about(expected.notes)) assert.ok(about(got.notes), `${name} gives no note about ${table.name}`);
  }
}
