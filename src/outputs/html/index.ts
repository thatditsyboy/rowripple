import { aboutLateRows, assertSaved, headlineOf, tableName, whyNothingChecked, type SavedCell, type SavedColumn, type SavedLink, type SavedResult, type SavedRow, type SavedTable } from '../../privacy/index.ts';
import { REPORT_STYLE } from './style.ts';

export { COLOURS, REPORT_STYLE } from './style.ts';

/** Without a time or a project name, because a file name travels too. */
export const REPORT_FILE = 'rowripple-report.html';

const LONGEST_VALUE = 2000;
const FOLDED_VALUE = 200;
const MOST_ROWS = 200;

/** Every name and value passes through here. */
const text = (value: string): string => `<bdi>${value
  .replace(/[&<>"'`]/g, (c) => `&#${c.charCodeAt(0)};`)
  .replace(/[\0-\x08\x0b-\x1f\x7f]/g, '\uFFFD')}</bdi>`;
const name = (value: string): string => `<span class="name">${text(value)}</span>`;
const nameOf = (t: SavedTable): string => (t.schema === 'public' ? t.name : tableName(t));
const idOf = (t: SavedTable): string => JSON.stringify([t.schema, t.name]);

const count = (n: number, what: string): string => `${n.toLocaleString('en')} ${what}${n === 1 ? '' : 's'}`;
const list = (items: readonly string[]): string => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)!}`);

const HIDDEN = '<span class="hidden">hidden</span>';
const KINDS = { added: '+ added', changed: '~ changed', removed: '- removed' } as const;

interface Group { readonly table: SavedTable; readonly rows: readonly SavedRow[]; readonly background: boolean; /** Every declared link from here to a changed table, also to itself. */
  readonly pointsTo: readonly { readonly table: SavedTable; readonly links: number }[]; readonly pointedBy: number }

/**
 * One file for somebody who has never heard of RowRipple. It loads nothing and runs nothing.
 * It may say only what is in `report`: the person who saves it has seen exactly that.
 */
export function reportHtml(report: SavedResult): string {
  assertSaved(report);
  const groups = groupRows(report);
  const place = new Map(groups.map(({ table }, i) => [idOf(table), `t${i + 1}`]));
  const link = (t: SavedTable): string => `<a href="#${place.get(idOf(t))}">${name(nameOf(t))}</a>`;
  const shown = groups.flatMap(({ table, rows }) => [...new Set(rows.flatMap((r) => r.columns.filter(isShown).map((c) => c.column)))].map((c) => name(`${nameOf(table)}.${c}`)));
  const changed = new Set(place.keys());
  const same = report.checked.filter((t) => !changed.has(idOf(t)));
  const own = groups.filter((g) => !g.background);
  const other = groups.filter((g) => g.background);
  const details = (some: readonly Group[]): string => {
    const ids = new Set(some.map((g) => idOf(g.table)));
    return `${some.map((g) => tableHtml(g, place.get(idOf(g.table))!, link)).join('\n')}
${report.unmatched.filter((u) => ids.has(idOf(u.table))).map((u) => `<p class="box">${text(u.message)}</p>`).join('')}`;
  };
  const findings = (some: readonly Group[]): string => {
    const ids = new Set(some.map((g) => idOf(g.table)));
    return report.findings.filter((f) => ids.has(idOf(f.table))).map((f) => `<div class="box look"><p><b>Look here:</b> ${text(f.message)} <a href="#${place.get(idOf(f.table))}">See the rows</a></p></div>`).join('');
  };
  const title = headlineOf(report);
  const nothing = whyNothingChecked(report);
  const late = aboutLateRows(report);

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex">
<title>${title}</title><style>${REPORT_STYLE}</style></head><body><main>
<h1>${title}</h1>
${nothing === null ? '' : `<p class="lead"><strong>${nothing}</strong></p>
`}<p class="lead">This report ${nothing === null ? 'compares' : 'was meant to compare'} an app's database just before and just after one action, such as pressing a button. ${nothing === null ? 'It shows which rows were different afterwards.' : ''}</p>
${late === null ? '' : `<p class="lead">${late} Look for "arrived later".</p>
`}${own.length === 0 || other.length === 0 ? '' : `<p class="lead">Not counted here: ${count(rowsIn(other), 'row')} in ${count(other.length, 'table')} that ${other.length === 1 ? 'was' : 'were'} already changing before the action. <a href="#already">They are listed apart.</a></p>
`}${groups.length === 0 ? '' : `<p class="lead">${shown.length === 0 ? '<strong>All values are hidden.</strong> You see which tables and columns were touched, but not what is in them.'
    : `<strong>Values are shown in ${count(shown.length, 'column')}:</strong> ${list(shown)}. All others are hidden.`}</p>`}
${findings(own)}
${own.length === 0 ? '' : `<h2>In short</h2>
${shortly(own, link)}`}
${groups.length === 0 ? '' : `<h2>How to read the details</h2>
<dl class="words"><dt><span class="kind added">+ added</span></dt><dd>The row was not there before.</dd><dt><span class="kind changed">~ changed</span></dt><dd>The row was there. Only the columns that changed are listed, and the key that identifies the row.</dd><dt><span class="kind removed">- removed</span></dt><dd>The row is gone.</dd><dt>${HIDDEN}</dt><dd>There is a value. The person who saved this report did not choose to show it.</dd><dt>empty</dt><dd>The database holds no value there (NULL).</dd></dl>`}
${own.length === 0 ? '' : `<h2>Details</h2>
${details(own)}`}
${other.length === 0 ? '' : `<h2 id="already">Already changing before the action</h2>
<p>${other.length === 1 ? 'This table' : 'These tables'} also changed before the action, so the rows below may have nothing to do with the action.</p>
${findings(other)}
${details(other)}`}
<h2>What was checked</h2>
${report.checked.length + report.notChecked.length === 0 ? '<p>There was no table.</p>' : report.notChecked.length === 0 ? '<p>Every table was checked.</p>' : `<p><strong>${count(report.notChecked.length, 'table')} could not be compared.</strong> Whether anything changed there is not known:</p><ul>${report.notChecked.map((n) => `<li>${name(nameOf(n.table))}: ${text(n.reason)}</li>`).join('')}</ul>`}
${same.length === 0 ? '' : `<details class="box"><summary>${count(same.length, 'table')} ${same.length === 1 ? 'was' : 'were'} checked and did not change</summary><p>${same.map((t) => name(nameOf(t))).join(', ')}</p></details>`}
${report.views.length === 0 ? '' : `<details class="box"><summary>${count(report.views.length, 'view')}, which ${report.views.length === 1 ? 'holds' : 'hold'} no rows of ${report.views.length === 1 ? 'its' : 'their'} own</summary><p>${report.views.map((t) => name(nameOf(t))).join(', ')}</p></details>`}
<h2>What this report can't tell</h2>
<ul><li>A row that was added and removed again in between does not appear.</li><li>Another program that used the database at the same moment would appear here too.</li>
<li>Files, queues, caches and other databases were not compared.</li>${report.notesLeftOut ? '<li>The tool gave extra notes about this result. They are left out, because they can quote the database. Ask the person who sent this.</li>' : ''}</ul>
<p class="foot">Made with RowRipple, a tool that shows which database rows an action changes.</p>
</main></body></html>
`;
}

const rowsIn = (groups: readonly Group[]): number => groups.reduce((n, g) => n + g.rows.length, 0);

function tableHtml({ table, rows, pointsTo, pointedBy }: Group, id: string, link: (t: SavedTable) => string): string {
  const kinds = (['added', 'changed', 'removed'] as const).map((kind) => ({ kind, n: rows.filter((r) => r.kind === kind).length })).filter(({ n }) => n > 0);
  const relation = [pointsTo.length > 0 ? `refers to ${list(pointsTo.map((to) => `${link(to.table)}${to.links === 1 ? '' : ` (${to.links} links)`}`))}` : '', pointedBy > 0 ? `${count(pointedBy, 'other table')} here ${pointedBy === 1 ? 'refers' : 'refer'} to it` : ''].filter(Boolean).join('; ');
  const late = rows.filter((r) => r.late).length;
  const entries = mergeAlike(rows);
  const cut = entries.slice(MOST_ROWS).reduce((n, e) => n + e.length, 0);
  return `<section class="table" id="${id}"><header><h3>${name(nameOf(table))}</h3>${kinds.map(({ kind, n }) => `<span class="${kind}">${KINDS[kind][0]} ${count(n, 'row')} ${kind}</span>`).join('')}${late === 0 ? '' : `<span class="dim">${late.toLocaleString('en')} arrived later</span>`}${relation && `<span class="dim">${relation}</span>`}</header>
${entries.slice(0, MOST_ROWS).map(rowHtml).join('')}${cut === 0 ? '' : `<p class="row dim">${count(cut, 'more row')} changed in this table. They are not in this file.</p>`}</section>`;
}

/** What can be learned from names and kinds of change alone. It stays true whatever is hidden. */
function shortly(groups: readonly Group[], link: (t: SavedTable) => string): string {
  const line = (kind: SavedRow['kind'], detail: (rows: readonly SavedRow[]) => string, between: string): string => {
    const some = groups.map(({ table, rows }) => ({ table, rows: rows.filter((r) => r.kind === kind) })).filter(({ rows }) => rows.length > 0);
    return some.length === 0 ? '' : `<dt><span class="kind ${kind}">${KINDS[kind]}</span></dt><dd>${some.map(({ table, rows }) => `${link(table)}${detail(rows)}`).join(between)}</dd>`;
  };
  const howMany = (rows: readonly SavedRow[]): string => {
    const late = rows.filter((r) => r.late).length;
    const said = [rows.length === 1 ? '' : `${rows.length.toLocaleString('en')} rows`, late === 0 ? '' : late === rows.length ? 'arrived later' : `${late.toLocaleString('en')} arrived later`].filter(Boolean);
    return said.length === 0 ? '' : ` (${said.join(', ')})`;
  };
  const columns = (rows: readonly SavedRow[]): string => `${howMany(rows)}: ${[...new Set(rows.flatMap((r) => r.columns.filter((c) => c.changed).map((c) => c.column)))].map(name).join(', ')}`;
  return `<dl class="words">${line('added', howMany, ', ')}${line('changed', columns, '<br>')}${line('removed', howMany, ', ')}</dl>`;
}

/** Rows without a shown value can look exactly alike. Saying so once is shorter and gives nothing away. */
function mergeAlike(rows: readonly SavedRow[]): SavedRow[][] {
  const alike = new Map<string, SavedRow[]>();
  for (const row of rows) {
    const id = row.columns.some(isShown) ? row.label : JSON.stringify([row.kind, row.late, row.columns]);
    const others = alike.get(id);
    if (others) others.push(row);
    else alike.set(id, [row]);
  }
  return [...alike.values()];
}

function rowHtml(rows: readonly SavedRow[]): string {
  const [{ kind, columns, label, late }] = rows as [SavedRow];
  const named = rows.length === 1 ? text(label) : rows.length === 2 ? `${text(label)} and ${text(rows[1]!.label)}` : `${count(rows.length, 'row')} with the same pattern`;
  const cells = columns.filter((c) => (kind === 'changed' ? c.changed || isShown(c) : isShown(c)));
  const rest = columns.filter((c) => !cells.includes(c));
  const naming = (what: string, state: SavedCell['state']): string => {
    const some = rest.filter((c) => (c.after.state === 'absent' ? c.before : c.after).state === state).map((c) => name(c.column));
    return some.length === 0 ? '' : `<p class="rest">${what}: ${some.join(', ')}</p>`;
  };
  return `<div class="row"><p><span class="kind ${kind}">${KINDS[kind]}</span> <span class="dim">${named}${late ? ', arrived later' : ''}</span></p>${
    cells.length === 0 ? '' : `<dl class="cells">${cells.map((c) => cellHtml(c, kind)).join('')}</dl>`}${
    kind === 'changed' ? naming('Key, not changed and hidden', 'set') : `${naming('Hidden', 'set')}${naming('Empty', 'missing')}`}</div>`;
}

const isShown = (c: SavedColumn): boolean => c.before.state === 'shown' || c.after.state === 'shown';

function cellHtml({ column, before, after, changed }: SavedColumn, kind: SavedRow['kind']): string {
  const value = kind !== 'changed' ? cell(kind === 'added' ? after : before)
    : !changed ? cell(after)
    : before.state === 'set' && after.state === 'set' ? `${HIDDEN} → <i>new value</i>`
    : `${cell(before)} → ${cell(after)}`;
  const isLong = [before, after].some((c) => c.state === 'shown' && c.value.length > 40);
  return `<div${isLong ? ' class="wide"' : ''}><dt>${text(column)}</dt><dd>${value}</dd></div>`;
}

function cell(c: SavedCell): string {
  switch (c.state) {
    case 'absent': return '<i>no such column</i>';
    case 'missing': return '<i>empty</i>';
    case 'set': return HIDDEN;
    case 'shown': {
      if (c.value === '') return '<i>text without characters</i>';
      const more = c.value.length - LONGEST_VALUE;
      const all = `${text(c.value.slice(0, LONGEST_VALUE))}${more > 0 ? ` <i>(${count(more, 'more character')}, not in this file)</i>` : ''}`;
      return c.value.length <= FOLDED_VALUE ? all : `<details><summary>${text(c.value.slice(0, FOLDED_VALUE / 2))}<i>... all ${count(c.value.length, 'character')}</i></summary>${all}</details>`;
    }
  }
}

/** The changed tables, as [schema, name] in JSON, in the order of the report. The first one has the id t1 there. */
export const tableOrder = (report: SavedResult): string[] => groupRows(report).map((g) => idOf(g.table));

/**
 * The table that most others refer to comes first, then its neighbours. Tables without a link come
 * after them, and tables that were already changing before the action come last.
 */
function groupRows({ rows, links }: SavedResult): Group[] {
  const tables = new Map(rows.map((r) => [idOf(r.table), r.table]));
  const joined = (links as readonly SavedLink[]).map((l) => [idOf(l.from), idOf(l.to)] as const).filter(([from, to]) => from !== to);
  const pointing = (id: string): Set<string> => new Set(joined.flatMap(([from, to]) => (to === id ? [from] : [])));
  const pointed = (id: string): Set<string> => new Set(joined.flatMap(([from, to]) => (from === id ? [to] : [])));
  const waiting = [...tables.keys()].map((id) => ({ id, from: pointing(id), to: pointed(id) })).sort((a, b) => b.from.size - a.from.size || Number(b.to.size > 0) - Number(a.to.size > 0));
  const order: typeof waiting = [];
  while (waiting.length > 0) {
    // What is next to a table already listed goes before a new start.
    const last = order.find((t) => waiting.some((w) => t.from.has(w.id) || t.to.has(w.id)));
    const next = last ? waiting.findIndex((w) => last.from.has(w.id) || last.to.has(w.id)) : 0;
    order.push(...waiting.splice(next, 1));
  }
  return order.map(({ id, from }) => {
    const own = rows.filter((r) => idOf(r.table) === id);
    const targets = Map.groupBy(links.filter((l) => idOf(l.from) === id), (l) => idOf(l.to));
    return { table: tables.get(id)!, rows: own, background: own[0]!.background, pointedBy: from.size, pointsTo: [...targets].map(([to, all]) => ({ table: tables.get(to)!, links: all.length })) };
  }).sort((a, b) => Number(a.background) - Number(b.background));
}
