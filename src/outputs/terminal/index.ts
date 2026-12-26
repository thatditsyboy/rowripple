import { tableId, tableName, type Change, type Result, type Row, type TableRef, type Value } from '../../core/result.ts';

/** Short enough to read at a glance, and to paste into a chat with a coding tool. Everything is in the JSON. */
const MOST_TABLES = 10;
const MOST_ROWS = 5;
const MOST_COLUMNS = 8;
const MOST_SENTENCES = 5;
const LONGEST_VALUE = 60;

export interface Look {
  readonly colour: boolean;
  /** Positions of the changes that were seen only after a wait. */
  readonly late?: ReadonlySet<number>;
}

const KINDS = { added: { sign: '+', colour: 32 }, changed: { sign: '~', colour: 33 }, removed: { sign: '-', colour: 31 } } as const;

export function resultText(result: Result, { colour, late = new Set() }: Look): string {
  const paint = (code: number, text: string): string => (colour ? `\x1b[${code}m${text}\x1b[0m` : text);
  const tables = byTable(result.changes);
  const lines = [paint(1, headline(result, tables.length))];

  if (result.findings.length > 0) lines.push('', ...some(result.findings.map((f) => paint(33, `! ${safe(f.message)}`)), MOST_SENTENCES, 'finding'));

  for (const { table, rows } of tables.slice(0, MOST_TABLES)) {
    lines.push('', `${paint(1, nameOf(table))}: ${countKinds(rows.map((r) => r.change))}`);
    lines.push(...some(rows.map(({ change, at }) => {
      const { sign, colour: code } = KINDS[change.kind];
      return `  ${paint(code, `${sign} ${change.kind.padEnd(7)}`)} ${cellsOf(change)}${late.has(at) ? ' (late)' : ''}`;
    }), MOST_ROWS, 'row', '  '));
  }
  const rest = tables.slice(MOST_TABLES);
  if (rest.length > 0) lines.push('', `And in ${count(rest.length, 'more table')}: ${rest.map((t) => `${nameOf(t.table)} (${countKinds(t.rows.map((r) => r.change))})`).join('; ')}`);

  if (late.size > 0) lines.push('', '(late): seen only after the wait, so it was saved after the command ended.');
  if (result.notChecked.length > 0) {
    lines.push('', paint(1, `Not checked, so nothing is known about changes in ${result.notChecked.length === 1 ? 'this table' : `these ${result.notChecked.length} tables`}:`));
    for (const [reason, names] of byReason(result)) lines.push(`  ${names.join(', ')}: ${safe(reason)}`);
  }
  if (result.notes.length > 0) lines.push('', ...some(result.notes.map((n) => `Note: ${safe(n)}`), MOST_SENTENCES, 'note'));
  return `${lines.join('\n')}\n`;
}

function headline({ changes, checked, notChecked }: Result, tables: number): string {
  const gap = notChecked.length > 0 ? ` ${notChecked.length} not checked.` : '';
  if (checked.length === 0) {
    const reasons = new Set(notChecked.map((n) => n.reason));
    return reasons.size === 0 ? 'This database has no tables to check.' : `Nothing could be checked. ${reasons.size === 1 ? `Reason: ${safe(notChecked[0]!.reason)}.` : 'The reasons are below.'}`;
  }
  if (changes.length === 0) return `No rows changed in the ${count(checked.length, 'table')} checked.${gap}`;
  return `${count(changes.length, 'row')} changed in ${count(tables, 'table')}.${gap}`;
}

interface TableChanges { readonly table: TableRef; readonly rows: { readonly change: Change; readonly at: number }[] }

function byTable(changes: readonly Change[]): TableChanges[] {
  const tables = new Map<string, TableChanges>();
  changes.forEach((change, at) => {
    const id = tableId(change.table);
    const entry = tables.get(id) ?? { table: change.table, rows: [] };
    entry.rows.push({ change, at });
    tables.set(id, entry);
  });
  return [...tables.values()];
}

/** Often one cause hides many tables. Every table is still named. */
function byReason({ notChecked }: Result): Map<string, string[]> {
  const reasons = new Map<string, string[]>();
  for (const { table, reason } of notChecked) {
    const names = reasons.get(reason);
    if (names) names.push(nameOf(table));
    else reasons.set(reason, [nameOf(table)]);
  }
  return reasons;
}

function countKinds(changes: readonly Change[]): string {
  return (['added', 'changed', 'removed'] as const).flatMap((kind) => {
    const n = changes.filter((c) => c.kind === kind).length;
    return n > 0 ? `${n.toLocaleString('en')} ${kind}` : [];
  }).join(', ');
}

function cellsOf(change: Change): string {
  if (change.kind !== 'changed') return cells(Object.entries(change.after ?? change.before).map(([column, value]) => `${safe(column)}=${show(value)}`));
  const { key, before, after, changedColumns } = change;
  const differences = changedColumns.map((column) => `${safe(column)}: ${sideBySide(cell(before, column), cell(after, column))}`);
  return `${key === null ? '' : `${cells(Object.entries(key).map(([column, value]) => `${safe(column)}=${show(value)}`))}  `}${cells(differences)}`;
}
const cells = (all: readonly string[]): string =>
  [...all.slice(0, MOST_COLUMNS), ...(all.length > MOST_COLUMNS ? [`and ${count(all.length - MOST_COLUMNS, 'more column')}`] : [])].join('  ');
/** A plain lookup would find built-in properties for a column with a name like "constructor". */
const cell = (row: Row, column: string): Value => (Object.hasOwn(row, column) ? row[column]! : null);

/** Long values are cut near their first difference. Cut at the start, both sides could look the same. */
function sideBySide(before: Value, after: Value): string {
  let from = 0;
  if (before !== null && after !== null && Math.max(before.length, after.length) > LONGEST_VALUE) {
    while (from < before.length && before[from] === after[from]) from++;
    from = Math.max(0, from - LONGEST_VALUE / 4);
  }
  return `${show(before, from)} -> ${show(after, from)}`;
}

function show(value: Value, from = 0): string {
  if (value === null) return 'NULL';
  const part = value.slice(from, from + LONGEST_VALUE);
  const text = `${from > 0 ? '...' : ''}${safe(part)}${value.length > from + LONGEST_VALUE ? `... (${count(value.length, 'character')})` : ''}`;
  // Quotes only where the end of the value, or its difference from NULL, would be unclear.
  return /^$|^NULL$|^\s|\s$| {2}|->/.test(text) ? `"${text}"` : text;
}

const SHORT: Readonly<Record<string, string>> = { '\n': '\\n', '\r': '\\r', '\t': '\\t' };
/** Makes characters visible that could move the cursor, change colours or reorder text. */
const safe = (text: string): string => text.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, (c) => SHORT[c] ?? `\\u{${c.codePointAt(0)!.toString(16)}}`);

const nameOf = (table: TableRef): string => safe(table.schema === 'public' ? table.name : tableName(table));
const count = (n: number, what: string): string => `${n.toLocaleString('en')} ${what}${n === 1 ? '' : 's'}`;

function some(lines: readonly string[], most: number, what: string, indent = ''): string[] {
  return lines.length <= most ? [...lines] : [...lines.slice(0, most), `${indent}and ${count(lines.length - most, `more ${what}`)}`];
}
