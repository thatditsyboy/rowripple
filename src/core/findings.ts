import { tableId, tableName, type Change, type Finding, type Link, type Result, type Row, type TableRef, type Value } from './result.ts';

/**
 * Finds rows that were added twice, such as the same email queued by two pieces of code.
 *
 * Added rows of one table match if they differ only in a generated id and in times less than
 * 5 seconds apart. A false alarm costs more trust than a miss, so every doubt ends in silence.
 * `mayHoldOldRows` has the `tableId` of each table whose added rows may not be new at all.
 */
export function findSameRowAddedTwice(result: Result, mayHoldOldRows: ReadonlySet<string>): Finding[] {
  const pointers = pointingColumns(result.links);
  const isPointer = (table: TableRef, column: string): boolean => pointers.has(columnId(table, column));
  return [...addedByTable(result.changes)].filter(([id]) => !mayHoldOldRows.has(id)).flatMap(([, { table, rows }]) =>
    groupsIn(table, rows, isPointer).map((group): Finding => ({
      rule: 'same-row-added-twice', table, changes: group.map((r) => r.at), message: messageFor(table, group),
    })));
}

const NEAR_MS = 5000;
/** Above this many added rows, two equal ones are more likely a coincidence in the data than a mistake. */
const MANY_ROWS = 20;
/** Tables that record happenings. The same thing may well happen twice, so equal rows say nothing. */
const RECORDS = new Set(['log', 'event', 'audit', 'history', 'activity', 'activities', 'view', 'visit', 'click', 'hit', 'metric', 'reading', 'measurement']);

interface Added {
  /** Position in `Result.changes`. */
  readonly at: number;
  readonly key: Row | null;
  readonly row: Row;
}

/** Leaves out tables that also lost rows: an edit without a key, or a delete and rewrite, looks like new rows too. */
function addedByTable(changes: readonly Change[]): Map<string, { table: TableRef; rows: Added[] }> {
  const tables = new Map<string, { table: TableRef; rows: Added[] }>();
  changes.forEach((c, at) => {
    if (c.kind !== 'added') return;
    const entry = tables.get(tableId(c.table)) ?? { table: c.table, rows: [] };
    entry.rows.push({ at, key: c.key, row: c.after });
    tables.set(tableId(c.table), entry);
  });
  for (const c of changes) if (c.kind === 'removed') tables.delete(tableId(c.table));
  return tables;
}

function groupsIn(table: TableRef, rows: readonly Added[], isPointer: (t: TableRef, column: string) => boolean): Added[][] {
  if (rows.length < 2 || recordsHappenings(table.name)) return [];
  // Rows that match share a fingerprint, so no row is compared with every other.
  const alike = new Map<string, Added[]>();
  for (const added of rows) {
    const print = fingerprint(added, (column, value) => !isPointer(table, column) && isGeneratedId(table, column, value, added.key));
    if (print === undefined) continue;
    const group = alike.get(print);
    if (group) group.push(added);
    else alike.set(print, [added]);
  }
  const groups = [...alike.values()].flatMap(splitByTime).filter((g) => g.length > 1);
  // An import that ran twice still stands out: half as many groups as rows means that each row is there exactly twice.
  if (rows.length > MANY_ROWS && groups.length !== rows.length / 2) return [];
  return groups.sort((a, b) => a[0]!.at - b[0]!.at);
}

/** Text that is equal for rows that may match. Undefined if the row holds too little to say anything. */
function fingerprint({ row }: Added, isId: (column: string, value: string) => boolean): string | undefined {
  let filled = false;
  const parts = Object.entries(row).map(([column, value]) => {
    if (value === null) return [column, null];
    if (isId(column, value)) return [column, 'id', ''];
    const time = timeIn(column, value);
    if (time) return [column, 'time', time.clock];
    filled ||= !STARTING_VALUE.test(value);
    return [column, value];
  });
  return filled ? JSON.stringify(parts) : undefined;
}

/** Values that a new row often has before anybody fills it in. */
const STARTING_VALUE = /^(0(\.0+)?|f|false|\{\}|\[\])?$/;

/**
 * Only an id that the program or database made up may differ. Other keys have a meaning:
 * (team, user) in a membership, a country code, or the line number in an order.
 */
function isGeneratedId(table: TableRef, column: string, value: string, key: Row | null): boolean {
  const name = plain(column);
  // Without a key, nothing says that an id is the row's own and not that of something it is about.
  if (key === null || !looksGenerated(value)) return false;
  if (name === 'uuid' || name === 'guid') return true;
  return Object.hasOwn(key, column) && (name === 'id' || (Object.keys(key).length === 1 && isNamedAfter(name, plain(table.name))));
}

/** True for order_id in orders or shop_orders. False for user_id in user_settings, which says whose settings they are. */
function isNamedAfter(column: string, table: string): boolean {
  if (!column.endsWith('id') || column.length < 4) return false;
  const thing = column.slice(0, -2);
  return [thing, `${thing}s`, `${thing}es`, thing.replace(/y$/, 'ies')].some((name) => table.endsWith(name));
}

/** A whole number, a UUID, or a long code with letters and digits such as a ULID. Not a word such as "admin". */
const looksGenerated = (value: string): boolean =>
  /^\d+$/.test(value) || /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)
  || /^(?:[a-z]+_)?(?=[a-z]*\d)(?=\d*[a-z])[0-9a-z]{16,}$/i.test(value);

const plain = (name: string): string => name.toLowerCase().replace(/[^\p{L}\p{Nd}]/gu, '');

/** Splits audit_log, AuditLog and "Audit log" alike. */
const wordsOf = (name: string): string[] => name.replace(/(\p{Ll})(\p{Lu})/gu, '$1_$2').toLowerCase().split(/[^\p{L}]+/u);

const recordsHappenings = (table: string): boolean => wordsOf(table).some((w) => RECORDS.has(w) || RECORDS.has(w.replace(/s$/, '')));

const TIME_WORDS = new Set(['at', 'on', 'time', 'date', 'timestamp', 'created', 'updated', 'modified']);

interface Time { readonly ms: number; /** Two times can only be compared if they are written against the same clock. */ readonly clock: 'zone' | 'no zone' | 'unix' }

/** Dates without a time are left alone: they have to be equal, like any other value. */
function timeIn(column: string, value: string): Time | undefined {
  const m = /^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d):(\d\d)(\.\d+)?(?: ?(Z|[+-]\d\d(?::?\d\d){0,2}))?$/i.exec(value);
  if (m) {
    const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number];
    const local = Date.UTC(year, month - 1, day, hour, minute, second) + Number(m[7] ?? 0) * 1000;
    return m[8] === undefined ? { ms: local, clock: 'no zone' } : { ms: local - offsetMs(m[8]), clock: 'zone' };
  }
  // SQLite has no time type, and many programs store seconds or milliseconds since 1970 there.
  if (/^\d{10}(\.\d+)?$|^\d{13}$/.test(value) && TIME_WORDS.has(wordsOf(column).at(-1)!)) {
    return { ms: /^\d{13}$/.test(value) ? Number(value) : Number(value) * 1000, clock: 'unix' };
  }
  return undefined;
}

function offsetMs(zone: string): number {
  const [hours = 0, minutes = 0, seconds = 0] = (zone.match(/\d\d/g) ?? []).map(Number);
  return (zone.startsWith('-') ? -1 : 1) * (hours * 3600 + minutes * 60 + seconds) * 1000;
}

/** Splits rows with one fingerprint so that in each part, every time is near that of the part's first row. */
function splitByTime(alike: readonly Added[]): Added[][] {
  const timed = alike.map((added) => ({ added, times: Object.entries(added.row).flatMap(([column, v]) => (v === null ? [] : timeIn(column, v)?.ms ?? [])) }));
  timed.sort((a, b) => {
    const i = a.times.findIndex((t, at) => t !== b.times[at]);
    return i < 0 ? 0 : a.times[i]! - b.times[i]!;
  });
  const parts: (typeof timed)[] = [];
  for (const next of timed) {
    const part = parts.at(-1);
    if (part && next.times.every((t, i) => Math.abs(t - part[0]!.times[i]!) < NEAR_MS)) part.push(next);
    else parts.push([next]);
  }
  return parts.map((part) => part.map((p) => p.added).sort((a, b) => a.at - b.at));
}

const columnId = (table: TableRef, column: string): string => JSON.stringify([table.schema, table.name, column]);

/** Columns that say which row of another table this one belongs to. They never count as generated. */
const pointingColumns = (links: readonly Link[]): Set<string> => new Set(links.flatMap((l) => l.fromColumns.map((c) => columnId(l.from, c))));

/** Holds names only, never a value. */
function messageFor(table: TableRef, group: readonly Added[]): string {
  const name = table.schema === 'public' ? table.name : tableName(table);
  const first: Readonly<Record<string, Value>> = group[0]!.row;
  const differing = Object.keys(first).filter((c) => group.some((g) => g.row[c] !== first[c]));
  const what = differing.length === 0 ? `${group.length} identical rows` : `${group.length} rows that differ only in ${inWords(differing)}`;
  return `Look here: ${name} got ${what}. This may be intended.`;
}

const inWords = (names: readonly string[]): string => (names.length === 1 ? names[0]! : `${names.slice(0, -1).join(', ')} and ${names.at(-1)!}`);
