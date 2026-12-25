import { tableId, tableName, type Change, type Finding, type Link, type Result, type Row, type TableRef, type Value } from './result.ts';

/**
 * Finds rows that were added twice, such as the same email queued by two pieces of code.
 *
 * Added rows of one table match if they differ only in a generated id and in times that a program
 * made during this action. How far apart those are doesn't matter: a save that is tried again after
 * 20 seconds is still a double. A false alarm costs more trust than a miss, so every doubt ends in
 * silence.
 * `mayHoldOldRows` has the `tableId` of each table whose added rows may not be new at all.
 */
export function findSameRowAddedTwice(result: Result, mayHoldOldRows: ReadonlySet<string>): Finding[] {
  const pointers = pointingColumns(result.links);
  const isPointer = (table: TableRef, column: string): boolean => pointers.has(columnId(table, column));
  const action = { from: result.from - SLACK_MS, to: result.to + SLACK_MS };
  return [...addedByTable(result.changes)].filter(([id]) => !mayHoldOldRows.has(id)).flatMap(([, { table, rows }]) =>
    groupsIn(table, rows, isPointer, action).map((group): Finding => ({
      rule: 'same-row-added-twice', table, changes: group.map((r) => r.at), message: messageFor(table, group),
    })));
}

/** For clocks that differ a little, and for long transactions, whose rows carry the time of their start. */
const SLACK_MS = 10_000;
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

function groupsIn(table: TableRef, rows: readonly Added[], isPointer: (t: TableRef, column: string) => boolean, action: Span): Added[][] {
  if (rows.length < 2 || recordsHappenings(table.name)) return [];
  const read = rows.map((added) => cellsOf(added, action, (column, value) => !isPointer(table, column) && isGeneratedId(table, column, value, added.key)));
  const equal = alike(read, (cells) => fingerprint(cells, false));
  const grouped = new Set(equal.flat());
  // Then rows with a time that was computed from the time they were made, such as "expires in 14 days".
  const computed = alike(read.filter((cells) => !grouped.has(cells)), (cells) => fingerprint(cells, true));
  const groups = [...equal, ...computed].filter((g) => !isFromClock(g)).map((g) => g.map((cells) => cells.added));
  // An import that ran twice still stands out: half as many groups as rows means that each row is there exactly twice.
  if (rows.length > MANY_ROWS && groups.length !== rows.length / 2) return [];
  return groups.sort((a, b) => a[0]!.at - b[0]!.at);
}

/** Rows that match share a fingerprint, so no row is compared with every other. */
function alike(rows: readonly Cells[], print: (cells: Cells) => string | undefined): Cells[][] {
  const groups = new Map<string, Cells[]>();
  for (const cells of rows) {
    const id = print(cells);
    if (id === undefined) continue;
    const group = groups.get(id);
    if (group) group.push(cells);
    else groups.set(id, [cells]);
  }
  return [...groups.values()].filter((g) => g.length > 1);
}

type Cell =
  | { readonly is: 'value'; readonly value: Value }
  | { readonly is: 'id' }
  /** A time that a program made during this action. `offset` is that of its clock, if it names no zone. */
  | { readonly is: 'made'; readonly ms: number; readonly offset: number }
  | { readonly is: 'time'; readonly time: Time };
interface Cells {
  readonly added: Added;
  readonly cells: readonly (readonly [column: string, cell: Cell])[];
  /** The first time made during this action. */
  readonly madeAt: number | undefined;
}

function cellsOf(added: Added, action: Span, isId: (column: string, value: string) => boolean): Cells {
  const cells = Object.entries(added.row).map(([column, value]): [string, Cell] => {
    if (value === null) return [column, { is: 'value', value }];
    if (isId(column, value)) return [column, { is: 'id' }];
    const time = timeIn(column, value);
    if (!time) return [column, { is: 'value', value }];
    const offset = offsetInto(action, time);
    return [column, offset === undefined ? { is: 'time', time } : { is: 'made', ms: time.ms, offset }];
  });
  return { added, cells, madeAt: cells.flatMap(([, c]) => (c.is === 'made' ? [c.ms] : []))[0] };
}

/**
 * Text that is equal for rows that match. Undefined if the row holds too little to say anything.
 * With `computed`, times outside the action count by their distance from the time the row was made.
 */
function fingerprint({ cells, madeAt }: Cells, computed: boolean): string | undefined {
  if (!cells.some(([, c]) => c.is === 'value' && c.value !== null && !STARTING_VALUE.test(c.value))) return undefined;
  if (computed && (madeAt === undefined || !cells.some(([, c]) => c.is === 'time'))) return undefined;
  return JSON.stringify(cells.map(([column, c]) => {
    switch (c.is) {
      case 'value': return [column, c.value];
      case 'id': return [column, 'id', ''];
      case 'made': return [column, 'made', c.offset];
      case 'time': return computed && !isWholeMinute(c.time.ms) ? [column, 'after', Math.round((c.time.ms - madeAt!) / 1000)] : [column, c.time.clock, c.time.ms];
    }
  }));
}

/**
 * True if the rows keep time: whole minutes apart, or three or more evenly spread. Then a job
 * probably adds one now and then. Retries within a few seconds of each other don't count as that.
 */
function isFromClock(group: readonly Cells[]): boolean {
  const times = group.flatMap((g) => g.madeAt ?? []).sort((a, b) => a - b);
  const gaps = times.slice(1).map((t, i) => t - times[i]!);
  const near = (a: number, b: number): boolean => Math.abs(a - b) <= 1000;
  return gaps.length > 0 && gaps.every((g) => g >= 5000)
    && (gaps.every((g) => near(g, Math.round(g / MINUTE_MS) * MINUTE_MS)) || (gaps.length > 1 && gaps.every((g) => near(g, gaps[0]!))));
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

/** A whole number, a UUID, or random text such as a nanoid, cuid, ULID, KSUID, ObjectId or cus_NffrFeUfNV2Hib. */
const looksGenerated = (value: string): boolean =>
  /^\d+$/.test(value) || /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value) || looksRandom(value);

/**
 * Random text keeps switching between letters, digits and capitals. Words, slugs such as
 * "a4-paper-80gsm-x2" and product codes hardly do. The limits were chosen with random ids of each kind
 * against a list of slugs: of two nanoids of the usual 21 characters, both are recognised 15 times out of 16.
 */
function looksRandom(value: string): boolean {
  const body = value.replace(/^(?:[a-z]{2,12}_)+/, '');
  const { length } = body;
  if (length < 10 || !/^[\w-]+$/.test(body) || !/\d/.test(body)) return false;
  const switches = body.match(/(?<=[a-z])[A-Z]|(?<=[A-Za-z])\d|(?<=\d)[A-Za-z]/g)?.length ?? 0;
  // The usual lengths of ids with "-" and "_" are 20 and 21. Other long texts with them are often slugs.
  const isUsual = length >= 20 && (length <= 21 || !/[-_]/.test(body));
  return switches >= (isUsual ? 4 : Math.max(3, length / 4));
}

const plain = (name: string): string => name.toLowerCase().replace(/[^\p{L}\p{Nd}]/gu, '');

/** Splits audit_log, AuditLog and "Audit log" alike. */
const wordsOf = (name: string): string[] => name.replace(/(\p{Ll})(\p{Lu})/gu, '$1_$2').toLowerCase().split(/[^\p{L}]+/u);

const recordsHappenings = (table: string): boolean => wordsOf(table).some((w) => RECORDS.has(w) || RECORDS.has(w.replace(/s$/, '')));

const TIME_WORDS = new Set(['at', 'on', 'time', 'date', 'timestamp', 'created', 'updated', 'modified']);

interface Span { readonly from: number; readonly to: number }

const MINUTE_MS = 60_000;
/** People and calendars choose whole minutes. A clock hits one only now and then. */
const isWholeMinute = (ms: number): boolean => ms % MINUTE_MS === 0;

/** All that are in use somewhere, the smallest first: every half hour from -12 to +14, and three odd ones. */
const ZONE_OFFSETS: readonly number[] = [...Array.from({ length: 53 }, (_, i) => i * 30 - 720), 345, 525, 765]
  .sort((a, b) => Math.abs(a) - Math.abs(b)).map((minutes) => minutes * MINUTE_MS);

/** The offset of the clock by which a program made this time during the action, or undefined if none did. */
function offsetInto({ from, to }: Span, { ms, clock }: Time): number | undefined {
  if (isWholeMinute(ms)) return undefined;
  return (clock === 'no zone' ? ZONE_OFFSETS : [0]).find((offset) => ms - offset >= from && ms - offset <= to);
}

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
