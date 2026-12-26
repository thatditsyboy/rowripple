import { COLOURS, tableOrder } from '../../outputs/html/index.ts';
import { tableName, type OfferedColumn, type SavedResult } from '../../privacy/index.ts';

export interface Screen {
  readonly id: string;
  readonly previewId: string;
  readonly columns: readonly OfferedColumn[];
  readonly ticks: ReadonlySet<number>;
  readonly report: SavedResult;
  readonly warning: string | null;
  /** The text for a pull request. */
  readonly copy: string;
  /** Something about the result that the report itself can't say. */
  readonly remark: string | null;
  readonly notice: string | null;
}

/** With more columns than this, only the first table and those with a finding start open. */
const MANY_COLUMNS = 24;

const escaped = (value: string): string => value.replace(/[&<>"'`]/g, (c) => `&#${c.charCodeAt(0)};`);
/** The real names stand here, so every one passes through this. */
const text = (value: string): string => `<bdi>${escaped(value).replace(/[\0-\x08\x0b-\x1f\x7f]/g, '\uFFFD')}</bdi>`;
const count = (n: number, what: string): string => `${n.toLocaleString('en')} ${what}${n === 1 ? '' : 's'}`;

export function saveScreen({ id, previewId, columns, ticks, report, warning, copy, remark, notice }: Screen): string {
  const tables = Map.groupBy(columns.map((column, i) => ({ ...column, i })), (c) => JSON.stringify([c.table.schema, c.table.name]));
  const found = new Set(report.findings.map((f) => JSON.stringify([f.table.schema, f.table.name])));
  // In the order of the report. A table whose name is hidden there can't be found in it and comes last.
  const order = tableOrder(report);
  const groups = [...tables].map(([id, own]) => ({ name: tableName(own[0]!.table), own, isFound: found.has(id), place: order.indexOf(id) }))
    .sort((a, b) => (a.place < 0 ? order.length : a.place) - (b.place < 0 ? order.length : b.place));
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Save report - RowRipple</title><style>${SAVE_STYLE}</style></head>
<body><form method="post" action="save"><input type="hidden" name="screen" value="${id}">
<header><p><a href="./">Back to the live page</a></p><h1>Save a report</h1>
<p><strong>Every value is hidden until you tick its column.</strong> Tick only what your reader needs to see.</p>${remark === null ? '' : `<p>${text(remark)}</p>`}</header>
<div class="sides"><fieldset><legend>${columns.length === 0 ? 'No rows changed, so there are no values to show' : 'Show the values of these columns'}</legend>
${groups.map(({ name, own, isFound, place }, i) => `<details${place < 0 ? '' : ` data-place="t${place + 1}"`}${isFound || i === 0 || columns.length <= MANY_COLUMNS || own.some((c) => ticks.has(c.i)) ? ' open' : ''}><summary><span class="name">${text(name.replace(/^public\./, ''))}</span> <span class="dim">${count(own.length, 'column')}${isFound ? ', look here' : ''}</span></summary><div class="columns">${
    own.map((c) => `<label><input type="checkbox" name="column" value="${c.i}"${ticks.has(c.i) ? ' checked' : ''}><span><span class="name">${text(c.column)}</span>${c.warning === null ? '' : ' <span class="dim">linked</span>'}${c.holds === null ? '' : ` <span class="mark">${c.holds === 'secret' ? 'secret?' : 'personal?'}</span>`}</span></label>`).join('')}</div></details>`).join('\n')}
${columns.some((c) => c.warning !== null) ? '<p class="dim">"Linked" columns hold the same values as columns of other tables. If you tick one, a warning names them.</p>' : ''}
<button class="update">Update the preview</button></fieldset>
<section id="result" aria-label="Preview"><input type="hidden" name="preview" value="${previewId}">
${notice === null ? '' : `<p class="box warn" role="alert">${text(notice)}</p>`}
<p role="status"><strong>${ticks.size === 0 ? 'All values are hidden.' : `Values are shown from ${count(ticks.size, 'column')}.`}</strong> This is exactly the file that will be saved:</p>
${warning === null ? '' : `<p class="box warn">${text(warning)}</p>`}
<iframe src="preview-${previewId}" title="The report as it will be saved" sandbox></iframe>
<p>This file shows table and column names, which rows changed, and every value in the columns you tick, so read the preview before you send it.</p>
<p><button class="main" formaction="file">Save this file</button></p>
<details class="copy"><summary>Copy for GitHub</summary><div>
<p>A shorter version for a GitHub pull request or issue. It shows the same columns as the file. This is exactly the text that will be copied:</p>
<iframe src="preview-copy-${previewId}" title="The text for a pull request" sandbox></iframe>
<p><button type="button" class="copy-button" hidden>Copy for GitHub</button> <span class="copied" role="status"></span></p>
<details class="raw"><summary>Copy it by hand</summary><textarea readonly rows="8" aria-label="The text for a pull request">${escaped(copy)}</textarea></details>
</div></details></section></div>
</form><script>${SAVE_SCRIPT}</script></body></html>
`;
}

/** The text for a pull request as a page of its own. Between the body tags stands that text and nothing else. */
export const copyFrame = (copy: string): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Text for a pull request</title><style>${COPY_STYLE}</style></head><body>${copy}</body></html>
`;

/** Close to how GitHub shows it. */
export const COPY_STYLE = `
${COLOURS}
body{margin:0;padding:1rem;background:var(--panel);color:var(--ink);font:.9rem/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
h3{margin:0 0 .75rem;font-size:1.2rem}h4{margin:1.25rem 0 .5rem}p,table,details,ul{margin:0 0 .75rem}
table{border-collapse:collapse;display:block;overflow:auto}th,td{padding:.3rem .7rem;border:1px solid var(--line);text-align:left;vertical-align:top}
code{padding:.1rem .3rem;border-radius:4px;background:var(--bg);font:.85em var(--mono);white-space:break-spaces}summary{cursor:pointer}
`;

/** Makes a new preview after every tick. Until it is there, nothing can be saved. Without this script there is a button. */
export const SAVE_SCRIPT = `'use strict';
const form = document.querySelector('form');
document.querySelector('.update').hidden = true;
let latest = 0;
const ready = () => { document.querySelector('.copy-button').hidden = false; };
ready();
form.addEventListener('click', async ({ target }) => {
  if (!target.matches('.copy-button')) return;
  const field = document.querySelector('.raw textarea');
  const said = document.querySelector('.copied');
  try {
    await navigator.clipboard.writeText(field.value);
    said.textContent = 'Copied. Paste it into your pull request.';
  } catch {
    document.querySelector('.raw').open = true;
    field.focus();
    field.select();
    said.textContent = 'Your browser did not allow that. The text is selected below: copy it with Ctrl+C or Cmd+C.';
  }
});
form.addEventListener('change', async ({ target }) => {
  const mine = ++latest;
  const save = document.querySelector('.main');
  save.disabled = true;
  save.textContent = 'Making the preview...';
  // The old text must not be copied for the new choice.
  document.querySelector('.copy').inert = true;
  try {
    const answer = await fetch('save', { method: 'POST', body: new URLSearchParams(new FormData(form)) });
    const next = new DOMParser().parseFromString(await answer.text(), 'text/html').getElementById('result');
    if (mine !== latest) return;
    if (next) {
      // The preview opens at the table whose column was ticked.
      const { place } = target.closest('details').dataset;
      const frame = next.querySelector('iframe');
      // Two frames later, when it has its final width. Before that, the place would be wrong.
      if (place) frame.addEventListener('load', () => requestAnimationFrame(() => requestAnimationFrame(() => { frame.src += '#' + place; })), { once: true });
      next.querySelector('.copy').open = document.querySelector('.copy').open;
      document.getElementById('result').replaceWith(next);
      ready();
    }
    else save.textContent = 'This screen is closed. Open it again from the live page.';
  } catch { save.textContent = 'RowRipple has stopped, so nothing can be saved.'; }
});
`;

export const SAVE_STYLE = `
${COLOURS}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:1rem/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
form{max-width:80rem;margin:auto;padding:1.5rem 1.25rem 3rem}
h1{margin:.75rem 0 .25rem;font-size:1.8rem;letter-spacing:-.02em}p{margin:.5rem 0}
.dim{color:var(--dim);font-size:.9rem}.name{font-family:var(--mono);font-size:.9rem;overflow-wrap:anywhere}
a{color:inherit;text-decoration-color:var(--edge);text-underline-offset:.2em}
:focus-visible{outline:3px solid var(--focus);outline-offset:2px;border-radius:4px}
.sides{display:grid;grid-template-columns:minmax(16rem,24rem) minmax(0,1fr);gap:2rem;margin-top:1.25rem;align-items:start}
fieldset{min-width:0;margin:0;padding:0;border:0}legend{padding:0;font-weight:600;font-size:1.1rem}
fieldset details{margin-top:.6rem;border:1px solid var(--line);border-radius:8px;background:var(--panel)}summary{padding:.5rem .9rem;cursor:pointer}summary .name{font-weight:600}
.mark{color:var(--mod);font-size:.85rem}.columns{padding:0 .9rem .6rem}label{display:flex;gap:.6rem;align-items:center;min-height:2rem;cursor:pointer}input[type=checkbox]{flex:none;width:1.15rem;height:1.15rem;margin:0;accent-color:var(--focus)}
.box{padding:.6rem .9rem;border-radius:8px;border:1px solid var(--mod);background:var(--modbg)}
#result{position:sticky;top:1rem}iframe{display:block;width:100%;height:calc(100vh - 27rem);min-height:20rem;border:1px solid var(--edge);border-radius:8px;background:var(--bg)}
.copy{margin-top:1.25rem;border:1px solid var(--line);border-radius:8px;background:var(--panel)}.copy>div{padding:0 .9rem .9rem}.copy iframe{height:24rem;min-height:0}.copy[inert]{opacity:.6}
textarea{display:block;width:100%;margin-top:.5rem;font:.8rem/1.4 var(--mono);background:var(--bg);color:inherit;border:1px solid var(--edge);border-radius:6px}
button{font:inherit;min-height:2.75rem;padding:.4rem 1.1rem;border:1px solid var(--edge);border-radius:6px;background:var(--panel);color:inherit;cursor:pointer}
button.main{background:var(--ink);border-color:var(--ink);color:var(--bg);font-weight:600}button:disabled{opacity:.6;cursor:default}[hidden]{display:none}
@media(max-width:52rem){.sides{grid-template-columns:1fr}#result{position:static}}
`;
