import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shopResult, t } from '../../test/fixtures/shop.ts';
import { compare } from './compare.ts';
import { findSameRowAddedTwice } from './findings.ts';
import { problems, type Change, type Link, type Reading, type Result, type Row, type Value } from './result.ts';

const UUID = ['3f2504e0-4f89-41d3-9a0c-0305e82c3301', '7c9e6679-7425-40de-944b-e07fc1f90ae7'] as const;
const NOW = '2026-12-25 10:00:00.000001+00';
const SOON = '2026-12-25 10:00:00.250000+00';

const findIn = (result: Result) => findSameRowAddedTwice(result, new Set());

/** `key` holds the names of the primary key columns. */
const added = (table: string, key: readonly string[], rows: readonly Row[]): Change[] => rows.map((after) => ({
  table: t(table), kind: 'added', key: key.length === 0 ? null : Object.fromEntries(key.map((k) => [k, after[k]!])), before: null, after,
}));
const find = (changes: readonly Change[], links: readonly Link[] = []) => {
  const result: Result = { ...shopResult, checked: [...new Set(changes.map((c) => c.table.name))].map((n) => ({ table: t(n), rowsBefore: 0, rowsAfter: 0 })), notChecked: [], changes, links, findings: [] };
  const findings = findIn(result);
  assert.deepEqual(problems({ ...result, findings }, []).filter((p) => p.includes('finding')), []);
  return findings;
};
const messages = (table: string, key: readonly string[], rows: readonly Row[], links: readonly Link[] = []): string[] => find(added(table, key, rows), links).map((f) => f.message);
const link = (from: string, column: string, to: string): Link => ({ from: t(from), fromColumns: [column], to: t(to), toColumns: ['id'] });

test('the double email of the shop is found, in the agreed words', () => {
  assert.deepEqual(findIn(shopResult), [
    { rule: 'same-row-added-twice', table: t('emails'), changes: [2, 3], message: 'Look here: emails got 2 rows that differ only in id. This may be intended.' }]);
  const email = { order_id: '42', template: 'confirmed' };
  assert.deepEqual(messages('emails', ['id'], [{ id: '1', ...email, created_at: NOW }, { id: '2', ...email, created_at: SOON }]),
    ['Look here: emails got 2 rows that differ only in id and created_at. This may be intended.']);
});

const doubles: [string, string, string[], Row[], string][] = [
  ['order lines', 'order_items', ['id'], [{ id: '7', order_id: '42', product_id: '8', quantity: '1' }, { id: '8', order_id: '42', product_id: '8', quantity: '1' }], 'id'],
  ['a like', 'likes', ['id'], [{ id: UUID[0], user_id: '5', post_id: '9', created_at: NOW }, { id: UUID[1], user_id: '5', post_id: '9', created_at: SOON }], 'id and created_at'],
  ['a key named after its table', 'shop_deliveries', ['delivery_id'], [{ delivery_id: '7', order_id: '42' }, { delivery_id: '8', order_id: '42' }], 'delivery_id'],
  ['camel case names', 'OrderLine', ['orderLineId'], [{ orderLineId: '7', orderId: '42', createdAt: '1766640000100' }, { orderLineId: '8', orderId: '42', createdAt: '1766640000300' }], 'orderLineId and createdAt'],
  ['tenant and id as the key', 'emails', ['tenant', 'id'], [{ tenant: 'a', id: '1', to: 'x' }, { tenant: 'a', id: '2', to: 'x' }], 'id'],
  ['id and time as the key', 'emails', ['id', 'made_at'], [{ id: '1', made_at: NOW, to: 'x' }, { id: '2', made_at: SOON, to: 'x' }], 'id and made_at'],
  ['a second generated id', 'emails', ['id'], [{ id: '1', uuid: UUID[0], to: 'x' }, { id: '2', uuid: UUID[1], to: 'x' }], 'id and uuid'],
  ['ULIDs', 'emails', ['id'], [{ id: '01JFYX3V9T8Q2W5E7R4T6Y8U1A', to: 'x' }, { id: '01JFYX3V9T8Q2W5E7R4T6Y8U1B', to: 'x' }], 'id'],
  ['no key, two times', 'signups', [], [{ email: 'x', at: NOW }, { email: 'x', at: SOON }], 'at'],
];
for (const [name, table, key, rows, differs] of doubles) {
  test(`found: ${name}`, () => assert.deepEqual(messages(table, key, rows), [`Look here: ${table} got 2 rows that differ only in ${differs}. This may be intended.`]));
}

const lookalikes: [string, string, string[], Row[], Link[]?][] = [
  ['order lines for two products', 'order_items', ['id'], [{ id: '7', order_id: '42', product_id: '8' }, { id: '8', order_id: '42', product_id: '9' }]],
  ['order lines told apart by a line number', 'order_items', ['order_id', 'line_no'], [{ order_id: '42', line_no: '1', product_id: '8' }, { order_id: '42', line_no: '2', product_id: '8' }]],
  ['answers told apart by a question number', 'answers', ['survey_id', 'question'], [{ survey_id: '4', question: '1', answer: 'yes' }, { survey_id: '4', question: '2', answer: 'yes' }]],
  ['log entries', 'audit_log', ['id'], [{ id: '1', message: 'cache miss', at: NOW }, { id: '2', message: 'cache miss', at: SOON }]],
  ['page views', 'PageViews', ['id'], [{ id: '1', path: '/' }, { id: '2', path: '/' }]],
  ['sessions with their own token', 'sessions', ['id'], [{ id: '1', user_id: '5', token: UUID[0] }, { id: '2', user_id: '5', token: UUID[1] }]],
  ['sessions keyed by their token', 'django_session', ['session_key'], [{ session_key: 'abcd1234abcd1234', data: 'x' }, { session_key: 'abcd1234abcd1235', data: 'x' }]],
  ['likes for two posts', 'likes', ['id'], [{ id: '1', user_id: '5', post_id: '9' }, { id: '2', user_id: '5', post_id: '10' }]],
  ['two tags', 'tags', ['id'], [{ id: '1', name: 'red', uses: '0' }, { id: '2', name: 'blue', uses: '0' }]],
  ['tags keyed by name', 'tags', ['name'], [{ name: 'red', kind: 'colour' }, { name: 'blue', kind: 'colour' }]],
  ['a join table', 'post_tags', ['post_id', 'tag_id'], [{ post_id: '1', tag_id: '2' }, { post_id: '1', tag_id: '3' }]],
  ['a join table with a role', 'team_users', ['team_id', 'user_id'], [{ team_id: '1', user_id: '2', role: 'member' }, { team_id: '1', user_id: '3', role: 'member' }]],
  ['settings of two users', 'user_settings', ['user_id'], [{ user_id: '1', theme: 'dark' }, { user_id: '2', theme: 'dark' }]],
  ['stock of two products', 'stock', ['product_id'], [{ product_id: '1', place: 'A' }, { product_id: '2', place: 'A' }]],
  ['a key that points at another table', 'profiles', ['id'], [{ id: UUID[0], role: 'member' }, { id: UUID[1], role: 'member' }], [link('profiles', 'id', 'users')]],
  ['words as ids', 'roles', ['id'], [{ id: 'admin', active: 't' }, { id: 'editor', active: 't' }]],
  ['another UUID that may mean something', 'invites', ['id'], [{ id: '1', kind: 'x', customer: UUID[0] }, { id: '2', kind: 'x', customer: UUID[1] }]],
  ['an id that is not a key', 'stock_in', [], [{ id: '501', kind: 'book' }, { id: '777', kind: 'book' }]],
  ['an id next to the key', 'stock_in', ['row_no'], [{ row_no: '1', id: '501', kind: 'book' }, { row_no: '1', id: '777', kind: 'book' }]],
  ['a uuid in a table without a key', 'stock_in', [], [{ uuid: UUID[0], kind: 'book' }, { uuid: UUID[1], kind: 'book' }]],
  ['rows with only empty columns', 'carts', ['id'], [{ id: '1', note: null, text: '', total: '0.00', paid: 'f', extra: '{}' }, { id: '2', note: null, text: '', total: '0.00', paid: 'f', extra: '{}' }]],
  ['rows with nothing but a time', 'carts', ['id'], [{ id: '1', created_at: NOW }, { id: '2', created_at: SOON }]],
  ['a time in only one of them', 'emails', ['id'], [{ id: '1', to: 'x', sent_at: null }, { id: '2', to: 'x', sent_at: NOW }]],
  ['a missing value and an empty one', 'emails', ['id'], [{ id: '1', to: 'x', cc: null }, { id: '2', to: 'x', cc: '' }]],
];
for (const [name, table, key, rows, links] of lookalikes) {
  test(`silent: ${name}`, () => assert.deepEqual(messages(table, key, rows, links), []));
}

const times: [string, string, string, boolean][] = [
  ['just under 5 seconds', '2026-12-25 10:00:00.000001+00', '2026-12-25 10:00:05+00', true],
  ['exactly 5 seconds', '2026-12-25 10:00:00+00', '2026-12-25 10:00:05+00', false],
  ['the later one first', '2026-12-25 10:00:03+00', '2026-12-25 10:00:00+00', true],
  ['across midnight and new year', '2026-12-31 23:59:58.5', '2027-01-01 00:00:01', true],
  ['one moment in two zones', '2026-12-25T23:59:59+05:30', '2026-12-25T18:30:01Z', true],
  ['the same clock time in two zones', '2026-12-25 10:00:00+01', '2026-12-25 10:00:01+02', false],
  ['west of Greenwich, no colon', '2026-12-25 05:00:00-0500', '2026-12-25 10:00:01Z', true],
  ['one without a zone', '2026-12-25 10:00:00', '2026-12-25 10:00:01+00', false],
  ['unix seconds', '1766640000', '1766640004', true],
  ['unix seconds, too far', '1766640000', '1766640005', false],
  ['unix seconds with a fraction', '1766640000.9', '1766640001.1', true],
  ['unix milliseconds', '1766640000000', '1766640004999', true],
  ['unix milliseconds, too far', '1766640000000', '1766640005000', false],
  ['one moment in seconds and in milliseconds', '1766640000', '1766640000000', true],
  ['two dates', '2026-12-25', '2026-12-26', false],
  ['times without a date', '10:00:00', '10:00:01', false],
  ['no seconds', '2026-12-25 10:00', '2026-12-25 10:01', false],
  ['infinity', 'infinity', '-infinity', false],
];
for (const [name, a, b, near] of times) {
  test(`times: ${name}`, () => assert.equal(messages('emails', ['id'], [{ id: '1', to: 'x', sent_at: a }, { id: '2', to: 'x', sent_at: b }]).length, near ? 1 : 0));
}

test('a large number is a time only in a column named like one', () => {
  for (const [column, count] of [['updatedAt', 1], ['timestamp', 1], ['phone', 0], ['candidate', 0], ['created_by', 0]] as const) {
    assert.equal(messages('emails', ['id'], [{ id: '1', to: 'x', [column]: '1766640000' }, { id: '2', to: 'x', [column]: '1766640001' }]).length, count, column);
  }
});

test('every time column has to be near', () => {
  const row = (id: string, sent: string, due: string): Row => ({ id, to: 'x', sent, due });
  assert.equal(messages('emails', ['id'], [row('1', NOW, '2026-12-26 10:00:00+00'), row('2', SOON, '2026-12-26 10:00:01+00')]).length, 1);
  assert.equal(messages('emails', ['id'], [row('1', NOW, '2026-12-26 10:00:00+00'), row('2', SOON, '2026-12-27 10:00:00+00')]).length, 0);
});

test('three equal rows are one finding, and a late fourth is left out', () => {
  const at = (id: string, second: string): Row => ({ id, to: 'x', at: `2026-12-25 10:00:${second}+00` });
  const [only, ...rest] = find(added('emails', ['id'], [at('4', '30'), at('1', '00'), at('2', '01'), at('3', '02')]));
  assert.deepEqual([only!.changes, rest], [[1, 2, 3], []]);
  assert.match(only!.message, /got 3 rows/);
});

test('two pairs in one table are two findings, each row in one of them', () => {
  const rows = ['x', 'y', 'x', 'z', 'y'].map((to, i) => ({ id: String(i), to }));
  assert.deepEqual(find(added('emails', ['id'], rows)).map((f) => f.changes), [[0, 2], [1, 4]]);
});

const table = (name: string, key: readonly string[], columns: readonly string[], rows: readonly (readonly Value[])[]) => ({ table: t(name), key, columns, rows });
const reading = (...tables: ReturnType<typeof table>[]): Reading => ({ database: 'postgres', at: 1, tables, notChecked: [], links: [], views: [], notes: [] });

test('without a key, identical new rows are found, but edited or rewritten rows are not', () => {
  const tags = (...rows: string[][]) => reading(table('post_tags', [], ['post', 'tag'], rows));
  const twice = compare(tags(['1', 'red']), tags(['1', 'red'], ['1', 'blue'], ['1', 'blue'])).findings;
  assert.deepEqual(twice.map((f) => f.message), ['Look here: post_tags got 2 identical rows. This may be intended.']);
  // Both rows were there before. Only their text was edited.
  assert.deepEqual(compare(tags(['1', 'red'], ['1', 'red']), tags(['1', 'blue'], ['1', 'blue'])).findings, []);
  // One program deletes the lines of an order and writes them again.
  const lines = (...rows: string[][]) => reading(table('lines', ['id'], ['id', 'product'], rows));
  assert.deepEqual(compare(lines(['1', 'a'], ['2', 'a']), lines(['3', 'a'], ['4', 'a'])).findings, []);
});

test('rows that may have been there before are not called added twice', () => {
  const doubles = [['1', 'x'], ['2', 'x']];
  const emails = (name: string, rows: string[][], columns = ['id', 'to']) => table(name, ['id'], columns, rows);
  const found = (before: Reading, after: Reading) => compare(before, after).findings.length;
  assert.equal(found(reading(emails('emails', [])), reading(emails('emails', doubles))), 1);
  assert.equal(found(reading(emails('old_emails', doubles)), reading(emails('emails', doubles))), 0, 'renamed');
  assert.equal(found(reading(), reading(emails('emails', doubles))), 0, 'new under this name');
  const swapped = emails('part', doubles.map((r) => r.toReversed()), ['to', 'id']);
  assert.equal(found(reading(emails('emails', []), swapped), reading(emails('emails', doubles))), 0, 'part became a partition of emails');
  assert.equal(found(reading(emails('emails', []), table('other', [], ['a'], [])), reading(emails('emails', doubles))), 1, 'a table with other columns was dropped');
});

test('two tables with one name are kept apart, and a schema other than public is named', () => {
  const [a, b] = added('emails', ['id'], [{ id: '1', to: 'x' }, { id: '2', to: 'x' }]);
  const old = (c: Change): Change => ({ ...c, table: t('emails', 'old') });
  assert.deepEqual(findIn({ ...shopResult, changes: [a!, old(b!)] }), []);
  assert.match(findIn({ ...shopResult, changes: [old(a!), old(b!)] })[0]!.message, /^Look here: old\.emails got/);
});

test('messages never hold a value', () => {
  const [message] = messages('emails', ['id'], [{ id: '901', to: 'jane@example.test', at: NOW }, { id: '902', to: 'jane@example.test', at: SOON }]);
  assert.doesNotMatch(message!, /901|902|jane|10:00/);
});

test('in many new rows, a few equal ones are a coincidence, but an import that ran twice is not', () => {
  const rows = (names: string[]) => added('people', ['id'], names.map((name, i) => ({ id: String(i), name })));
  const names = Array.from({ length: 40 }, (_, i) => `name ${i}`);
  assert.equal(find(rows([...names, 'name 7'])).length, 0);
  assert.equal(find(rows([...names, ...names])).length, 40);
  assert.equal(find(rows([...names, ...names, 'name 7'])).length, 0);
  assert.equal(find(rows(Array<string>(40).fill('free seat'))).length, 0);
  assert.equal(find(rows([...names.slice(0, 19), 'name 7'])).length, 1, '20 rows are not many yet');
});

test('100,000 new rows take a moment, even if all of them look alike', () => {
  const second = (i: number): string => new Date(1_766_640_000_000 + i * 60_000).toISOString();
  const rows = Array.from({ length: 100_000 }, (_, i) => ({ id: String(i), name: 'same', at: second(i) }));
  const start = performance.now();
  assert.equal(find(added('people', ['id'], rows)).length, 0);
  // Comparing every pair would be 5 billion comparisons. This allows for a very busy computer.
  assert.ok(performance.now() - start < 10_000);
});
