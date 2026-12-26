/**
 * Readers that are wrong on purpose. Each names the cases that must catch it, and what the case must
 * say, so that a crash or an unrelated failure doesn't count as catching it.
 */
import { tableId, tableName, type Reader, type Reading, type ReadOptions, type TableRef, type TableRows, type Value } from '../../src/core/result.ts';
import { PASSWORD, type Comparer, type Open } from './harness.ts';
import { plainCompare } from './plain-compare.ts';
import type { PostgresFaults } from './simple-postgres.ts';
import type { SqliteFaults } from './simple-sqlite.ts';

/** Wrong in how it reads (`wrap`) or in how it compares (`compare`). */
export interface Wrong { readonly does: string; readonly wrap?: (open: Open) => Open; readonly compare?: Comparer; readonly caughtBy: Readonly<Record<string, RegExp>> }

/** A reader that behaves well, except that its answer goes through `spoil`. */
const spoiled = (spoil: (reading: Reading, past: Reading[], options: ReadOptions) => Reading, options: (o: ReadOptions) => ReadOptions = (o) => o) => (open: Open): Open => async (database) => {
  const reader = await open(database);
  const past: Reading[] = [];
  return {
    async read(o = {}) { const r = spoil(await reader.read(options(o)), past, o); past.push(r); return r; },
    close: () => reader.close(),
    ...(reader.openSignal && { openSignal: () => reader.openSignal!() }),
  } satisfies Reader & { openSignal?: unknown };
};
const tables = (change: (t: TableRows) => TableRows) => spoiled((r) => ({ ...r, tables: r.tables.map(change) }));
const values = (change: (v: string) => Value) => tables((t) => ({ ...t, rows: t.rows.map((row) => row.map((v) => (v === null ? null : change(v)))) }));
const only = (keep: (t: TableRef) => boolean) => spoiled((r) => ({ ...r, tables: r.tables.filter((t) => keep(t.table)), notChecked: r.notChecked.filter((t) => keep(t.table)) }));

/** Compares after `prepare` changed the readings. */
const comparing = (prepare: (r: Reading, other: Reading) => Reading): Comparer => (before, after) => plainCompare(prepare(before, after), prepare(after, before));
const twin = (t: TableRows, other: Reading): TableRows | undefined => other.tables.find((x) => tableId(x.table) === tableId(t.table));

const CHANGES = /wrong changes/;
const NAMED = /exactly once/;

export const wrongReaders: Wrong[] = [
  { does: 'returns its first reading forever', wrap: spoiled((r, past) => past[0] ?? r), caughtBy: {
    'rows added, changed and removed in one action': CHANGES, 'many rows changed by one action': CHANGES, 'linked rows removed or emptied by the database itself': CHANGES,
    'rows written by a trigger': CHANGES, 'a changed primary key is one row removed and one added': CHANGES } },
  { does: 'stops after 1,000 rows', wrap: tables((t) => ({ ...t, rows: t.rows.slice(0, 1000) })), caughtBy: { 'many rows changed by one action': CHANGES } },
  { does: 'invents a row at each reading', wrap: spoiled((r, past) => ({ ...r, tables: r.tables.map((t) => ({ ...t, rows: [...t.rows, t.columns.map(() => `${90 + past.length}`)] })) })), caughtBy: {
    'nothing happened, or rows were rewritten with the same values': CHANGES, 'work that was rolled back is not a change': CHANGES, 'two programs writing: committed work is shown, unfinished work is not': CHANGES } },
  { does: 'rounds numbers', wrap: values((v) => (/^-?\d+(\.\d+)?$/.test(v) ? String(Number(v)) : v)), caughtBy: { 'whole numbers too large for JavaScript stay exact, as values and as keys': CHANGES } },
  { does: 'shows empty text as missing', wrap: values((v) => (v === '' ? null : v)), caughtBy: { 'missing, empty, blank and the word NULL are four different values': CHANGES } },
  { does: 'shows missing as the word NULL', wrap: tables((t) => ({ ...t, rows: t.rows.map((r) => r.map((v) => v ?? 'NULL')) })), caughtBy: { 'missing, empty, blank and the word NULL are four different values': CHANGES } },
  { does: 'trims text', wrap: values((v) => v.trim()), caughtBy: { 'text keeps its spaces, capitals, line ends, emoji, accents and right-to-left letters': CHANGES } },
  { does: 'tidies accents', wrap: values((v) => v.normalize('NFC')), caughtBy: { 'text keeps its spaces, capitals, line ends, emoji, accents and right-to-left letters': CHANGES } },
  { does: 'drops duplicate rows', wrap: tables((t) => ({ ...t, rows: [...new Map(t.rows.map((r) => [JSON.stringify(r), r])).values()] })), caughtBy: { 'no primary key: whole rows, and duplicates are counted': CHANGES } },
  { does: 'takes the first column for a key', wrap: tables((t) => ({ ...t, key: t.key.length ? t.key : t.columns.slice(0, 1) })), caughtBy: { 'no primary key: whole rows, and duplicates are counted': /is not a primary key/ } },
  { does: 'gives key columns in table order', wrap: tables((t) => ({ ...t, key: t.columns.filter((c) => t.key.includes(c)) })), caughtBy: { 'a composite key, in key order': /deep/ } },
  { does: 'leaves out tables with odd names', wrap: only((t) => /^\w+$/.test(t.name)), caughtBy: { 'odd table and column names': NAMED, 'a muted table is named as muted, and only that table': NAMED } },
  { does: 'writes names in small letters', wrap: tables((t) => ({ ...t, table: { ...t.table, name: t.table.name.toLowerCase() } })), caughtBy: { 'odd table and column names': NAMED } },
  { does: 'only knows the tables of its first reading', wrap: spoiled((r, past) => {
    const first = new Set(past[0]?.tables.map((t) => tableId(t.table)));
    return { ...r, tables: r.tables.filter((t) => past.length === 0 || first.has(tableId(t.table))) };
  }), caughtBy: { 'tables created, dropped and recreated between two readings': NAMED } },
  { does: 'keeps the columns of its first reading', wrap: spoiled((r, past) => ({ ...r, tables: r.tables.map((t) => ({ ...t, columns: past[0]?.tables.find((p) => tableId(p.table) === tableId(t.table))?.columns ?? t.columns })) })),
    caughtBy: { 'columns added, dropped and renamed between two readings': /does not fit its columns/ } },
  { does: 'counts a new or dropped column as a change of every row', compare: comparing((r, other) => ({ ...r, tables: r.tables.map((t) => {
    const missing = (twin(t, other)?.columns ?? []).filter((c) => !t.columns.includes(c));
    return { ...t, columns: [...t.columns, ...missing], rows: t.rows.map((row) => [...row, ...missing.map(() => null)]) };
  }) })), caughtBy: { 'columns added, dropped and renamed between two readings': /wrong changes after a migration/ } },
  { does: 'compares nothing in a table whose columns changed', compare: comparing((r, other) => ({ ...r, tables: r.tables.filter((t) => `${twin(t, other)?.columns}` === `${t.columns}`) })),
    caughtBy: { 'columns added, dropped and renamed between two readings': /wrong changes after a migration/ } },
  { does: 'does not say that a column was not compared', compare: (before, after) => ({ ...plainCompare(before, after), notes: [] }), caughtBy: { 'columns added, dropped and renamed between two readings': /no note says/ } },
  { does: 'runs the parts of a key together', wrap: spoiled((r) => ({ ...r, tables: r.tables.map((t) => {
    const seen = new Set(t.rows.map((row) => t.key.map((k) => row[t.columns.indexOf(k)]).join('')));
    return seen.size === t.rows.length ? t : { ...t, key: [] };
  }) })), caughtBy: { 'parts of a composite key are not run together': CHANGES } },
  { does: 'lets the rows of two unlike tables cancel out by number', compare: (before, after) => {
    const { changes, notes } = plainCompare(before, after);
    return { notes, changes: changes.filter((c) => c.table.name !== 'goods') };
  }, caughtBy: { 'a table replaced by one without a common column: all old rows removed, all new ones added': CHANGES } },
  { does: 'gives no column types', wrap: tables(({ types: _, ...t }) => t), caughtBy: { 'a changed column type is noted, even when every value reads the same': /no note says/ } },
  { does: 'notes the type of every column', compare: (before, after) => { const r = plainCompare(before, after); return { ...r, notes: [...r.notes, 'goods: the type of label changed.'] }; }, caughtBy: { 'a changed column type is noted, even when every value reads the same': /did not change/ } },
  { does: 'calls a table that is gone dropped', compare: (before, after) => { const r = plainCompare(before, after); return { ...r, notes: r.notes.map((n) => n.replace(/is no longer listed.*/, 'was dropped.')) }; },
    caughtBy: { 'the note for a table that is gone does not claim that it was dropped': /may have been renamed/ } },
  { does: 'forgets the views', wrap: spoiled((r) => ({ ...r, views: [] })), caughtBy: { 'views are listed as views, never read as tables': /list of views/ } },
  { does: 'shows views as tables', wrap: spoiled((r) => ({ ...r, tables: [...r.tables, ...r.views.map((table) => ({ table, columns: [], key: [], rows: [] }))] })), caughtBy: { 'views are listed as views, never read as tables': NAMED } },
  { does: 'pairs the columns of a link in table order', wrap: spoiled((r) => ({ ...r, links: r.links.map((l) => ({ ...l, toColumns: [...l.toColumns].sort() })) })), caughtBy: { 'declared links, with composite, self and odd-named ones': /links are wrong/ } },
  { does: 'ignores muted tables', wrap: spoiled((r) => r, () => ({})), caughtBy: { 'a muted table is named as muted, and only that table': /must be named/ } },
  { does: 'says nothing about what it did not check', wrap: spoiled((r) => ({ ...r, notChecked: [] })), caughtBy: { 'a muted table is named as muted, and only that table': NAMED } },
  { does: 'gives no reason', wrap: spoiled((r) => ({ ...r, notChecked: r.notChecked.map((n) => ({ ...n, reason: ' ' })) })), caughtBy: { 'a muted table is named as muted, and only that table': /no reason/ } },
  { does: 'gives no time', wrap: spoiled((r) => ({ ...r, at: 0 })), caughtBy: { 'nothing happened, or rows were rewritten with the same values': /not the time/ } },
  { does: 'puts the password in a note', wrap: spoiled((r) => ({ ...r, notes: [`connected with ${PASSWORD}`] })), caughtBy: { 'nothing is written': /password/ } },
];

const MOMENTS = /never held at any moment|mixes two moments/;
/** Wrong inside, where only a real database shows it. */
export const wrongPostgres: { does: string; faults: PostgresFaults; caughtBy: Record<string, RegExp> }[] = [
  { does: 'reads each table at a different moment', faults: { separateMoments: true, trustsEmptied: true }, caughtBy: { 'a reading shows one moment, also when the app writes during it': MOMENTS } },
  { does: 'believes a table that only looks empty', faults: { trustsEmptied: true }, caughtBy: { 'TRUNCATE during a reading never makes a table look empty': MOMENTS, 'a table rewritten during a reading never looks empty': MOMENTS } },
  { does: 'holds a transaction open', faults: { staysOpen: true }, caughtBy: { 'no transaction or lock is left open between readings': /left a transaction/ } },
  { does: 'waits for a lock forever', faults: { waitsForever: true }, caughtBy: { 'a locked table is named, the others are read, and it is read again once free': /longer than/ } },
  { does: 'keeps tables locked until the end', faults: { keepsLocks: true }, caughtBy: { 'a table is held only while it is read, so a migration can go ahead': /keeps .* locked/ } },
  { does: 'is silent when rows are hidden', faults: { acceptsHiddenRows: true }, caughtBy: Object.fromEntries(['the owner under FORCE', 'an ordinary user', 'an ordinary user, with no policy written,'].map((who) => [`row-level security: ${who} sees maybe not all rows`, /must be named/])) },
  { does: 'distrusts every table with a policy', faults: { distrustsAllPolicies: true }, caughtBy: Object.fromEntries(['a superuser', 'a user with BYPASSRLS', 'the owner', "a member of the owner's role"].map((who) => [`row-level security: ${who} sees all rows`, CHANGES])) },
  { does: 'uses whatever display settings it finds', faults: { borrowsSettings: true }, caughtBy: { 'display settings of the database neither invent nor hide a change': CHANGES } },
  { does: 'runs casts of the app on a connection that may write', faults: { runsAppCasts: true }, caughtBy: { "code stored in the app's database can't write or leak rows through the reader": /let the database write/ } },
  { does: "repeats the database's error text", faults: { repeatsErrors: true }, caughtBy: { "code stored in the app's database can't write or leak rows through the reader": /contents are in a reason/ } },
  { does: 'shows partitions twice', faults: { readsPartitionsTwice: true }, caughtBy: { 'partitions are shown once, under their parent, even when a row moves': NAMED, 'row-level security on a partition does not matter when reading through the parent': NAMED } },
  { does: 'shows inherited rows twice', faults: { readsHeirsTwice: true }, caughtBy: { 'rows of an inheriting table are shown once, where they are stored': CHANGES } },
  { does: 'finds tables through names the app can take over', faults: { trustsSearchPath: true }, caughtBy: { 'app tables named like system tables fool nobody': NAMED } },
  { does: 'counts up a sequence of the app', faults: { usesSequence: true, runsAppCasts: true }, caughtBy: { 'nothing is written: sequences, other schemas, partitions and settings': /wrote to/ } },
  { does: 'dies with its connection', faults: { ignoresLostConnection: true }, caughtBy: { 'a lost connection fails with an error, or is replaced, but gives no wrong reading': /stopped the whole program/ } },
  { does: 'gives up when one table fails', faults: { failsAltogether: true }, caughtBy: { 'missing permission on a table, a schema or one column is named': /permission denied/, 'a materialized view stores rows, so it is read like a table': /not been populated/, 'a partition in another database makes its parent not checked': /handler/ } },
  { does: 'repeats links for partitions', faults: { repeatsLinks: true }, caughtBy: { 'links across schemas and from partitioned tables, each once': /links are wrong/ } },
  { does: 'leaves out forbidden columns', faults: { skipsForbiddenColumns: true }, caughtBy: { 'missing permission on a table, a schema or one column is named': /partly must be named/ } },
  { does: 'shows booleans as t and f', faults: { shortBooleans: true }, caughtBy: { 'booleans are written as true and false, and missing stays missing': /wrong text/ } },
  { does: 'waits forever for a table asked for by name', faults: { waitsWhenAsked: true }, caughtBy: { 'asking for a table by name does not lift the limit on waiting for its lock': /longer than/ } },
  { does: 'is silent about large objects', faults: { forgetsLargeObjects: true }, caughtBy: { 'large objects are named as not checked, only when there are any': /must be named/ } },
  { does: 'makes its settings for the whole connection', faults: { setsForSession: true }, caughtBy: {
    "through a pooler, the app's connection works and is unchanged after a reading": /can't write|was changed/, 'through a pooler, a reading that met a locked and a broken table leaves nothing behind': /can't write|was changed/ } },
  { does: 'changes settings on the connection of its live signal', faults: { signalSets: true }, caughtBy: { "through a pooler, the live signal leaves the app's connection unchanged": /can't write|was changed/ } },
  { does: 'believes that names stay the same', faults: { trustsNames: true }, caughtBy: {
    'a table swapped by renaming during a reading never looks emptied': MOMENTS, 'a partitioned table swapped by renaming during a reading never looks emptied': MOMENTS,
    'two columns swapped by renaming during a reading are not mixed with the old moment': MOMENTS, 'a column dropped and made again during a reading is not mixed with the old moment': MOMENTS } },
  { does: 'does arithmetic with whatever operators the app has', faults: { dividesFirst: true }, caughtBy: { "the app's own operators and functions are never run": /opening the reader ran code/ } },
  { does: 'is silent about a trigger that runs at each login', faults: { forgetsLoginTrigger: true }, caughtBy: { 'a trigger that runs at each login is mentioned in a note, only while it is on': /no note says/ } },
  { does: 'skips whole schemas of Postgres', faults: { skipsSystemSchemas: true }, caughtBy: { 'a table of the app inside information_schema is read or named': NAMED } },
  { does: "keeps the app's time limits", faults: { keepsTimeLimits: true }, caughtBy: { "time limits the app set for its own queries don't stop a reading": /./ } },
  { does: 'fixes only the best-known settings', faults: { fixesFewSettings: true }, caughtBy: { 'no setting of the database invents a change': CHANGES } },
  { does: 'shows a lost connection as an empty database', faults: { hidesLoss: true }, caughtBy: { 'a connection cut in the middle of a reading fails with one plain sentence': /was not read/ } },
  { does: 'takes a column stored beside the key for a part of it', faults: { widensKeys: true }, caughtBy: { 'a column that is only stored beside the key is not part of the key': CHANGES } },
  { does: 'fills gaps in from the environment', faults: { usesEnvironment: true }, caughtBy: { 'nothing is taken from the environment': /environment/ } },
];
export const wrongPostgresAnswers: Wrong[] = [
  { does: 'reads only the public schema', wrap: only((t) => t.schema === 'public'), caughtBy: { 'every schema is read, and names never mix': NAMED } },
  { does: 'mutes by joined-up names', wrap: spoiled((r, _, o) => {
    const names = new Set(o.muted?.map(tableName));
    const hit = r.tables.filter((t) => names.has(tableName(t.table)));
    return { ...r, tables: r.tables.filter((t) => !hit.includes(t)), notChecked: [...r.notChecked, ...hit.map(({ table }) => ({ table, code: 'muted' as const, reason: 'muted by you' }))] };
  }), caughtBy: { 'every schema is read, and names never mix': /deep/ } },
  { does: 'is silent about a hidden table', wrap: spoiled((r) => ({ ...r, notChecked: r.notChecked.filter((n) => n.code !== 'hidden-rows') })), caughtBy: { 'row-level security: an ordinary user sees maybe not all rows': NAMED } },
  { does: 'is silent about foreign and temporary tables', wrap: spoiled((r) => ({ ...r, notChecked: r.notChecked.filter((n) => n.code !== 'other-database' && n.code !== 'unsupported') })), caughtBy: { 'a foreign table is named as being in another database': NAMED, "another program's temporary table is named, unlogged tables are read": NAMED } },
  { does: 'is silent about tables that come and go while it reads', wrap: spoiled((r) => ({ ...r, tables: r.tables.filter((t) => !['z_last', 'n_new'].includes(t.table.name)), notChecked: r.notChecked.filter((t) => t.table.name !== 'z_last') })), caughtBy: { 'tables created and dropped during a reading are neither lost nor fatal': /missing without a word/ } },
  { does: 'takes a materialized view for a view', wrap: spoiled((r) => ({ ...r, tables: r.tables.filter((t) => t.table.name !== 'copy'), views: [...r.views, ...r.tables.filter((t) => t.table.name === 'copy').map((t) => t.table)] })), caughtBy: { 'a materialized view stores rows, so it is read like a table': NAMED } },
  { does: 'runs a view to look at it', wrap: spoiled((r) => { if (r.views.length) throw new Error('the view was run'); return r; }), caughtBy: { 'a view is never run': /the view was run/ } },
  { does: 'leaves out generated columns', wrap: tables((t) => { const i = t.columns.indexOf('twice'); return i < 0 ? t : { ...t, columns: t.columns.toSpliced(i, 1), rows: t.rows.map((r) => r.toSpliced(i, 1)) }; }), caughtBy: { 'generated columns are read': CHANGES } },
  { does: 'leaves out tables without columns', wrap: spoiled((r) => ({ ...r, tables: r.tables.map((t) => (t.columns.length ? t : { ...t, rows: [] })) })), caughtBy: { 'a table without columns still has rows': /deep/ } },
  { does: 'tidies JSON', wrap: values((v) => { try { return /^[[{]/.test(v) ? JSON.stringify(JSON.parse(v)) : v; } catch { return v; } }), caughtBy: { 'every kind of value keeps its exact text, and its smallest change is seen': /can't be seen/ } },
  { does: 'cuts times to milliseconds', wrap: values((v) => v.replace(/(:\d\d\.\d{3})\d+/, '$1')), caughtBy: { 'every kind of value keeps its exact text, and its smallest change is seen': /can't be seen/ } },
  { does: 'shows false as missing', wrap: values((v) => (v === 'false' ? null : v)), caughtBy: { 'booleans are written as true and false, and missing stays missing': /wrong text/ } },
  { does: 'always mentions large objects', wrap: spoiled((r) => ({ ...r, notChecked: [...r.notChecked.filter((n) => n.table.name !== 'pg_largeobject'), { table: { schema: 'pg_catalog', name: 'pg_largeobject' }, code: 'unsupported', reason: 'large objects are not compared' }] })), caughtBy: { 'large objects are named as not checked, only when there are any': NAMED } },
  { does: 'tries only the first host', wrap: (open) => (database) => open(database.kind === 'postgres' ? { ...database, hosts: database.hosts.slice(0, 1) } : database), caughtBy: { 'the next host is tried when one does not answer': /ECONNREFUSED|EADDRNOTAVAIL|ENETUNREACH/ } },
  { does: 'puts the password in its error', wrap: (open) => (database) => open(database).catch(() => { throw new Error(`can't open it with ${PASSWORD}`); }), caughtBy: { 'a database that does not open gives an error without the password': /validation function/ } },
];

export const wrongSqlite: { does: string; faults: SqliteFaults; caughtBy: Record<string, RegExp> }[] = [
  { does: 'reads each table at a different moment', faults: { separateMoments: true }, caughtBy: { 'a reading shows one moment, while another program keeps writing': MOMENTS } },
  { does: 'holds a transaction open', faults: { staysOpen: true }, caughtBy: { 'no transaction or lock is left open between readings': /left/, 'the file is let go after every reading, so the app can replace it': /still has the file open/ } },
  { does: 'shortens numbers to 15 digits', faults: { shortensNumbers: true }, caughtBy: { 'every kind of value: its smallest change is seen': /from 0\.3 to .*can't be seen/ } },
  { does: 'cuts text at a zero character', faults: { cutsText: true }, caughtBy: { 'every kind of value: its smallest change is seen': /char\(0\).*can't be seen/ } },
  { does: 'replaces bytes that are not text', faults: { trustsText: true }, caughtBy: { 'text that is not valid text: its smallest change is seen': /can't be seen/ } },
  { does: 'turns binary data into text', faults: { decodesBinary: true }, caughtBy: { 'every kind of value: its smallest change is seen': /can't be seen/ } },
  { does: 'leaves files beside the database', faults: { leavesFiles: true }, caughtBy: { 'nothing is written, and no file is left behind, while the app is stopped': /changed the files/ } },
  { does: 'leaves a mark in the database', faults: { leavesMark: true }, caughtBy: { 'nothing is written': /wrote to/ } },
  { does: 'is silent about search tables', faults: { skipsVirtual: true }, caughtBy: { 'a search table is read, and a note explains its storage tables': NAMED } },
  { does: 'shows a number and the same digits as text alike', faults: { mixesTypes: true }, caughtBy: {
    'every kind of value: its smallest change is seen': /the change from 42 to '42' .*can't be seen/, 'a number and the same digits as text differ, also as keys and in a strict table': CHANGES } },
  { does: 'does not explain storage tables', faults: { forgetsStorage: true }, caughtBy: { 'a search table is read, and a note explains its storage tables': /no note says/, 'a search table that can not be read is named, and so are its storage tables': /must be named/ } },
  { does: 'believes a search table without text', faults: { trustsTextless: true }, caughtBy: { 'a search table that can not be read is named, and so are its storage tables': /textless must be named/ } },
  { does: 'fails on a busy file although it knows the tables', faults: { forgetsKnown: true }, caughtBy: { 'a file held by another program: the tables known from before are named as not checked': /Another program/ } },
  { does: "repeats SQLite's error text", faults: { repeatsErrors: true }, caughtBy: { 'a file held by another program from the start fails with one plain sentence': /one plain sentence|own words/ } },
  { does: 'forgets generated columns', faults: { forgetsGenerated: true }, caughtBy: { 'generated columns are read': CHANGES } },
  { does: 'copies links as they were typed', faults: { copiesLinksRaw: true }, caughtBy: { 'a link that names no column points at the primary key, and names ignore capitals': /links are wrong/ } },
  { does: 'shows a busy file as empty', faults: { hidesBusy: true }, caughtBy: { 'a file held by another program: the tables known from before are named as not checked': /must be named/, 'a file held by another program from the start fails with one plain sentence': /must fail/ } },
];
export const wrongSqliteAnswers: Wrong[] = [
  { does: 'lists storage tables as tables of their own', wrap: spoiled((r) => ({ ...r, tables: [...r.tables, { table: { schema: null, name: 'pages_data' }, columns: [], key: [], rows: [] }] })), caughtBy: { 'a search table is read, and a note explains its storage tables': /listed next to|exactly once/ } },
  { does: 'keeps one row for each key', wrap: tables((t) => (t.key.length ? { ...t, rows: [...new Map(t.rows.map((r) => [JSON.stringify(t.key.map((k) => r[t.columns.indexOf(k)])), r])).values()] } : t)), caughtBy: { 'a table without row numbers, and a key that may be missing': CHANGES } },
];
