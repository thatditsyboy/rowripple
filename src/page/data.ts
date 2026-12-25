import { tableId, tableName, type Change, type NotChecked, type TableRef } from '../core/result.ts';
import type { Action, SessionState } from '../session/index.ts';

/** Where the user can go back to click again. */
export interface AppLink { readonly name: string; readonly address: string }

/**
 * Everything the page shows, as plain data and finished sentences. `html.ts` decides only how it looks.
 * Texts may hold names from the database, and changes hold real values: whoever shows them must escape them.
 */
export interface PageData {
  readonly app: AppLink | null;
  readonly ready: boolean;
  /** Read out by screen readers whenever it changes, so it changes only when there is something to tell. */
  readonly said: string;
  /** What RowRipple is doing, and when it last looked. Changes often. */
  readonly activity: string;
  readonly trouble: string | null;
  readonly action: ActionData | null;
  readonly previous: ActionData | null;
}
export interface ActionData {
  readonly headline: string;
  readonly times: string;
  /** Things worth a look, each with its evidence in the changes below. */
  readonly findings: readonly string[];
  readonly tables: readonly TableData[];
  /** Tables that changed before the user could have clicked. */
  readonly background: { readonly headline: string; readonly findings: readonly string[]; readonly tables: readonly TableData[] } | null;
  /** Said when not every change is listed. */
  readonly cut: string | null;
  readonly notChecked: readonly { readonly table: TableName; readonly reason: string; readonly muted: boolean }[];
  readonly checked: readonly TableName[];
  readonly views: readonly TableName[];
  readonly notes: readonly string[];
}
/** `id` names the table in a request to mute it. */
export interface TableName { readonly id: string; readonly name: string }
export interface TableData { readonly table: TableName; readonly changes: readonly { readonly change: Change; readonly later: string | null }[] }

const MOST_ROWS = 1000;

export const count = (n: number, what: string): string => `${n.toLocaleString('en')} ${what}${n === 1 ? '' : 's'}`;
const clock = (ms: number): string => new Date(ms).toLocaleTimeString('en-GB');
const named = (t: TableRef): TableName => ({ id: tableId(t), name: tableName(t) });
const tablesIn = (changes: readonly Change[]): number => new Set(changes.map((c) => tableId(c.table))).size;

export function pageData(state: SessionState, app: AppLink | null = null): PageData {
  const { phase, start, action, previous } = state;
  return {
    app,
    ready: phase === 'ready',
    said: said(state),
    activity: phase === 'getting-ready' ? 'Reading the database, then watching it for a moment.' : [
      state.reading ? 'Reading now.' : action === null ? 'No activity noticed yet.' : `Last reading at ${clock(action.result.to)}.`,
      action === null ? `Watching ${count(start!.tables, 'table')}. ${start!.notChecked.length} not checked.` : '',
      { signal: '', timer: '', lost: '', off: 'RowRipple can\'t notice activity here, so press "Check now" after your click.' }[state.watching],
    ].filter(Boolean).join(' '),
    trouble: [
      state.watching === 'lost' ? 'RowRipple lost its connection to the database and keeps trying to get it back. Until then, new changes don\'t appear by themselves; "Check now" works as soon as the database does.' : '',
      state.error ?? '',
    ].filter(Boolean).join(' ') || null,
    action: action && actionData(action),
    previous: previous && actionData(previous),
  };
}

function said({ phase, action }: SessionState): string {
  if (phase === 'getting-ready') return "Getting ready. Don't click in your app yet.";
  if (action === null || action.newsAt === null) return 'Ready. Click something in your app.';
  return `${headline(action)} Read at ${clock(action.newsAt)}.`;
}

export function headline({ result, background }: Pick<Action, 'result' | 'background'>): string {
  const own = result.changes.filter((_, i) => !background[i]);
  if (own.length > 0) return `${count(own.length, 'row')} changed in ${count(tablesIn(own), 'table')}.`;
  const noisy = new Set(result.changes.map((c) => tableId(c.table))).size;
  const rest = `${result.notChecked.length} not checked.`;
  return noisy === 0 ? `No changes in the ${count(result.checked.length, 'table')} checked. ${rest}`
    : `No changes in the other ${count(result.checked.length - noisy, 'table')} checked. ${rest}`;
}

function actionData(action: Action): ActionData {
  const { result, background } = action;
  const all = result.changes.map((change, i) => ({ change, later: arrival(action.later[i]!), background: background[i]! }));
  // The user's own changes come first, so that a noisy table can't push them out.
  const own = all.filter((c) => !c.background).slice(0, MOST_ROWS);
  const other = all.filter((c) => c.background).slice(0, MOST_ROWS - own.length);
  const noise = result.changes.filter((_, i) => background[i]);
  const findings = (inBackground: boolean): string[] => result.findings.filter((f) => background[f.changes[0]!] === inBackground).map((f) => f.message);
  const shown = own.length + other.length;
  return {
    headline: headline(action),
    times: `Between ${clock(result.from)} and ${clock(result.to)}.`,
    findings: findings(false),
    tables: grouped(own),
    background: noise.length === 0 ? null : {
      headline: `Already changing before your click: ${count(noise.length, 'row')} in ${count(tablesIn(noise), 'table')}.`, findings: findings(true), tables: grouped(other),
    },
    cut: shown === all.length ? null : `Only ${shown.toLocaleString('en')} of ${count(all.length, 'changed row')} are shown.`,
    notChecked: result.notChecked.map((n) => ({ table: named(n.table), reason: reason(n), muted: n.reason === 'muted by you' })),
    checked: result.checked.map((c) => named(c.table)),
    views: result.views.map(named),
    notes: result.notes,
  };
}

const reason = (n: NotChecked): string => `${n.reason}${n.roughRows === undefined ? '' : ` (about ${count(n.roughRows, 'row')})`}`;
const arrival = (ms: number | null): string | null => (ms === null ? null : `arrived ${Math.max(1, Math.round(ms / 1000))} s later`);

function grouped(changes: readonly { readonly change: Change; readonly later: string | null }[]): TableData[] {
  const tables = new Map<string, { table: TableName; changes: { change: Change; later: string | null }[] }>();
  for (const { change, later } of changes) {
    const table = named(change.table);
    const group = tables.get(table.id) ?? { table, changes: [] };
    group.changes.push({ change, later });
    tables.set(table.id, group);
  }
  return [...tables.values()];
}
