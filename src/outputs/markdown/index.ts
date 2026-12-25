import { assertSaved, tableName, type SavedCell, type SavedColumn, type SavedFinding, type SavedResult, type SavedRow, type SavedTable, type SavedUnmatched } from '../../privacy/index.ts';

/** GitHub accepts 65,536 characters in one comment. The rest is room for the author's own words. */
export const LARGEST_COPY = 60_000;

const MOST_COLUMNS = 12;
const MOST_NAMES = 8;
const LONGEST_NAME = 100;
const LONGEST_VALUE = 300;
/** Longer tables show the first rows and fold the others. A table is folded only if that hides a good part of it. */
const OPEN_ROWS = 10;
const MOST_OPEN_ROWS = 15;
const OPEN_NAMES = 5;

/**
 * The report as text to paste into a GitHub pull request or issue. `order` is that of the HTML report.
 *
 * It is one block of the HTML that GitHub's Markdown allows, without a blank line. Markdown is not
 * read inside such a block, so no name or value can become Markdown. GitHub looks for mentions and
 * links afterwards, but not inside <code>, so every name and value stands in <code>. The preview can
 * show the very same text, because it is HTML.
 */
export function pullRequestText(report: SavedResult, order: readonly string[]): string {
  assertSaved(report);
  const groups = Map.groupBy(report.rows, (r) => idOf(r.table));
  const tables = order.map((id) => groups.get(id)!);
  const own = tables.filter(([row]) => !row!.background);
  const other = tables.filter(([row]) => row!.background);
  const shown = tables.flatMap((rows) => [...new Set(rows.flatMap((r) => r.columns.filter(isShown).map((c) => c.column)))].map((c) => code(`${nameOf(rows[0]!.table)}.${c}`)));
  const lines = [
    `<h3>${headline(own, other)}</h3>`,
    own.length === 0 || other.length === 0 ? '' : `<p>Not counted here: ${count(other.flat().length, 'row')} in ${count(other.length, 'table')} that ${other.length === 1 ? 'was' : 'were'} already changing before the action.</p>`,
    report.rows.length === 0 ? '' : shown.length === 0 ? '<p>All values are hidden.</p>' : `<p>Values are shown from ${someOf(shown, MOST_NAMES, 'column')}. All others are hidden.</p>`,
    part(report, own, 30_000),
    other.length === 0 ? '' : `<h4>Already changing before the action</h4>\n${part(report, other, 15_000)}`,
    notChecked(report),
    `<p>Limits: a row added and removed again in between does not appear. Another program that used the database at the same moment would. Files, queues, caches and other databases were not compared.${
      report.notesLeftOut ? ' The tool gave extra notes, which are left out because they can quote the database.' : ''}</p>`,
    '<p><sub>Made with RowRipple, a tool that shows which database rows an action changes.</sub></p>',
  ];
  return `${lines.filter(Boolean).join('\n')}\n`;
}

type Rows = readonly SavedRow[];

/** The same words as in the HTML report. */
function headline(own: readonly Rows[], other: readonly Rows[]): string {
  if (own.length > 0) return `${count(own.flat().length, 'row')} changed in ${count(own.length, 'table')} during one action`;
  if (other.length === 0) return 'No rows changed in the tables that were checked';
  return `${count(other.flat().length, 'row')} changed, only in ${count(other.length, 'table')} that ${other.length === 1 ? 'was' : 'were'} already changing before the action`;
}

/** `room` is how many bytes the part may take, shared out so that each kind of thing gets some. */
function part(report: SavedResult, tables: readonly Rows[], room: number): string {
  if (tables.length === 0) return '';
  const ids = new Set(tables.map(([row]) => idOf(row!.table)));
  const findings = report.findings.filter((f) => ids.has(idOf(f.table)));
  const finding = (f: SavedFinding): string =>
    `<p><strong>Look here:</strong> ${code(nameOf(f.table))} got ${f.rows.length} rows that match in everything except their key and times. This may be intended.</p>`;
  const unmatched = report.unmatched.filter((u) => ids.has(idOf(u.table)));
  const noKey = (u: SavedUnmatched): string =>
    `<p>Rows of ${code(nameOf(u.table))} could not be matched by a key, so an edited row shows as one removed and one added.</p>`;
  const values = tables.flat().reduce((n, r) => n + r.columns.filter(isShown).length, 0);
  return [
    ...fit(findings, finding, room * 0.06, (n) => `<p>${count(n, 'more finding')} left out of this copy.</p>`),
    ...tableOf(['Table', 'What happened', 'Columns that changed'], tables, tables.length, touched, room * 0.3, 'table'),
    ...tableOf(['Row', 'Column', 'Before', 'After'], valuesIn(tables), values, ([row, { column, before, after }]) =>
      `<tr><td>${code(row)}</td><td>${code(column)}</td><td>${cell(before)}</td><td>${cell(after)}</td></tr>`, room * 0.55, 'value'),
    ...fit(unmatched, noKey, room * 0.06, (n) => `<p>The same is true for ${count(n, 'more table')}.</p>`),
  ].join('\n');
}

const SIGNS = { added: '+', changed: '~', removed: '-' } as const;

function touched(rows: Rows): string {
  const kinds = (['added', 'changed', 'removed'] as const).map((kind) => ({ kind, n: rows.filter((r) => r.kind === kind).length })).filter(({ n }) => n > 0);
  const columns = [...new Set(rows.flatMap((r) => (r.kind === 'changed' ? r.columns.filter((c) => c.changed).map((c) => c.column) : [])))];
  return `<tr><td>${code(nameOf(rows[0]!.table))}</td><td>${kinds.map(({ kind, n }) => `${SIGNS[kind]} ${count(n, 'row')} ${kind}`).join('<br>')}</td><td>${
    columns.length === 0 ? '' : someOf(columns.map((c) => code(c)), MOST_COLUMNS, 'column')}</td></tr>`;
}

const isShown = (c: SavedColumn): boolean => c.before.state === 'shown' || c.after.state === 'shown';

/** One by one, because there can be a million and only the first ones are written. */
function* valuesIn(tables: readonly Rows[]): Generator<readonly [row: string, column: SavedColumn]> {
  for (const rows of tables) for (const { label, columns } of rows) for (const column of columns) if (isShown(column)) yield [label, column];
}

function notChecked({ notChecked: all }: SavedResult): string {
  if (all.length === 0) return '<p>Every table was checked.</p>';
  // The reasons are fixed sentences of the privacy part, without a name or a value.
  const items = fit(all, (n) => `<li>${code(nameOf(n.table))}: ${n.reason}</li>`, 5000, (n) => `<li>${count(n, 'more table')}, left out of this copy.</li>`);
  const list = `<ul>\n${items.join('\n')}\n</ul>`;
  return `<p><strong>${count(all.length, 'table')} could not be compared.</strong> Whether anything changed there is not known.</p>\n${
    all.length <= OPEN_NAMES ? list : `<details><summary>Show which</summary>\n${list}\n</details>`}`;
}

/** A table whose first rows are open. The others are folded in a second one. */
function tableOf<T>(heads: readonly string[], rows: Iterable<T>, total: number, write: (row: T) => string, room: number, what: string): string[] {
  if (total === 0) return [];
  const table = (some: readonly string[]): string => `<table>\n<tr>${heads.map((h) => `<th>${h}</th>`).join('')}</tr>\n${some.join('\n')}\n</table>`;
  const kept = written(rows, write, room);
  const open = kept.length > MOST_OPEN_ROWS ? OPEN_ROWS : kept.length;
  const folded = kept.slice(open);
  return [
    kept.length === 0 ? '' : table(kept.slice(0, open)),
    folded.length === 0 ? '' : `<details><summary>Show ${count(folded.length, `more ${what}`)}</summary>\n${table(folded)}\n</details>`,
    kept.length === total ? '' : `<p>${count(total - kept.length, `more ${what}`)} left out of this copy to keep it short.</p>`,
  ].filter(Boolean);
}

/** The first items that fit into `room` bytes, and a last one that tells how many are missing. */
function fit<T>(items: readonly T[], write: (item: T) => string, room: number, missing: (n: number) => string): string[] {
  const kept = written(items, write, room);
  return kept.length < items.length ? [...kept, missing(items.length - kept.length)] : kept;
}

function written<T>(items: Iterable<T>, write: (item: T) => string, room: number): string[] {
  const kept: string[] = [];
  for (const item of items) {
    const text = write(item);
    room -= sizeOf(text) + 1;
    if (room < 0) break;
    kept.push(text);
  }
  return kept;
}

/** In bytes, which are never fewer than the characters that GitHub counts. */
export const sizeOf = (text: string): number => new TextEncoder().encode(text).length;

function cell(c: SavedCell): string {
  switch (c.state) {
    case 'absent': return '';
    case 'missing': return '<em>empty</em>';
    case 'set': return '<em>hidden</em>';
    case 'shown': return c.value === '' ? '<em>text without characters</em>' : code(c.value, LONGEST_VALUE);
  }
}

/**
 * Every name and value passes through here. All ASCII punctuation is written as a code, so nothing can
 * end the <code>, and the text stays harmless where it is not read as HTML, such as in the message of a
 * squashed commit. The codes are hexadecimal, because "&#64;" itself holds what looks like issue 64.
 * A line break is a code too: GitHub shows it, but hides <br> inside <code>.
 * <wbr> is invisible. It keeps "@" and "#" apart from what follows even without the <code>.
 */
function code(value: string, longest = LONGEST_NAME): string {
  const characters = [...value];
  const more = characters.length - longest;
  const safe = characters.slice(0, longest).join('')
    .replace(/[!-/:-@[-^`{-~]/g, (c) => `&#x${c.charCodeAt(0).toString(16)};${c === '@' || c === '#' ? '<wbr>' : ''}`)
    .replace(/\r\n?|\n/g, '&#xa;')
    // Control characters, halves of characters, and marks that turn the direction of the text around them.
    .replace(/[\0-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]|\p{Cs}/gu, '\uFFFD');
  return `<code>${safe}</code>${more > 0 ? ` <em>(${count(more, 'more character')})</em>` : ''}`;
}

function someOf(names: readonly string[], most: number, what: string): string {
  const more = names.length - most;
  return more > 0 ? `${names.slice(0, most).join(', ')} and ${count(more, `more ${what}`)}` : names.join(', ');
}

const count = (n: number, what: string): string => `${n.toLocaleString('en')} ${what}${n === 1 ? '' : 's'}`;
const nameOf = (t: SavedTable): string => (t.schema === 'public' ? t.name : tableName(t));
const idOf = (t: SavedTable): string => JSON.stringify([t.schema, t.name]);
