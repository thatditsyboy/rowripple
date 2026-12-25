import { tableId, tableName, type Change, type Link, type NotChecked, type Row, type TableRef } from '../core/result.ts';
import type { Action, SessionState } from '../session/index.ts';
import { placeTables, type Relation } from './order.ts';

/** Where the user can go back to click again. */
export interface AppLink { readonly name: string; readonly address: string }

/**
 * Everything the page shows, as plain data and finished sentences. `html.ts` decides only how it looks.
 * Texts may hold names from the database, and changes hold real values: whoever shows them must escape them.
 */
export interface PageData {
  readonly app: AppLink | null;
  readonly ready: boolean;
  /** False while there is nothing to finish yet. */
  readonly canStartNext: boolean;
  /** The answer. Read out by screen readers whenever it changes, so it changes only when there is something to tell. */
  readonly said: string;
  /** When the answer was read, or null before the first one. */
  readonly saidAt: string | null;
  /** What RowRipple is doing, and when it last looked. Changes often. */
  readonly activity: string;
  /** What to expect while there is no answer yet. */
  readonly next: string | null;
  readonly trouble: string | null;
  /** The limits of the answer, always next to it. */
  readonly notChecked: string | null;
  readonly action: ActionData | null;
  readonly previous: ActionData | null;
  /** Why there is no result of the action before. */
  readonly previousError: string | null;
}
export interface ActionData {
  readonly headline: string;
  readonly times: string;
  /** Things worth a look, each with its evidence in the changes below. */
  readonly findings: readonly FindingData[];
  readonly tables: readonly TableData[];
  /** How many of `tables` hang together by declared links. They come first. */
  readonly linked: number;
  /** Tables that changed before the user could have clicked. */
  readonly background: { readonly headline: string; readonly findings: readonly FindingData[]; readonly tables: readonly TableData[] } | null;
  /** Said when not every change is listed. */
  readonly cut: string | null;
  readonly notChecked: readonly { readonly table: TableName; readonly reason: string; readonly muted: boolean }[];
  readonly checked: readonly TableName[];
  readonly views: readonly TableName[];
  /** Notes that limit what the headline says, such as a column that was not compared. They stand next to it. */
  readonly limits: readonly string[];
  /** All other notes. */
  readonly notes: readonly string[];
}
/** `id` names the table in a request to mute it. */
export interface TableName { readonly id: string; readonly name: string }
export interface FindingData { readonly message: string; readonly table: TableName }
export interface TableData {
  readonly table: TableName;
  readonly counts: Readonly<Record<Change['kind'], number>>;
  /** How it is linked to the tables above it. */
  readonly relation: { readonly before: string; readonly tables: readonly TableName[]; readonly after: string } | null;
  readonly hasFinding: boolean;
  /** Fewer than were counted if the table has very many. */
  readonly rows: readonly RowData[];
}
export interface RowData {
  readonly change: Change;
  readonly later: string | null;
  readonly inFinding: boolean;
  /** The columns to show while the row is folded. */
  readonly columns: readonly string[];
}

const MOST_ROWS = 1000;
const MOST_IN_TABLE = 200;
const MOST_COLUMNS = 4;
const LONG_VALUE = 60;
const MOST_NAMES = 3;

export const count = (n: number, what: string): string => `${n.toLocaleString('en')} ${what}${n === 1 ? '' : 's'}`;
const clock = (ms: number): string => new Date(ms).toLocaleTimeString('en-GB');
/** Without "public", as in the findings: nearly every table is in it. */
const named = (t: TableRef): TableName => ({ id: tableId(t), name: t.schema === 'public' ? t.name : tableName(t) });
const tablesIn = (changes: readonly Change[]): number => new Set(changes.map((c) => tableId(c.table))).size;

export function pageData(state: SessionState, app: AppLink | null = null): PageData {
  const { phase, start, action, previous, error } = state;
  const isReady = phase === 'ready';
  // A reading failed, or its result could not be trusted. Then nothing may sound like "nothing changed".
  const noResult = isReady && action === null && error !== null;
  const newsAt = action?.newsAt ?? null;
  // Then "Ready" would promise something that can't happen.
  const isBlind = isReady && !noResult && (action ? action.result.checked.length === 0 && action.result.notChecked.length > 0 : start!.tables === 0 && start!.notChecked.length > 0);
  return {
    app,
    ready: isReady,
    canStartNext: isReady && (action !== null || noResult),
    said: !isReady ? "Getting ready. Don't click in your app yet." : noResult ? 'There is no result to show.'
      : isBlind ? 'Nothing could be checked.' : action !== null && newsAt !== null ? headline(action) : 'Ready. Click something in your app.',
    saidAt: newsAt === null ? null : `Read at ${clock(newsAt)}.`,
    activity: !isReady ? 'Reading the database, then watching it for a moment.' : [
      state.reading ? 'Reading now.' : action !== null ? `Last reading at ${clock(action.result.to)}.` : noResult ? '' : 'No activity noticed yet.',
      action === null ? `Watching ${count(start!.tables, 'table')}.` : '',
    ].filter(Boolean).join(' '),
    next: !isReady ? 'This takes a few seconds. What you click now will not show.' : noResult ? 'Press "Check now" to try again, or "Start next action" to begin from here.'
      : isBlind || newsAt !== null || state.watching === 'lost' ? null : state.watching === 'off' ? 'RowRipple can\'t notice activity here, so press "Check now" after your click.' : 'The rows it changes appear here by themselves, a moment after they are saved.',
    trouble: [
      state.watching === 'lost' ? 'RowRipple lost its connection to the database and keeps trying to get it back. Until then, new changes don\'t appear by themselves; "Check now" works as soon as the database does.' : '',
      error ?? '',
    ].filter(Boolean).join(' ') || null,
    notChecked: !isReady || noResult ? null : isBlind ? whyBlind(action?.result.notChecked ?? start!.notChecked) : action ? notCheckedLine(action.result.notChecked, 'Every table was checked.', 'not checked') : notCheckedLine(start!.notChecked, 'Every table can be checked.', 'can\'t be checked'),
    action: action && actionData(action, state.muted),
    previous: previous && actionData(previous, []),
    previousError: state.previousError ?? null,
  };
}

/** The reason, if it is the same for every table. */
function whyBlind(all: readonly NotChecked[]): string {
  const reasons = new Set(all.map((n) => n.reason));
  const names = someOf(all.map((n) => named(n.table).name));
  return reasons.size === 1 ? `Reason: ${all[0]!.reason} (${names}).` : `Each table has its own reason: ${names}.`;
}

function notCheckedLine(all: readonly NotChecked[], none: string, some: string): string {
  if (all.length === 0) return none;
  return `${count(all.length, 'table')} ${some}: ${someOf(all.map((n) => named(n.table).name))}.`;
}

export function headline({ result, background }: Pick<Action, 'result' | 'background'>): string {
  const own = result.changes.filter((_, i) => !background[i]);
  if (own.length > 0) return `${count(own.length, 'row')} changed in ${count(tablesIn(own), 'table')}.`;
  if (result.checked.length === 0) return result.notChecked.length > 0 ? 'Nothing could be checked.' : 'This database has no tables to check.';
  if (result.changes.length === 0) return `No changes in the ${count(result.checked.length, 'table')} checked.`;
  const names = [...new Map(result.changes.map((c) => [tableId(c.table), named(c.table).name])).values()];
  return `${count(result.changes.length, 'row')} changed in ${someOf(names)}, which ${names.length === 1 ? 'was' : 'were'} already changing before your click.`;
}

/** "a, b, c and 2 more tables" */
function someOf(all: readonly string[]): string {
  const names = all.slice(0, MOST_NAMES).map((n) => (n.length > LONG_VALUE ? `${n.slice(0, LONG_VALUE)}...` : n));
  const more = all.length - names.length;
  const last = more > 0 ? count(more, 'more table') : names.length > 1 ? names.pop()! : '';
  return `${names.join(', ')}${last && ` and ${last}`}`;
}

/** `muted`: the tables that can be checked again with a button. */
function actionData(action: Action, muted: readonly TableRef[]): ActionData {
  const canResume = new Set(muted.map(tableId));
  const { result, background } = action;
  const inFinding = new Set(result.findings.flatMap((f) => f.changes));
  const all = result.changes.map((change, i): Listed => ({ change, later: arrival(action.later[i]!), inFinding: inFinding.has(i) }));
  const own = tablesOf(all.filter((_, i) => !background[i]), result.links);
  const other = tablesOf(all.filter((_, i) => background[i]), result.links);
  // The user's own changes get their room first, so that a noisy table can't push them out.
  const left = shorten(own, MOST_ROWS);
  shorten(other, left);
  const noise = result.changes.filter((_, i) => background[i]);
  const findings = (inBackground: boolean): FindingData[] => result.findings.filter((f) => background[f.changes[0]!] === inBackground)
    .map((f) => ({ message: f.message.replace(/^Look here: /, ''), table: named(f.table) }));
  const shown = [...own, ...other].reduce((n, t) => n + t.rows.length, 0);
  return {
    headline: headline(action),
    times: `Compared ${clock(result.from)} with ${clock(result.to)}.`,
    findings: findings(false),
    tables: own,
    linked: own.filter((t) => t.relation !== null).length,
    background: noise.length === 0 ? null : {
      headline: `Already changing before your click: ${count(noise.length, 'row')} in ${count(tablesIn(noise), 'table')}.`, findings: findings(true), tables: other,
    },
    cut: shown === all.length ? null : `This page lists ${shown.toLocaleString('en')} of the ${count(all.length, 'changed row')}, some from every table.`,
    notChecked: result.notChecked.map((n) => ({ table: named(n.table), reason: reason(n), muted: canResume.has(tableId(n.table)) })),
    checked: result.checked.map((c) => named(c.table)),
    views: result.views.map(named),
    limits: result.notes.filter((n) => LIMITS_THE_ANSWER.test(n)),
    notes: result.notes.filter((n) => !LIMITS_THE_ANSWER.test(n)),
  };
}

/** Notes of the comparer about columns that were not compared, or tables that came or went. */
const LIMITS_THE_ANSWER = /^The (?:columns|type|primary key) of |replaced| listed under this name | has no column in common with /;

const reason = (n: NotChecked): string => `${n.reason}${n.roughRows === undefined ? '' : ` (about ${count(n.roughRows, 'row')})`}`;
const arrival = (ms: number | null): string | null => (ms === null ? null : `arrived ${Math.max(1, Math.round(ms / 1000))} s later`);

interface Listed { readonly change: Change; readonly later: string | null; readonly inFinding: boolean }
interface Table extends Omit<TableData, 'rows'> { rows: readonly RowData[] }

function tablesOf(listed: readonly Listed[], links: readonly Link[]): Table[] {
  const groups = Map.groupBy(listed, ({ change }) => tableId(change.table));
  return placeTables(listed.map((l) => l.change), links).map(({ table, relation }) => {
    // Rows that a finding is about must not end up folded away.
    const rows = groups.get(tableId(table))!.toSorted((a, b) => Number(b.inFinding) - Number(a.inFinding));
    const counts = { added: 0, changed: 0, removed: 0 };
    for (const { change } of rows) counts[change.kind]++;
    const columns = telling(rows.flatMap(({ change }) => (change.kind === 'changed' ? [] : [change])));
    return {
      table: named(table), counts, relation: relation && inWords(relation), hasFinding: rows[0]!.inFinding,
      rows: rows.map((l) => ({ ...l, columns: l.change.kind === 'changed' ? l.change.changedColumns.slice(0, MOST_COLUMNS) : columns })),
    };
  });
}

/** Shares `room` among the tables, so that each shows some rows. Returns what is left. */
function shorten(tables: readonly Table[], room: number): number {
  tables.forEach((table, i) => {
    table.rows = table.rows.slice(0, Math.min(MOST_IN_TABLE, Math.max(1, Math.floor(room / (tables.length - i)))));
    room = Math.max(0, room - table.rows.length);
  });
  return room;
}

function inWords(relation: Relation): NonNullable<TableData['relation']> {
  switch (relation.kind) {
    case 'first': return { before: relation.count === 0 ? 'linked to the tables below' : `${count(relation.count, 'table')} below ${relation.count === 1 ? 'points' : 'point'} to it`, tables: [], after: '' };
    case 'points to': return { before: 'points to', tables: relation.tables.map(named), after: '' };
    case 'pointed to by': return { before: '', tables: relation.tables.map(named), after: relation.tables.length === 1 ? 'points to it' : 'point to it' };
    case 'same row': return { before: `points to the same ${named(relation.through).name} row as`, tables: relation.tables.slice(0, 1).map(named), after: '' };
  }
}

/**
 * The columns that say most about added or removed rows, without judging their names: those that
 * differ from row to row, then the rest in the table's own order. Left for last are long texts and
 * columns that hold nothing or only a starting value. The key is always shown, so it isn't among them.
 */
function telling(changes: readonly Change[]): string[] {
  const rows = changes.map((c): Row => c.after ?? c.before!);
  const first = rows[0];
  if (!first) return [];
  const key = Object.keys(changes[0]!.key ?? {});
  const score = (column: string): number => {
    const values = rows.map((r) => (Object.hasOwn(r, column) ? r[column]! : null));
    if (values.every((v) => v === null || STARTING_VALUE.test(v))) return 3;
    if (values.some((v) => v !== null && v.length > LONG_VALUE)) return 2;
    return values.some((v) => v !== values[0]) ? 0 : 1;
  };
  const scored = Object.keys(first).filter((c) => !key.includes(c)).map((column) => ({ column, score: score(column) }));
  const useful = scored.filter((s) => s.score < 3);
  return (useful.length > 0 ? useful : scored).sort((a, b) => a.score - b.score).slice(0, MOST_COLUMNS).map((s) => s.column);
}
const STARTING_VALUE = /^(?:0(?:\.0+)?|f|false|\{\}|\[\])?$/;
