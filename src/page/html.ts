import { createHash } from 'node:crypto';
import type { Change, Row, Value } from '../core/result.ts';
import { count, type ActionData, type AppLink, type FindingData, type PageData, type RowData, type TableData, type TableName } from './data.ts';
import { SCRIPT } from './script.ts';
import { STYLE } from './style.ts';

const LONGEST_VALUE = 2000;
/** Longer values are folded, and cut in the short line of a row. */
const LONG_VALUE = 60;
const FOLDED_VALUE = 200;
const ROWS_AT_ONCE = 8;
const NOTES_AT_ONCE = 5;
const TABLES_AT_ONCE = 30;

/** Every text from the database passes through here. Nothing else may put it in the page. */
const esc = (text: string): string => text
  .replace(/[&<>"'`]/g, (c) => `&#${c.charCodeAt(0)};`)
  .replace(/[\0-\x08\x0b-\x1f\x7f]/g, '\uFFFD');
/** <bdi> keeps right-to-left text from reordering the words around it. */
const text = (value: string): string => `<bdi>${esc(value)}</bdi>`;
/** Long table names may break after an underscore. */
const name = (value: string): string => `<span class="name">${text(value).replaceAll('_', '_<wbr>')}</span>`;

function nothing(value: Value | undefined): string | undefined {
  if (value === undefined) return '<i>no such column</i>';
  if (value === null) return '<i>missing (NULL)</i>';
  return value === '' ? '<i>empty text</i>' : undefined;
}

/** One line. `from` skips the start of a long value. */
function brief(value: Value | undefined, from = 0): string {
  if (!value) return nothing(value)!;
  const isCut = value.length > from + LONG_VALUE;
  return `${from > 0 ? '<i>...</i>' : ''}${text(value.slice(from, from + LONG_VALUE))}${isCut ? '<i>...</i>' : ''}`;
}

function full(value: Value | undefined): string {
  if (!value) return nothing(value)!;
  const more = value.length - LONGEST_VALUE;
  const all = `${text(value.slice(0, LONGEST_VALUE))}${more > 0 ? ` <i>(${count(more, 'more character')} not shown)</i>` : ''}`;
  return value.length <= FOLDED_VALUE ? all : `<details><summary>${brief(value)} <i>all ${count(value.length, 'character')}</i></summary>${all}</details>`;
}

/** A plain lookup would find built-in properties for a missing column with a name like "constructor". */
const cell = (row: Row, column: string): Value | undefined => (Object.hasOwn(row, column) ? row[column] : undefined);

/** Long values are cut near their first difference. Cut at the start, both sides could look the same. */
function oldAndNew(before: Value | undefined, after: Value | undefined): string {
  let from = 0;
  if (before && after && Math.max(before.length, after.length) > LONG_VALUE) {
    while (from < before.length && before[from] === after[from]) from++;
    from = Math.max(0, from - LONG_VALUE / 4);
  }
  return `<del><span class="sr">before </span>${brief(before, from)}</del> → <ins><span class="sr">after </span>${brief(after, from)}</ins>`;
}

/** `key` lets the script find the same element again after an update, and keep it open, focused and in place. */
const key = (...parts: readonly string[]): string => `data-key="${esc(parts.join(' '))}"`;
const short = (value: string): string => createHash('sha256').update(value).digest('base64url').slice(0, 12);
const anchor = (where: string, table: TableName): string => `${where}-${short(table.id)}`;

const list = (items: readonly string[]): string => `<ul>${items.map((i) => `<li>${i}</li>`).join('')}</ul>`;
const names = (all: readonly TableName[]): string => list(all.map((t) => name(t.name)));

const button = (step: string, label: string, look = '', table?: TableName, hint = ''): string =>
  `<form method="post" action="${step}">${table ? `<input type="hidden" name="table" value="${esc(table.id)}">` : ''}<button${look ? ` class="${look}"` : ''}${table ? ` aria-label="${esc(`${label}: ${table.name}`)}"` : ''}${hint ? ` title="${hint}"` : ''}>${label}</button></form>`;

const KINDS = { added: '+ added', changed: '~ changed', removed: '- removed' } as const;
const counts = (table: Pick<TableData, 'counts'>): string => (['added', 'changed', 'removed'] as const).filter((k) => table.counts[k] > 0)
  .map((k) => `<span class="count ${k}">${KINDS[k][0]} ${table.counts[k].toLocaleString('en')} ${k}</span>`).join(' ');

/** `again` leaves out the column names on wide screens, because the row above has the same. */
function rowHtml({ change, later, inFinding, columns, moreColumns }: RowData, id: string, again: boolean): string {
  const { kind, before, after } = change;
  const cells = columns.map((c) => `<span class="cell"><span class="col">${text(c)}</span> <span class="val">${
    change.kind === 'changed' ? oldAndNew(cell(change.before, c), cell(change.after, c)) : brief(cell((after ?? before)!, c))}</span></span>`);
  const rest = change.kind === 'changed' ? change.changedColumns.length - columns.length : 0;
  if (rest > 0) cells.push(`<span class="cell dim">and ${count(rest, 'more changed column')}</span>`);
  const badges = [inFinding ? 'look here' : '', later ?? ''].filter(Boolean).map((b) => `<span class="badge">${esc(b)}</span>`).join(' ');
  return `<details class="row ${kind}${again ? ' again' : ''}" ${key(id)}><summary><span class="kind">${KINDS[kind]}</span><span class="key">${keyHtml(change)} ${badges}${moreColumns > 0 ? ` <span class="rest">${count(moreColumns, 'more column')}</span>` : ''}</span><span class="cells">${cells.join('')}</span></summary><div class="all">${allColumns(change)}</div></details>`;
}

const keyHtml = ({ key: columns }: Change): string => (columns === null ? '<span class="none">no primary key</span>'
  : Object.entries(columns).map(([c, v]) => `<span class="none">${text(c)}</span> ${brief(v)}`).join(', '));

function allColumns(change: Change): string {
  if (change.kind !== 'changed') return columnList(Object.entries(change.after ?? change.before));
  const { before, after, changedColumns } = change;
  const without = (row: Row, other: Row): [string, Value][] => Object.entries(row).filter(([c]) => !Object.hasOwn(other, c));
  const same = Object.entries(after).filter(([c]) => !changedColumns.includes(c) && Object.hasOwn(before, c));
  const listed = (title: string, columns: readonly (readonly [string, Value])[]): string => (columns.length > 0 ? `<p class="dim">${title}:</p>${columnList(columns)}` : '');
  return `<table><thead><tr><th scope="col">Column</th><th scope="col">Before</th><th scope="col">After</th></tr></thead><tbody>${
    changedColumns.map((c) => `<tr><th scope="row">${text(c)}</th><td class="val">${full(cell(before, c))}</td><td class="val">${full(cell(after, c))}</td></tr>`).join('')}</tbody></table>${
    listed('Not changed in this row', same)}${listed('Not compared, because the column is new', without(after, before))}${listed('Not compared, because the column is gone', without(before, after))}`;
}

/** Columns without a value are only named, so that they don't bury the others. */
function columnList(columns: readonly (readonly [string, Value])[]): string {
  const without = (value: Value, label: string): string => {
    const some = columns.filter(([, v]) => v === value).map(([c]) => text(c));
    return some.length === 0 ? '' : `<p class="dim">${label}: ${some.join(', ')}</p>`;
  };
  return `<dl>${columns.filter(([, v]) => v).map(([c, v]) => `<dt>${text(c)}</dt><dd class="val">${full(v)}</dd>`).join('')}</dl>${without(null, 'Missing (NULL)')}${without('', 'Empty text')}`;
}

type Where = 'current' | 'background' | 'previous';

function tableHtml({ table, rows, ...data }: TableData, where: Where): string {
  const total = data.counts.added + data.counts.changed + data.counts.removed;
  const seen = new Map<string, number>();
  const all = rows.map((row, i) => {
    const { kind, key: rowKey, before, after } = row.change;
    const id = `${kind} ${short(JSON.stringify(rowKey ?? [before, after]))}`;
    seen.set(id, (seen.get(id) ?? 0) + 1);
    const above = rows[i - 1];
    const sameColumns = above !== undefined && (above.change.kind === 'changed') === (kind === 'changed') && above.columns.join('\n') === row.columns.join('\n');
    return rowHtml(row, `${id} ${seen.get(id)}`, sameColumns && i !== ROWS_AT_ONCE);
  });
  const folded = all.slice(ROWS_AT_ONCE);
  const buttons = { current: () => button('mute', 'Ignore this table', 'small', table), background: () => button('normal', 'Treat as normal', 'small', table, 'Count its changes as yours, now and later'), previous: () => '' }[where]();
  return `<section class="table" id="${anchor(where, table)}" ${key(where, 'table', table.id)}><header><h3>${name(table.name)}</h3><span class="counts">${counts(data)}</span>${buttons}</header>
${all.slice(0, ROWS_AT_ONCE).join('')}${folded.length === 0 ? '' : `<details class="more" ${key('more')}><summary>Show ${count(folded.length, 'more row')}</summary>${folded.join('')}</details>`}${
  rows.length < total ? `<p class="cut dim" ${key('cut')}>Only ${rows.length.toLocaleString('en')} of ${count(total, 'row')} are listed here.</p>` : ''}</section>`;
}

function overviewHtml(a: ActionData, where: Where): string {
  if (a.tables.length < 2) return '';
  const link = (t: TableName, inBackground = false): string => `<a href="#${anchor(inBackground && where === 'current' ? 'background' : where, t)}">${name(t.name)}</a>`;
  const relation = ({ relations }: TableData): string => relations.map(({ before, tables, after }) =>
    [esc(before), tables.map((t) => `${link(t.table, t.inBackground)}${t.remark && ` ${esc(t.remark)}`}`).join(', '), esc(after)].filter(Boolean).join(' ')).join('; ');
  const lines = a.tables.map((t) => `<tr ${key('touched', t.table.id)}><th scope="row">${link(t.table)}</th><td>${counts(t)}${t.hasFinding ? '<span class="badge">look here</span>' : ''}</td><td class="dim">${relation(t)}</td></tr>`);
  if (a.linked < a.tables.length) lines.splice(a.linked, 0, `<tr class="apart" ${key('apart')}><td colspan="3">${a.linked === 0 ? 'No declared link joins these rows.' : 'Not linked to the rows above:'}</td></tr>`);
  const table = (some: readonly string[]): string => `<table class="touched"><tbody>${some.join('')}</tbody></table>`;
  return `<section ${key(where, 'touched')}><h2>What was touched</h2>${table(lines.slice(0, TABLES_AT_ONCE))}${
    lines.length <= TABLES_AT_ONCE ? '' : `<details class="part"><summary>Show ${count(lines.length - TABLES_AT_ONCE, 'more line')}</summary>${table(lines.slice(TABLES_AT_ONCE))}</details>`}</section>`;
}

const findingsHtml = (all: readonly FindingData[], where: Where): string => (all.length === 0 ? ''
  : `<div class="box look" ${key(where, 'findings')}>${all.map((f) => `<p><b>Look here:</b> <a href="#${anchor(where, f.table)}">${text(f.message)}</a></p>`).join('')}</div>`);

function notesHtml(title: string, notes: readonly string[], look: string, ...where: readonly string[]): string {
  if (notes.length === 0) return '';
  const rest = notes.slice(NOTES_AT_ONCE);
  return `<div class="box ${look}" ${key(...where)}><b>${title}</b>${list(notes.slice(0, NOTES_AT_ONCE).map(text))}${
    rest.length === 0 ? '' : `<details ${key('more')}><summary>${count(rest.length, 'more note')}</summary>${list(rest.map(text))}</details>`}</div>`;
}

/** What belongs to the headline: findings, and everything that limits what it says. */
const besideHeadline = (a: ActionData, where: Where): string => 
  `${findingsHtml(a.findings, where)}${notesHtml('This answer has limits', a.limits, 'limits', where, 'limits')}`;

function detailsHtml(a: ActionData, where: Where): string {
  const isCurrent = where === 'current';
  return `${overviewHtml(a, where)}
${a.tables.length === 0 ? '' : `<h2 ${key(where, 'rows')}>Every changed row</h2><p class="dim" ${key(where, 'hint')}>Open a row to see all its columns.${a.hasRowTimes ? ' Times inside rows stand as the database holds them, often in UTC. All other times on this page are your computer\'s.' : ''}</p>`}
${a.tables.map((t) => tableHtml(t, where)).join('')}
${a.background === null ? '' : `<details class="part" id="background" ${key(where, 'background')}${isCurrent && a.tables.length === 0 ? ' open' : ''}><summary>${esc(a.background.headline)}</summary><div><p>These tables kept changing while RowRipple was getting ready, so they may change without you. ${isCurrent ? 'If one belongs to your click, press "Treat as normal".' : ''}</p>${findingsHtml(a.background.findings, isCurrent ? 'background' : 'previous')}${a.background.tables.map((t) => tableHtml(t, isCurrent ? 'background' : 'previous')).join('')}</div></details>`}
${a.notChecked.length === 0 ? '' : `<section id="${where}-not-checked" ${key(where, 'not checked')}><h2>Not checked: ${a.notChecked.length}</h2>
<p>Nothing is known about changes in ${a.notChecked.length === 1 ? 'this table' : 'these tables'}.</p>${list(a.notChecked.map((n) => `${name(n.table.name)}: ${esc(n.reason)}${isCurrent && n.muted ? ` ${button('unmute', 'Check again', 'small', n.table)}` : ''}`))}</section>`}
${notesHtml('Notes', a.notes, '', where, 'notes')}
<details class="part" ${key(where, 'checked')}><summary>Checked: ${count(a.checked.length, 'table')}</summary><div>${names(a.checked)}</div></details>
${a.views.length > 0 ? `<details class="part" ${key(where, 'views')}><summary>Views, which hold no rows of their own: ${a.views.length}</summary><div>${names(a.views)}</div></details>` : ''}`;
}

/** A new tab, so that this page keeps watching. */
const backTo = (app: AppLink | null): string =>
  (app === null ? '' : `<a href="${esc(app.address)}" target="_blank" rel="noopener noreferrer">Back to ${esc(app.name)}</a>`);

/** The parts of the page that change while it is open, by the id of the element that holds them. */
export type Parts = Readonly<Record<'said' | 'activity' | 'trouble' | 'buttons' | 'limits' | 'action' | 'previous', string>>;

export function partsOf(data: PageData): Parts {
  const { action, previous } = data;
  return {
    said: `${text(data.said)}${data.saidAt === null ? '' : `<span class="sr"> ${esc(data.saidAt)}</span>`}`,
    activity: esc(data.activity),
    trouble: data.trouble === null ? '' : `<p class="box trouble">${esc(data.trouble)}</p>`,
    buttons: data.ready ? `${backTo(data.app)}${data.action === null ? '' : '<a class="button" href="save">Save report</a>'}${button('check', 'Check now')}${data.canStartNext ? button('next', 'Start next action', 'main') : ''}` : '',
    limits: `${data.next === null || data.secondClick !== null ? '' : `<p ${key('next')}>${esc(data.next)}</p>`}<p class="dim" ${key('limits')}>${action === null ? '' : `${esc(action.times)} `}${data.notChecked === null ? '' : action === null || action.notChecked.length === 0 ? text(data.notChecked) : `<a href="#current-not-checked">${text(data.notChecked)}</a>`}${
      action?.background ? ` <a href="#background">${action.tables.length === 0 ? 'Show these rows.' : esc(action.background.headline)}</a>` : ''}${action?.cut ? ` ${esc(action.cut)}` : ''}</p>${data.secondClick === null ? '' : `<div class="box second" ${key('second click')}><p>${esc(data.secondClick)}</p>${button('next', 'Start next action')}</div>`}${action === null ? '' : besideHeadline(action, 'current')}`,
    action: action === null ? '' : detailsHtml(action, 'current'),
    previous: data.previousError !== null ? `<p class="box trouble" ${key('previous error')}>Previous action: ${esc(data.previousError)}</p>` : previous === null ? '' : `<details class="part" ${key('previous')}><summary>Previous action: ${esc(previous.headline)}</summary><div><p><a class="button" href="save-previous">Save report of this action</a></p><p class="dim">${esc(previous.times)}${previous.cut === null ? '' : ` ${esc(previous.cut)}`}</p>${besideHeadline(previous, 'previous')}${detailsHtml(previous, 'previous')}</div></details>`,
  };
}

const print = (code: string): string => `'sha256-${createHash('sha256').update(code).digest('base64')}'`;
/** Only this one style sheet and this one script, named by their fingerprints. */
export const CONTENT_POLICY = `default-src 'none'; style-src ${print(STYLE)}; script-src ${print(SCRIPT)}; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`;

export function pageHtml(data: PageData): string {
  const parts = partsOf(data);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(data.said)} RowRipple</title><style>${STYLE}</style></head>
<body><div class="bar"><div><b>RowRipple</b>${data.database === null ? '' : `<span id="database">${text(data.database)}</span>`}<p id="activity">${parts.activity}</p><div id="buttons">${parts.buttons}</div></div></div>
<main><div id="trouble" role="alert">${parts.trouble}</div>
<h1><span id="said" role="status">${parts.said}</span></h1>
<div id="limits">${parts.limits}</div>
<div id="action">${parts.action}</div>
<div id="previous">${parts.previous}</div>
<p class="dim foot">This page shows real values from your database. To show it to somebody, use "Save report" and not a screenshot. Only this computer can open the page.</p>
</main><script>${SCRIPT}</script></body></html>
`;
}
