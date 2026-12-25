import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compare } from './compare.ts';
import { problems, tableName, type NotChecked, type Reading, type TableRef, type TableRows, type Value } from './result.ts';

const t = (name: string, schema: string | null = 'public'): TableRef => ({ schema, name });
const table = (name: string, columns: string, key: string, rows: Value[][]): TableRows =>
  ({ table: t(name), columns: columns.split(' '), key: key === '' ? [] : key.split(' '), rows });
const reading = (tables: TableRows[], more: Partial<Reading> = {}): Reading =>
  ({ database: 'postgres', at: 1, tables, notChecked: [], links: [], views: [], notes: [], ...more });

/** Every comparison in this file must also keep the promise that no table is lost. */
function diff(before: Reading, after: Reading) {
  const result = compare(before, after);
  assert.deepEqual(problems(result, [before, after].flatMap((r) => [...r.tables, ...r.notChecked]).map((x) => x.table)), []);
  return result;
}
const brief = (r: ReturnType<typeof diff>) => r.changes.map((c) => [tableName(c.table), c.kind, c.key, c.kind === 'changed' ? c.changedColumns : (c.after ?? c.before)]);

test('removed, then changed, then added, with full rows', () => {
  const r = diff(reading([table('o', 'id v', 'id', [['1', 'a'], ['2', ''], ['3', null], ['4', 'same']])], { at: 5 }),
    reading([table('o', 'id v', 'id', [['9', 'new'], ['4', 'same'], ['3', ''], ['2', null]])], { at: 8 }));
  assert.deepEqual(r.changes, [
    { table: t('o'), kind: 'removed', key: { id: '1' }, before: { id: '1', v: 'a' }, after: null },
    { table: t('o'), kind: 'changed', key: { id: '2' }, before: { id: '2', v: '' }, after: { id: '2', v: null }, changedColumns: ['v'] },
    { table: t('o'), kind: 'changed', key: { id: '3' }, before: { id: '3', v: null }, after: { id: '3', v: '' }, changedColumns: ['v'] },
    { table: t('o'), kind: 'added', key: { id: '9' }, before: null, after: { id: '9', v: 'new' } },
  ]);
  assert.deepEqual([r.from, r.to, r.checked, r.notes, r.findings], [5, 8, [{ table: t('o'), rowsBefore: 4, rowsAfter: 4 }], [], []]);
});

test('a changed key is one row removed and one added', () => {
  assert.deepEqual(brief(diff(reading([table('o', 'id', 'id', [['1']])]), reading([table('o', 'id', 'id', [['2']])]))),
    [['public.o', 'removed', { id: '1' }, { id: '1' }], ['public.o', 'added', { id: '2' }, { id: '2' }]]);
});

test('a key of several columns keeps its parts apart, in key order', () => {
  const rows = [['c', 'a,b', '1'], ['b,c', 'a', '1']];
  assert.deepEqual(brief(diff(reading([table('o', 'x y v', 'y x', rows)]), reading([table('o', 'x y v', 'y x', [rows[1]!, ['c', 'a,b', '2']])]))),
    [['public.o', 'changed', { y: 'a,b', x: 'c' }, ['v']]]);
});

test('without a key, equal rows cancel out one for one', () => {
  const r = diff(reading([table('l', 'm', '', [['d'], ['d'], ['d'], [null]])]), reading([table('l', 'm', '', [['d'], [null], [null], ['null'], ['null']])]));
  assert.deepEqual(brief(r), [['public.l', 'removed', null, { m: 'd' }], ['public.l', 'removed', null, { m: 'd' }], ['public.l', 'added', null, { m: null }], ['public.l', 'added', null, { m: 'null' }], ['public.l', 'added', null, { m: 'null' }]]);
  assert.match(r.notes.join(), /l has no primary key/);
  assert.deepEqual(diff(reading([table('l', 'm', '', [['a'], ['b']])]), reading([table('l', 'm', '', [['b'], ['a']])])).notes, []);
});

test('a missing key value (SQLite) names no row, but the other rows keep their key', () => {
  const r = diff(reading([table('n', 'k v', 'k', [[null, '1'], [null, '1'], ['a', '1']])]), reading([table('n', 'k v', 'k', [['a', '2'], [null, '1'], [null, '3']])]));
  assert.deepEqual(brief(r), [['public.n', 'removed', { k: null }, { k: null, v: '1' }], ['public.n', 'changed', { k: 'a' }, ['v']], ['public.n', 'added', { k: null }, { k: null, v: '3' }]]);
});

test('a key that is not unique is not trusted', () => {
  const r = diff(reading([table('n', 'k v', 'k', [['a', '1'], ['a', '2']])]), reading([table('n', 'k v', 'k', [['a', '2'], ['a', '1'], ['a', '3']])]));
  assert.deepEqual(brief(r), [['public.n', 'added', { k: 'a' }, { k: 'a', v: '3' }]]);
  assert.match(r.notes.join(), /share a primary key/);
});

test('a key that differs between the readings is not used', () => {
  const r = diff(reading([table('k', 'id v', '', [['1', 'a'], ['2', 'b']])]), reading([table('k', 'id v', 'id', [['1', 'a'], ['2', 'c']])]));
  assert.deepEqual(brief(r), [['public.k', 'removed', null, { id: '2', v: 'b' }], ['public.k', 'added', null, { id: '2', v: 'c' }]]);
  assert.match(r.notes.join(), /primary key of public.k changed/);
  assert.equal(diff(reading([table('k', 'a b v', 'a b', [['1', '2', 'x']])]), reading([table('k', 'a b v', 'b a', [['1', '2', 'y']])])).changes[0]!.kind, 'changed');
});

test('columns are matched by name; those that only one reading has are noted, not compared', () => {
  const before = reading([table('c', 'id old v', 'id', [['1', null, 'a'], ['2', 'x', 'b'], ['3', 'y', 'c']])]);
  const r = diff(before, reading([table('c', 'v id neu', 'id', [['a', '1', 'n'], ['B', '2', 'n']])]));
  assert.deepEqual(r.changes, [
    { table: t('c'), kind: 'removed', key: { id: '3' }, before: { id: '3', old: 'y', v: 'c' }, after: null },
    { table: t('c'), kind: 'changed', key: { id: '2' }, before: { id: '2', old: 'x', v: 'b' }, after: { v: 'B', id: '2', neu: 'n' }, changedColumns: ['v'] },
  ]);
  assert.match(r.notes.join(), /columns of public\.c changed.*added neu; removed old\. Those columns were not compared/);
  assert.deepEqual(diff(reading([table('l', 'a b', '', [['1', '2']])]), reading([table('l', 'b a', '', [['2', '1']])])).changes, []);
});

test('created and dropped tables, in order, also when empty', () => {
  const r = diff(reading([table('gone', 'id', 'id', [['1']]), table('kept', 'id', 'id', [])]), reading([table('empty', 'id', 'id', []), table('fresh', 'm', '', [['x']]), table('kept', 'id', 'id', [['5']])]));
  assert.deepEqual(brief(r).map((c) => c.slice(0, 2)), [['public.gone', 'removed'], ['public.kept', 'added'], ['public.fresh', 'added']]);
  assert.deepEqual(r.checked.map((c) => [c.table.name, c.rowsBefore, c.rowsAfter]), [['gone', 1, 0], ['kept', 0, 1], ['empty', 0, 0], ['fresh', 0, 1]]);
  for (const note of [/gone is no longer listed under this name \(dropped, renamed or made a partition\)/, /fresh was not listed under this name before \(created, renamed or no longer a partition\)/, /empty was not listed/]) assert.match(r.notes.join(), note);
});

test('one failed reading means not checked, and says which', () => {
  const no = (name: string, reason: string, code: NotChecked['code'] = 'locked'): NotChecked => ({ table: t(name), code, reason });
  const r = diff(reading([table('a', 'id', 'id', [['1']]), table('b', 'id', 'id', [['1']]), table('c', 'id', 'id', [])], { notChecked: [no('d', 'early'), no('e', 'locked')] }),
    reading([table('a', 'id', 'id', [['2']]), table('d', 'id', 'id', [['1']])], { notChecked: [no('b', 'busy'), no('c', 'muted by you', 'muted'), no('e', 'locked'), no('new', 'busy')] }));
  assert.deepEqual(r.checked.map((c) => c.table.name), ['a']);
  assert.deepEqual(new Set(r.changes.map((c) => c.table.name)), new Set(['a']));
  assert.deepEqual(r.notChecked.map((n) => [n.table.name, n.reason]), [['d', 'early (first reading only)'], ['e', 'locked'], ['b', 'busy (second reading only)'], ['c', 'muted by you'], ['new', 'busy (second reading only)']]);
});

test('odd names and values survive', () => {
  const odd = { table: { schema: 'a.b', name: 'c' }, columns: ['__proto__', 'constructor'], key: ['__proto__'], rows: [['1', 'x']] };
  const twin = { table: { schema: 'a', name: 'b.c' }, columns: ['id'], key: ['id'], rows: [] };
  const r = diff(reading([{ ...odd, rows: [] }, twin]), reading([odd, twin]));
  assert.equal(JSON.stringify([r.changes[0]!.key, r.changes[0]!.after]), '[{"__proto__":"1"},{"__proto__":"1","constructor":"x"}]');
  assert.equal(r.checked.length, 2);
});

test('views, links and notes are carried over once; a view that is also a table counts as a table', () => {
  const link = { from: t('a'), fromColumns: ['b'], to: t('b'), toColumns: ['id'] };
  const r = diff(reading([], { views: [t('v'), t('w')], notes: ['n'] }), reading([table('w', 'id', '', [])], { views: [t('v')], notes: ['n', 'm'], links: [link] }));
  assert.deepEqual([r.views, r.links, r.notes.slice(0, 2)], [[t('v')], [link], ['n', 'm']]);
  assert.throws(() => compare(reading([]), reading([], { database: 'sqlite' })), /different kinds/);
});

test('a changed column type gets a note, if both readings know the types', () => {
  const typed = (columns: string, types?: string[]) => reading([{ ...table('o', columns, 'id', [['1', '1']]), ...(types && { types }) }]);
  const before = typed('id v', ['uuid', 'integer']);
  // The columns also changed places, which is not a change of type.
  const notes = (after: Reading) => diff(before, after).notes;
  assert.deepEqual(notes(typed('v id', ['text', 'uuid'])), ['The type of v in public.o changed from integer to text between the readings. Its values were compared as text.']);
  assert.deepEqual(notes(typed('id v', ['uuid', 'integer'])), []);
  assert.deepEqual(notes(typed('id v')), []);
});

test('links of both readings are kept, each once, also when a table or link was dropped', () => {
  const link = (from: string, column: string, to: string) => ({ from: t(from), fromColumns: [column], to: t(to), toColumns: ['id'] });
  const [kept, dropped, fresh] = [link('a', 'b_id', 'b'), link('gone', 'b_id', 'b'), link('a', 'c_id', 'c')];
  const r = diff(reading([table('gone', 'b_id', '', [['1']])], { links: [kept, dropped] }), reading([], { links: [link('a', 'b_id', 'b'), fresh] }));
  assert.deepEqual(r.links, [kept, dropped, fresh]);
});

test('random tables: the changes turn the first reading into the second, and no fewer would', () => {
  let seed = 7;
  const random = (n: number): number => { seed = (seed * 48271) % 2147483647; return seed % n; };
  const values: Value[] = [null, '', 'null', 'a', 'A', 'a ', '["a"]', '1'];
  const text = (rows: readonly (readonly Value[])[]): string[] => rows.map((r) => JSON.stringify(r)).sort();
  let seen = 0;
  for (let round = 0; round < 3000; round++) {
    const keyed = round % 2 === 0;
    const make = (): Value[][] => {
      const ids = Array.from({ length: 6 }, (_, i) => String(i)).filter(() => random(3) > 0).sort(() => random(3) - 1);
      return ids.map((id) => (keyed ? [id, values[random(8)]!, values[random(3)]!] : [values[random(3)]!, values[random(2)]!, null]));
    };
    const [b, a] = [make(), make()];
    const r = diff(reading([table('t', 'x y z', keyed ? 'x' : '', b)]), reading([table('t', 'x y z', keyed ? 'x' : '', a)]));
    const now = text(b);
    for (const c of r.changes) if (c.before) { const at = now.indexOf(JSON.stringify(Object.values(c.before))); assert.ok(at >= 0); now.splice(at, 1); }
    for (const c of r.changes) if (c.after) now.push(JSON.stringify(Object.values(c.after)));
    assert.deepEqual(now.sort(), text(a), `round ${round}`);
    // Fewest possible: one change per key that differs, or per row left after cancelling equal ones.
    const left = text(b);
    const surplus = text(a).filter((row) => { const at = left.indexOf(row); if (at >= 0) left.splice(at, 1); return at < 0; });
    assert.equal(r.changes.length, keyed ? new Set([...left, ...surplus].map((row) => JSON.parse(row)[0])).size : left.length + surplus.length, `round ${round}`);
    seen += r.changes.length;
  }
  assert.ok(seen > 5000);
});

test('the result says when the same row was added twice', () => {
  const emails = (rows: (string | null)[][]): Reading => ({ database: 'postgres', at: 1, notChecked: [], links: [], views: [], notes: [], tables: [{ table: { schema: 'public', name: 'emails' }, columns: ['id', 'order_id', 'template'], key: ['id'], rows }] });
  const found = compare(emails([]), emails([['1', '42', 'confirmed'], ['2', '42', 'confirmed']])).findings;
  assert.deepEqual(found.map((f) => [f.rule, f.table.name, f.changes]), [['same-row-added-twice', 'emails', [0, 1]]]);
  assert.deepEqual(compare(emails([]), emails([['1', '42', 'confirmed'], ['2', '43', 'confirmed']])).findings, []);
});

test('a table replaced by one with other columns never looks unchanged', () => {
  const old = table('emails', 'id body', 'id', [['1', 'x'], ['2', 'y']]);
  const now = table('emails', 'order_id template', '', [['42', 'confirmed'], ['42', 'confirmed']]);
  const r = compare(reading([old]), reading([now]));
  assert.deepEqual(r.changes.map((c) => [c.kind, c.key, c.after ?? c.before]), [
    ['removed', { id: '1' }, { id: '1', body: 'x' }], ['removed', { id: '2' }, { id: '2', body: 'y' }],
    ['added', null, { order_id: '42', template: 'confirmed' }], ['added', null, { order_id: '42', template: 'confirmed' }],
  ]);
  assert.match(r.notes.join(), /no column in common/);
  assert.deepEqual(r.findings, [], 'old rows of the new table may have existed before');
  assert.deepEqual(problems(r, [t('emails')]), []);
});
