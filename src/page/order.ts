import { tableId, type Change, type Link, type TableRef } from '../core/result.ts';

/**
 * Decides which changed table comes first, only from links that the database declares and that join
 * rows of this very action. Names and contents are never judged.
 *
 * 1. First the table whose new rows the most other tables point to, such as an order with its lines.
 * 2. Then the others by their distance from it: linked rows, then rows linked to those, and so on.
 *    Two rows that point to the same unchanged row, such as one customer, are two steps apart.
 * 3. Tables without any such link come last. Sessions and caches usually end up there.
 */
export interface Placed {
  readonly table: TableRef;
  /** How it hangs together with the tables before it, or null if no declared link says so. */
  readonly relation: Relation | null;
}
export type Relation =
  /** The first of a linked group: this many other tables point to its rows. */
  | { readonly kind: 'first'; readonly count: number }
  /** Named by `linksOut`, which has every link and not only those to the tables before. */
  | { readonly kind: 'points to' }
  | { readonly kind: 'pointed to by'; readonly tables: readonly TableRef[] }
  /** Both point to one row of `through`, which itself did not change. */
  | { readonly kind: 'same row'; readonly through: TableRef; readonly tables: readonly TableRef[] };

interface Node {
  readonly table: TableRef;
  /** Position among the changes. Of equal tables the earlier one wins, so that the order doesn't jump. */
  readonly at: number;
  readonly to: Set<Node>;
  readonly from: Set<Node>;
  /** Tables that point to rows added here. */
  readonly toNew: Set<Node>;
  readonly shares: Map<Node, TableRef>;
}

export function placeTables(changes: readonly Change[], links: readonly Link[]): Placed[] {
  const nodes = linkedTables(changes, links);
  const waiting = new Set(nodes);
  const placed: Placed[] = [];
  while (waiting.size > 0) {
    const first = best([...waiting]);
    if (neighbours(first).length === 0) break;
    placed.push({ table: first.table, relation: { kind: 'first', count: first.from.size } });
    waiting.delete(first);
    // Level by level: `near` holds the tables one step nearer, whose links explain the next ones.
    const done = new Set([first]);
    let near = [first];
    let shared: Node[] = [];
    while (near.length > 0 || shared.length > 0) {
      const direct = near.flatMap((n) => [...n.to, ...n.from]);
      const next = [...new Set([...direct, ...shared])].filter((n) => waiting.delete(n)).sort(byImportance);
      shared = near.flatMap((n) => [...n.shares.keys()]);
      for (const node of next) placed.push({ table: node.table, relation: relationOf(node, done) });
      for (const node of next) done.add(node);
      near = next;
    }
  }
  return [...placed, ...[...waiting].map(({ table }) => ({ table, relation: null }))];
}

const neighbours = (n: Node): Node[] => [...n.to, ...n.from, ...n.shares.keys()];
const byImportance = (a: Node, b: Node): number => b.toNew.size - a.toNew.size || b.from.size - a.from.size || a.at - b.at;
/** Linked tables come before lone ones. */
const best = (all: readonly Node[]): Node => all.toSorted((a, b) => Math.sign(neighbours(b).length) - Math.sign(neighbours(a).length) || byImportance(a, b))[0]!;

function relationOf(node: Node, before: ReadonlySet<Node>): Relation {
  const known = (some: Iterable<Node>): TableRef[] => {
    const wanted = new Set(some);
    return [...before].filter((n) => wanted.has(n)).map((n) => n.table);
  };
  if (known(node.to).length > 0) return { kind: 'points to' };
  const from = known(node.from);
  if (from.length > 0) return { kind: 'pointed to by', tables: from };
  const [sharing] = known(node.shares.keys());
  const through = [...node.shares].find(([n]) => n.table === sharing)![1];
  return { kind: 'same row', through, tables: known([...node.shares].filter(([, t]) => t === through).map(([n]) => n)) };
}

/** A link that the database declares from one changed table to another, or to itself. */
export interface LinkOut {
  readonly to: TableRef;
  /** How many the database declares, such as two from an order to its billing and shipping address. */
  readonly count: number;
  /** Whether it joins rows of this action. */
  readonly isUsed: boolean;
}

/** Every declared link between the changed tables, by the table that it starts from. */
export function linksOut(changes: readonly Change[], links: readonly Link[]): Map<string, LinkOut[]> {
  const rows = Map.groupBy(changes, (c) => tableId(c.table));
  const valuesOf = (change: Change, columns: readonly string[]): string[] => [change.before, change.after].flatMap((row) => {
    const values = columns.map((c) => (row && Object.hasOwn(row, c) ? row[c]! : null));
    return values.includes(null) ? [] : JSON.stringify(values);
  });
  const found = new Map<string, Map<string, LinkOut>>();
  for (const { from, fromColumns, to, toColumns } of links) {
    const [starts, ends] = [rows.get(tableId(from)), rows.get(tableId(to))];
    if (!starts || !ends) continue;
    const there = new Set(ends.flatMap((c) => valuesOf(c, toColumns)));
    const isUsed = starts.some((c) => valuesOf(c, fromColumns).some((v) => there.has(v)));
    const own = found.get(tableId(from)) ?? new Map<string, LinkOut>();
    const known = own.get(tableId(to));
    own.set(tableId(to), { to, count: (known?.count ?? 0) + 1, isUsed: isUsed || known?.isUsed === true });
    found.set(tableId(from), own);
  }
  return new Map([...found].map(([id, own]) => [id, [...own.values()]]));
}

function linkedTables(changes: readonly Change[], links: readonly Link[]): Node[] {
  const nodes = new Map<string, Node>();
  for (const { table } of changes) {
    if (!nodes.has(tableId(table))) nodes.set(tableId(table), { table, at: nodes.size, to: new Set(), from: new Set(), toNew: new Set(), shares: new Map() });
  }
  const outgoing = Map.groupBy(links, (l) => tableId(l.from));
  const incoming = Map.groupBy(links, (l) => tableId(l.to));
  /** Every row that is pointed to, whether it changed or not. */
  const spots = new Map<string, { readonly to: TableRef; readonly pointing: Set<Node>; here?: Node; isNew?: boolean }>();
  const spot = (change: Change, columns: readonly string[], to: TableRef, toColumns: readonly string[]) => {
    const row = change.after ?? change.before;
    const values = columns.map((c) => (Object.hasOwn(row, c) ? row[c] : null) ?? null);
    if (values.includes(null)) return undefined;
    const id = JSON.stringify([tableId(to), toColumns.map((c, i) => [c, values[i]]).sort()]);
    if (!spots.has(id)) spots.set(id, { to, pointing: new Set() });
    return spots.get(id)!;
  };
  for (const change of changes) {
    const id = tableId(change.table);
    const node = nodes.get(id)!;
    for (const link of outgoing.get(id) ?? []) spot(change, link.fromColumns, link.to, link.toColumns)?.pointing.add(node);
    for (const link of incoming.get(id) ?? []) {
      const own = spot(change, link.toColumns, link.to, link.toColumns);
      if (own) { own.here = node; own.isNew ||= change.kind === 'added'; }
    }
  }
  for (const { to, pointing, here, isNew } of spots.values()) {
    const others = [...pointing].filter((n) => n !== here);
    if (here) for (const n of others) { n.to.add(here); here.from.add(n); if (isNew) here.toNew.add(n); }
    else for (const n of others) for (const m of others) if (n !== m && !n.shares.has(m)) n.shares.set(m, to);
  }
  return [...nodes.values()];
}
