import { createHash } from 'node:crypto';
import type { Change, Row, Value } from '../core/result.ts';
import { count, type ActionData, type AppLink, type PageData, type TableData, type TableName } from './data.ts';
import { SCRIPT } from './script.ts';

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

const list = (items: readonly string[]): string => `<ul>${items.map((i) => `<li>${i}</li>`).join('')}</ul>`;
const TITLES = { added: 'Added', removed: 'Removed', changed: 'Changed' } as const;

function changeHtml(c: Change, later: string | null): string {
  const key = c.key ? Object.entries(c.key).map(([k, v]) => `${name(k)} ${show(v)}`).join(', ') : 'no primary key';
  const body = c.kind === 'changed'
    ? `<table><thead><tr><th scope="col">Column</th><th scope="col">Before</th><th scope="col">After</th></tr></thead><tbody>${
      c.changedColumns.map((k) => `<tr><th scope="row">${name(k)}</th><td>${show(cell(c.before, k))}</td><td>${show(cell(c.after, k))}</td></tr>`).join('')}</tbody></table>`
    : `<table><tbody>${Object.entries(c.after ?? c.before).map(([k, v]) => `<tr><th scope="row">${name(k)}</th><td>${show(v)}</td></tr>`).join('')}</tbody></table>`;
  return `<section class="${c.kind}"><h4>${TITLES[c.kind]}: ${key}${later === null ? '' : ` <em>${esc(later)}</em>`}</h4>${body}</section>`;
}
/** A plain lookup would find built-in properties for a missing column with a name like "constructor". */
const cell = (row: Row, column: string): Value | undefined => (Object.hasOwn(row, column) ? row[column] : undefined);

/** `key` lets the script find the same element again after an update, and keep it open, focused and in place. */
const key = (...parts: readonly string[]): string => `data-key="${esc(parts.join(' '))}"`;

const muteButton = ({ id, name: table }: TableName, on: boolean): string =>
  `<form method="post" action="${on ? 'mute' : 'unmute'}"><input type="hidden" name="table" value="${esc(id)}"><button aria-label="${on ? 'Mute' : 'Check again'}: ${esc(table)}">${on ? 'Mute' : 'Check again'}</button></form>`;

const tableHtml = ({ table, changes }: TableData, canMute: boolean): string =>
  `<div ${key('table', table.id)}><h3>${name(table.name)}${canMute ? ` ${muteButton(table, true)}` : ''}</h3>${changes.map((c) => changeHtml(c.change, c.later)).join('')}</div>`;

const findingsHtml = (all: readonly string[], ...where: readonly string[]): string =>
  (all.length === 0 ? '' : `<div class="finding" ${key(...where)}><h3>Worth a look</h3>${list(all.map(name))}</div>`);

/** Only the action under way can be changed, so only it has buttons. */
function actionHtml(a: ActionData, isCurrent: boolean): string {
  const names = (all: readonly TableName[]): string => list(all.map((t) => name(t.name)));
  const which = isCurrent ? 'current' : 'previous';
  return `<p>${esc(a.times)}</p>
${a.cut === null ? '' : `<p><strong>${esc(a.cut)}</strong></p>`}
${findingsHtml(a.findings, which, 'findings')}
${a.tables.map((t) => tableHtml(t, isCurrent)).join('')}
${a.background === null ? '' : `<details ${key(which, 'background')}><summary>${esc(a.background.headline)}</summary>${findingsHtml(a.background.findings, which, 'background findings')}${a.background.tables.map((t) => tableHtml(t, isCurrent)).join('')}</details>`}
<div ${key(which, 'not checked')}><h3>Not checked: ${a.notChecked.length}</h3>
${list(a.notChecked.map((n) => `${name(n.table.name)}: ${esc(n.reason)}${isCurrent && n.muted ? ` ${muteButton(n.table, false)}` : ''}`))}</div>
${a.notes.length > 0 ? `<div ${key(which, 'notes')}><h3>Please note</h3>${list(a.notes.map(name))}</div>` : ''}
<details ${key(which, 'checked')}><summary>Checked: ${count(a.checked.length, 'table')}</summary>${names(a.checked)}</details>
${a.views.length > 0 ? `<details ${key(which, 'views')}><summary>Views, which hold no rows of their own: ${a.views.length}</summary>${names(a.views)}</details>` : ''}`;
}

/** A new tab, so that this page keeps watching. */
const backTo = (app: AppLink | null): string =>
  (app === null ? '' : ` <a href="${esc(app.address)}" target="_blank" rel="noopener noreferrer">Back to ${esc(app.name)}</a>`);

/** The parts of the page that change while it is open, by the id of the element that holds them. */
export type Parts = Readonly<Record<'said' | 'activity' | 'trouble' | 'buttons' | 'action' | 'previous', string>>;

export function partsOf(data: PageData): Parts {
  return {
    said: esc(data.said),
    activity: esc(data.activity),
    trouble: data.trouble === null ? '' : `<p class="trouble">${esc(data.trouble)}</p>`,
    buttons: data.ready ? '<form method="post" action="check"><button>Check now</button></form> <form method="post" action="next"><button>Start next action</button></form>' + backTo(data.app) : '',
    action: data.action === null ? '' : `${data.action.background === null ? '' : `<p>${esc(data.action.background.headline)}</p>`}${actionHtml(data.action, true)}`,
    previous: data.previous === null ? '' : `<details ${key('previous')}><summary>Previous action: ${esc(data.previous.headline)}</summary>${actionHtml(data.previous, false)}</details>`,
  };
}

const STYLE = `:root{color-scheme:light dark;overflow-anchor:none}body{font:1rem/1.5 system-ui,sans-serif;max-width:60rem;margin:2rem auto;padding:0 1rem}
section{border:1px solid;border-left-width:5px;padding:.25rem 1rem .75rem;margin:.75rem 0;overflow-x:auto}
.added{border-color:#2a8a4a}.removed{border-color:#c33}.changed{border-color:#a70}
h4{margin:.5rem 0}h4 em{font-weight:400}th,td{text-align:left;vertical-align:top;padding:.1rem 1rem .1rem 0}tbody th{font-weight:500}
td,h4{white-space:pre-wrap;overflow-wrap:anywhere}td{font-family:ui-monospace,monospace}
#said{font-size:1.3rem;font-weight:600}form{display:inline}button{font:inherit;padding:.4rem .8rem}h3 button,li button{font-size:.8rem;font-weight:400;padding:.1rem .5rem}.trouble{border:2px solid #c33;padding:.75rem}.finding{border:2px solid #a70;padding:0 .75rem}`;

const print = (code: string): string => `'sha256-${createHash('sha256').update(code).digest('base64')}'`;
/** Only this one style sheet and this one script, named by their fingerprints. */
export const CONTENT_POLICY = `default-src 'none'; style-src ${print(STYLE)}; script-src ${print(SCRIPT)}; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`;

export function pageHtml(data: PageData): string {
  const parts = partsOf(data);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>RowRipple</title><style>${STYLE}</style></head>
<body><main><h1>RowRipple</h1>
<p id="said" role="status">${parts.said}</p>
<p id="activity">${parts.activity}</p>
<div id="trouble" role="alert">${parts.trouble}</div>
<div id="buttons">${parts.buttons}</div>
<p>This page shows real values from your database.</p>
<div id="action">${parts.action}</div>
<div id="previous">${parts.previous}</div>
</main><script>${SCRIPT}</script></body></html>
`;
}
