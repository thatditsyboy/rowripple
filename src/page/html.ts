import { createHash } from 'node:crypto';
import { tableName, type Change, type Result, type Row, type TableRef, type Value } from '../core/result.ts';
import type { SessionState } from '../session/index.ts';

const MOST_ROWS = 1000;
const LONGEST_VALUE = 2000;

/** Every text from the database passes through here or `show`. Nothing else may put it in the page. */
const esc = (text: string): string => text
  .replace(/[&<>"'`]/g, (c) => `&#${c.charCodeAt(0)};`)
  .replace(/[\0-\x08\x0b-\x1f\x7f]/g, '\uFFFD');
/** <bdi> keeps right-to-left text from reordering the words around it. */
const name = (text: string): string => `<bdi>${esc(text)}</bdi>`;

function show(value: Value | undefined): string {
  if (value === undefined) return '<i>no such column</i>';
  if (value === null) return '<i>missing (NULL)</i>';
  if (value === '') return '<i>empty text</i>';
  const more = value.length - LONGEST_VALUE;
  return `<bdi>${esc(value.slice(0, LONGEST_VALUE))}</bdi>${more > 0 ? ` <i>(${count(more, 'more character')})</i>` : ''}`;
}

const count = (n: number, what: string): string => `${n.toLocaleString('en')} ${what}${n === 1 ? '' : 's'}`;
const clock = (ms: number): string => new Date(ms).toLocaleTimeString('en-GB');
const list = (items: readonly string[]): string => `<ul>${items.map((i) => `<li>${i}</li>`).join('')}</ul>`;

export function headline(r: Result): string {
  if (r.changes.length > 0) return `${count(r.changes.length, 'row')} changed in ${count(new Set(r.changes.map((c) => tableName(c.table))).size, 'table')}`;
  return `No changes in the ${count(r.checked.length, 'table')} checked. ${r.notChecked.length} not checked.`;
}

const TITLES = { added: 'Added', removed: 'Removed', changed: 'Changed' } as const;

function changeHtml(c: Change): string {
  const key = c.key ? Object.entries(c.key).map(([k, v]) => `${name(k)} ${show(v)}`).join(', ') : 'no primary key';
  const body = c.kind === 'changed'
    ? `<table><thead><tr><th scope="col">Column</th><th scope="col">Before</th><th scope="col">After</th></tr></thead><tbody>${
      c.changedColumns.map((k) => `<tr><th scope="row">${name(k)}</th><td>${show(cell(c.before, k))}</td><td>${show(cell(c.after, k))}</td></tr>`).join('')}</tbody></table>`
    : `<table><tbody>${Object.entries(c.after ?? c.before).map(([k, v]) => `<tr><th scope="row">${name(k)}</th><td>${show(v)}</td></tr>`).join('')}</tbody></table>`;
  return `<section class="${c.kind}"><h4>${TITLES[c.kind]}: ${key}</h4>${body}</section>`;
}
/** A plain lookup would find built-in properties for a missing column with a name like "constructor". */
const cell = (row: Row, column: string): Value | undefined => (Object.hasOwn(row, column) ? row[column] : undefined);

function resultHtml(r: Result): string {
  const shown = r.changes.slice(0, MOST_ROWS);
  const tables = new Map<string, Change[]>();
  for (const c of shown) tables.set(tableName(c.table), [...(tables.get(tableName(c.table)) ?? []), c]);
  const names = (all: readonly TableRef[]): string => list(all.map((t) => name(tableName(t))));
  return `<h2>${esc(headline(r))}</h2>
<p>Between ${clock(r.from)} and ${clock(r.to)}.</p>
${shown.length < r.changes.length ? `<p><strong>Only the first ${count(shown.length, 'row')} are shown.</strong></p>` : ''}
${[...tables].map(([t, changes]) => `<h3>${name(t)}</h3>${changes.map(changeHtml).join('')}`).join('')}
<h3>Not checked: ${r.notChecked.length}</h3>
${list(r.notChecked.map((n) => `${name(tableName(n.table))}: ${esc(n.reason)}${n.roughRows === undefined ? '' : ` (about ${count(n.roughRows, 'row')})`}`))}
${r.notes.length > 0 ? `<h3>Please note</h3>${list(r.notes.map(name))}` : ''}
<details><summary>Checked: ${count(r.checked.length, 'table')}</summary>${names(r.checked.map((c) => c.table))}</details>
${r.views.length > 0 ? `<details><summary>Views, which hold no rows of their own: ${r.views.length}</summary>${names(r.views)}</details>` : ''}`;
}

const STYLE = `:root{color-scheme:light dark}body{font:1rem/1.5 system-ui,sans-serif;max-width:60rem;margin:2rem auto;padding:0 1rem}
section{border:1px solid;border-left-width:5px;padding:.25rem 1rem .75rem;margin:.75rem 0;overflow-x:auto}
.added{border-color:#2a8a4a}.removed{border-color:#c33}.changed{border-color:#a70}
h4{margin:.5rem 0}th,td{text-align:left;vertical-align:top;padding:.1rem 1rem .1rem 0}tbody th{font-weight:500}
td,h4{white-space:pre-wrap;overflow-wrap:anywhere}td{font-family:ui-monospace,monospace}
form{display:inline}button{font:inherit;padding:.5rem 1rem;margin-right:.5rem}.error{border:2px solid #c33;padding:.75rem}`;

/** No scripts at all, and only this one style sheet, named by its fingerprint. */
export const CONTENT_POLICY = `default-src 'none'; style-src 'sha256-${createHash('sha256').update(STYLE).digest('base64')}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`;

export function pageHtml({ startedAt, tablesRead, tablesNotChecked, result, previous }: SessionState, error: string | null): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>RowRipple</title><style>${STYLE}</style></head>
<body><main><h1>RowRipple</h1>
${error === null ? '' : `<p class="error" role="alert">${esc(error)}</p>`}
<p role="status">${result ? `Starting point: ${clock(startedAt)}.` : `Ready since ${clock(startedAt)}. Click something in your app, then press "Check now". Reading ${count(tablesRead, 'table')}; ${tablesNotChecked} not checked.`}</p>
<form method="post" action="check"><button>Check now</button></form><form method="post" action="next"><button>Start next action</button></form>
<p>This page shows real values from your database.</p>
${result ? resultHtml(result) : ''}
${previous ? `<details><summary>Previous action: ${esc(headline(previous))}</summary>${resultHtml(previous)}</details>` : ''}
</main></body></html>
`;
}
