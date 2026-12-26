import { tableId, tableName, type Change, type NotCheckedCode, type Result, type Row, type TableRef } from '../core/result.ts';
import { choiceId, linkedColumns, type ColumnChoice } from './linked.ts';
import { seemsToHold, standIns } from './names.ts';
import { SAVED_FORMAT, seal, type SavedCell, type SavedColumn, type SavedResult, type SavedRow, type SavedTable } from './saved.ts';

/** One line of the save screen, with the real names. Every line starts unticked. */
export interface OfferedColumn extends ColumnChoice {
  /** A sentence naming the hidden columns that ticking this one can also give away, if any. */
  readonly warning: string | null;
  /** What its name suggests, for a mark in the list. */
  readonly holds: 'secret' | 'personal' | null;
}

export interface Preview {
  /** Save this very object. */
  readonly report: SavedResult;
  /** What the ticks can give away: likely secrets and personal data, and hidden values that they imply. For the save screen only: it holds real names. */
  readonly warning: string | null;
}

export interface SaveDraft {
  readonly columns: readonly OfferedColumn[];
  /** Shows the ticked columns and hides the rest. */
  preview(ticked: readonly ColumnChoice[]): Preview;
}

/** The reader's own sentence can quote a database error, and the error can quote a row. */
const REASONS: Record<NotCheckedCode, string> = {
  'hidden-rows': 'Some rows may be hidden from the database user.',
  locked: 'Another program had locked it.',
  'no-permission': 'The database user may not read it.',
  'too-large': 'It is too large.',
  'too-slow': 'Reading it took too long.',
  muted: 'The person who made this report chose to stop checking it.',
  'other-database': 'Its rows are in another database.',
  unsupported: 'RowRipple cannot read this kind of table.',
  failed: 'Reading it failed.',
};

/**
 * Call once when the save screen opens. Row labels then stay the same while columns are ticked.
 * `background` has the tables that changed before the action too, and `late` says for each of
 * `result.changes` whether it came after the first ones. Such rows get a mark.
 */
export function prepareSave(result: Result, background: readonly TableRef[] = [], late: readonly boolean[] = []): SaveDraft {
  const wasChanging = new Set(background.map(tableId));
  const cameLate = new Set(result.changes.filter((_, i) => late[i]));
  const nameTable = tableNamer(result);
  const nameColumn = standIns('column');
  const byName = (a: TableRef, b: TableRef): number => compareText(tableName(nameTable(a)), tableName(nameTable(b)));

  const changed = changesByTable(result.changes).sort((a, b) => byName(a.table, b.table));
  const columns = changed.flatMap(choicesFor);
  // Named here, in table order, so that a stand-in's number says nothing about the rows.
  for (const { column } of columns) nameColumn(column);

  const shortName = shortNamer(changed.map((c) => nameTable(c.table)));
  const labelled = labelRows(changed, (t) => shortName(nameTable(t)));
  const place = new Map(labelled.map(({ change }, i) => [change, i]));
  const isChanged = new Set(changed.map((c) => tableId(c.table)));

  // Readers sort links by the real names. Shuffling first keeps that order out of the stand-in numbers too.
  const links = shuffled(result.links)
    .filter((l) => isChanged.has(tableId(l.from)) && isChanged.has(tableId(l.to)))
    .map((l) => ({
      from: nameTable(l.from), fromColumns: l.fromColumns.map(nameColumn),
      to: nameTable(l.to), toColumns: l.toColumns.map(nameColumn),
    }))
    .sort((a, b) => compareText(JSON.stringify(a), JSON.stringify(b)));
  const findings = result.findings
    .map((f) => ({ finding: f, places: f.changes.map((i) => place.get(result.changes[i]!)!).sort((a, b) => a - b) }))
    .sort((a, b) => a.places[0]! - b.places[0]!)
    .map(({ finding, places }) => ({
      rule: finding.rule, table: nameTable(finding.table), rows: places.map((p) => labelled[p]!.label),
      message: `${shortName(nameTable(finding.table))} got ${places.length} rows that match in everything except their key and times. This may be intended.`,
    }));
  const unticked: Omit<SavedResult, symbol | 'rows'> = {
    format: SAVED_FORMAT, database: result.database,
    checked: result.checked.map((c) => c.table).sort(byName).map(nameTable),
    notChecked: result.notChecked.toSorted((a, b) => byName(a.table, b.table))
      .map(({ table, code }) => ({ table: nameTable(table), code, reason: REASONS[code] })),
    views: result.views.toSorted(byName).map(nameTable),
    links, findings,
    unmatched: changed.filter(mayHoldSplitEdits).map(({ table }) => ({
      table: nameTable(table),
      message: `Rows of ${shortName(nameTable(table))} could not be matched by a key, so an edited row shows as one removed and one added.`,
    })),
    notesLeftOut: result.notes.length > 0,
  };

  const offered = new Set(columns.map(choiceId));
  const alsoRevealed = linkedColumns(result.links, columns);
  return {
    columns: columns.map((c) => ({ ...c, warning: warn('Ticking this column', alsoRevealed([c])), holds: seemsToHold(c.column) })),
    preview(ticked) {
      const show = new Set(ticked.map(choiceId));
      if ([...show].some((id) => !offered.has(id))) throw new Error('A ticked column is not part of this result. Open the save screen again and choose from its list.');
      const rows: SavedRow[] = labelled.map(({ change, label }) => ({
        table: nameTable(change.table), label, kind: change.kind, background: wasChanging.has(tableId(change.table)), late: cameLate.has(change),
        columns: columnsOf(change).map((column): SavedColumn => {
          const shown = show.has(choiceId({ table: change.table, column }));
          return {
            column: nameColumn(column),
            changed: change.kind !== 'changed' || change.changedColumns.includes(column),
            before: cell(change.before, column, shown), after: cell(change.after, column, shown),
          };
        }),
      }));
      const saved: Omit<SavedResult, symbol> = { ...unticked, rows };
      return { report: seal(saved), warning: [warnOfNames(ticked), warn('The columns you ticked', alsoRevealed(ticked))].filter(Boolean).join(' ') || null };
    },
  };
}

function listed(columns: readonly ColumnChoice[]): string {
  const names = columns.map((c) => `${tableName(c.table).replace(/^public\./, '')}.${c.column}`);
  return names.length === 1 ? names[0]! : `${names.slice(0, -1).join(', ')} and ${names.at(-1)!}`;
}

function warnOfNames(ticked: readonly ColumnChoice[]): string | null {
  const [secret, personal] = (['secret', 'personal'] as const).map((kind) => ticked.filter((c) => seemsToHold(c.column) === kind)) as [ColumnChoice[], ColumnChoice[]];
  return [
    secret.length > 0 ? `Going by the name, ${listed(secret)} may hold a password, a key or something else that lets somebody log in. Hide it again, unless you are sure.` : '',
    personal.length > 0 ? `Going by the name, ${listed(personal)} may hold personal data.` : '',
  ].filter(Boolean).join(' ') || null;
}

function warn(what: string, revealed: readonly ColumnChoice[]): string | null {
  if (revealed.length === 0) return null;
  return `${what} can also give away hidden values in ${listed(revealed)}, because the database links these columns.`;
}

function cell(row: Row | null, column: string, shown: boolean): SavedCell {
  if (row === null || !Object.hasOwn(row, column)) return { state: 'absent' };
  const value = row[column]!;
  if (value === null) return { state: 'missing' };
  return shown ? { state: 'shown', value } : { state: 'set' };
}

const allColumns = (c: Change): string[] => [...new Set([...Object.keys(c.before ?? {}), ...Object.keys(c.after ?? {})])];

/** Columns of a changed row that did not change stay out, because nobody asked for them. */
function columnsOf(change: Change): string[] {
  if (change.kind !== 'changed') return allColumns(change);
  const wanted = new Set([...Object.keys(change.key ?? {}), ...change.changedColumns]);
  return allColumns(change).filter((c) => wanted.has(c));
}

interface TableChanges { readonly table: TableRef; readonly changes: readonly Change[] }

function changesByTable(changes: readonly Change[]): TableChanges[] {
  const groups = new Map<string, { table: TableRef; changes: Change[] }>();
  for (const change of changes) {
    const group = groups.get(tableId(change.table)) ?? { table: change.table, changes: [] };
    group.changes.push(change);
    groups.set(tableId(change.table), group);
  }
  return [...groups.values()];
}

/** Without a key, a removed and an added row may be one row before and after an edit. */
const mayHoldSplitEdits = ({ changes }: TableChanges): boolean =>
  changes.some((c) => c.key === null) && changes.some((c) => c.kind === 'removed') && changes.some((c) => c.kind === 'added');

function choicesFor({ table, changes }: TableChanges): ColumnChoice[] {
  const offered = new Set(changes.flatMap(columnsOf));
  return [...new Set(changes.flatMap(allColumns))].filter((c) => offered.has(c)).map((column) => ({ table, column }));
}

/**
 * Readers return rows in key order, and may read small tables first. Rows are therefore shuffled
 * and tables sorted by name. A fixed shuffle could be undone, so this one is random.
 */
function labelRows(changed: readonly TableChanges[], shortName: (t: TableRef) => string): { change: Change; label: string }[] {
  const kinds = ['removed', 'changed', 'added'];
  return changed.flatMap(({ table, changes }) => shuffled(changes)
    .sort((a, b) => kinds.indexOf(a.kind) - kinds.indexOf(b.kind))
    .map((change, i) => ({ change, label: `${shortName(table)} row ${i + 1}` })));
}

/** Leaves the schema out unless two changed tables share a name. */
function shortNamer(tables: readonly SavedTable[]): (table: SavedTable) => string {
  const names = tables.map((t) => t.name);
  return (t) => (names.indexOf(t.name) === names.lastIndexOf(t.name) ? t.name : tableName(t));
}

/** Stand-ins are numbered in random order, or the numbers would give away the sort order of the hidden names. */
function tableNamer(result: Result): (table: TableRef) => SavedTable {
  const nameSchema = standIns('schema');
  const nameOnly = standIns('table');
  const name = (t: TableRef): SavedTable => ({ schema: t.schema === null ? null : nameSchema(t.schema), name: nameOnly(t.name) });
  shuffled([...result.checked.map((c) => c.table), ...result.notChecked.map((n) => n.table), ...result.views]).forEach(name);
  return name;
}

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function shuffled<T>(items: readonly T[]): T[] {
  return items.map((item) => ({ item, at: crypto.randomUUID() })).sort((a, b) => compareText(a.at, b.at)).map(({ item }) => item);
}
