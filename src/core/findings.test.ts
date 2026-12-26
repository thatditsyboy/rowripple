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
const ms = (time: string): number => Date.parse(time);
/** The two readings of the action, unless a test says otherwise. */
const ACTION = { from: ms('2026-12-25T09:59:00Z'), to: ms('2026-12-25T10:02:00Z') };
const find = (changes: readonly Change[], links: readonly Link[] = [], action = ACTION) => {
  const result: Result = { ...shopResult, ...action, checked: [...new Set(changes.map((c) => c.table.name))].map((n) => ({ table: t(n), rowsBefore: 0, rowsAfter: 0 })), notChecked: [], changes, links, findings: [] };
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
  ['camel case names', 'OrderLine', ['orderLineId'], [{ orderLineId: '7', orderId: '42', createdAt: '1798192800100' }, { orderLineId: '8', orderId: '42', createdAt: '1798192800300' }], 'orderLineId and createdAt'],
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

/** True if two rows that differ only in this time are found. */
const mayDiffer = (a: string, b: string, column = 'sent_at', action = ACTION): boolean =>
  find(added('emails', ['id'], [{ id: '1', to: 'x', [column]: a }, { id: '2', to: 'x', [column]: b }]), [], action).length === 1;

const times: [string, string, string, boolean][] = [
  ['made during the action', '2026-12-25 10:00:01+00', '2026-12-25 10:00:03.5+00', true],
  ['far apart, but both during the action', '2026-12-25 09:59:01+00', '2026-12-25 10:01:48+00', true],
  ['the later one first', '2026-12-25 10:00:23+00', '2026-12-25 10:00:01+00', true],
  ['just before the first reading, in a transaction that was still open', '2026-12-25 09:58:51+00', '2026-12-25 10:00:01+00', true],
  ['one from well before the action', '2026-12-25 09:58:49+00', '2026-12-25 10:00:01+00', false],
  ['one from well after it', '2026-12-25 10:00:01+00', '2026-12-25 10:02:11+00', false],
  ['appointments a few seconds apart, on another day', '2026-12-27 10:00:01+00', '2026-12-27 10:00:03+00', false],
  ['whole minutes, which people choose', '2026-12-25 10:00:00+00', '2026-12-25 10:01:00+00', false],
  ['one whole minute', '2026-12-25 10:00:00+00', '2026-12-25 10:00:07+00', false],
  ['one moment in two zones', '2026-12-25T15:30:01+05:30', '2026-12-25T10:00:02Z', true],
  ['the same clock time in two zones', '2026-12-25 10:00:01+00', '2026-12-25 10:00:02+01', false],
  ['west of Greenwich, no colon', '2026-12-25 05:00:01-0500', '2026-12-25 10:00:02Z', true],
  ['no zone, UTC', '2026-12-25 10:00:01', '2026-12-25 10:00:24', true],
  ['no zone, half an hour off', '2026-12-25 15:30:01.12', '2026-12-25 15:30:24.9', true],
  ['no zone, Nepal', '2026-12-25 15:45:01', '2026-12-25 15:45:24', true],
  ['no zone, across midnight', '2026-12-25 23:59:58', '2026-12-26 00:00:01', true],
  ['no zone, two different clocks', '2026-12-25 10:00:01', '2026-12-25 11:00:24', false],
  ['a named zone is taken at its word', '2026-12-25 13:00:01+00', '2026-12-25 13:00:03+00', false],
  ['no zone, no such clock', '2026-12-25 10:20:01', '2026-12-25 10:20:03', false],
  ['no zone, another day', '2026-12-27 10:00:01', '2026-12-27 10:00:03', false],
  ['unix seconds', '1798192801', '1798192844', true],
  ['unix seconds with a fraction', '1798192800.9', '1798192844.1', true],
  ['unix milliseconds', '1798192801000', '1798192844999', true],
  ['unix seconds of another day', '1798092801', '1798092803', false],
  ['two dates', '2026-12-25', '2026-12-26', false],
  ['times without a date', '10:00:01', '10:00:02', false],
  ['no seconds', '2026-12-25 10:00', '2026-12-25 10:01', false],
  ['infinity', 'infinity', '-infinity', false],
];
for (const [name, a, b, may] of times) test(`times: ${name}`, () => assert.equal(mayDiffer(a, b), may));

test('a large number is a time only in a column named like one', () => {
  for (const [column, may] of [['updatedAt', true], ['timestamp', true], ['phone', false], ['candidate', false], ['created_by', false]] as const) {
    assert.equal(mayDiffer('1798192801', '1798192803', column), may, column);
  }
});

const made = (id: number, at: string, more: Row = {}): Row => ({ id: `${id}`, to: 'x', at: `2026-12-25 10:${at}+00`, ...more });
const LONG = { from: ms('2026-12-25T10:00:00Z'), to: ms('2026-12-25T10:59:00Z') };
const during = (rows: Row[], action = LONG): number[][] => find(added('emails', ['id'], rows), [], action).map((f) => [...f.changes]);

test('a time that is not from this action has to be equal, or computed from one that is', () => {
  const pair = (a: string, b: string): number => during([made(1, '10:01.2', { due: a }), made(2, '10:24.7', { due: b })]).length;
  assert.equal(pair('2027-01-08 10:10:01.201+00', '2027-01-08 10:10:24.7+00'), 1, 'both 14 days later');
  assert.equal(pair('2027-01-08 09:05:00+00', '2027-01-08 09:05:00+00'), 1, 'the same appointment');
  const both = (id: number, at: string, expires: string): Row => made(id, at, { due: '2027-01-08 09:05:00+00', expires });
  assert.equal(during([both(1, '10:01', '2027-01-08 10:10:01+00'), both(2, '10:24', '2027-01-08 10:10:24+00')]).length, 1, 'one appointment, and two computed times');
  assert.equal(pair('2025-11-03 14:23:45+00', '2025-11-03 14:23:45+00'), 1, 'copied from one place');
  assert.equal(pair('2027-01-08 09:00:00+00', '2027-01-08 09:05:00+00'), 0, 'two appointments');
  assert.equal(pair('2027-01-08 09:00:01+00', '2027-01-08 09:00:03+00'), 0, 'two moments that have nothing to do with the action');
  // Two appointments that are as far apart as the clicks that made them.
  assert.equal(during([made(1, '10:01', { due: '2027-01-08 09:00:00+00' }), made(2, '11:01', { due: '2027-01-08 09:01:00+00' })]).length, 0);
});

test('rows that come like clockwork are a job, not a double', () => {
  const rows = (...at: string[]): Row[] => at.map((a, i) => made(i, a));
  assert.deepEqual(during(rows('10:01', '11:01.2')), [[0, 1]], 'saved again after a time-out of a minute');
  assert.deepEqual(during(rows('10:01', '10:31')), [[0, 1]], 'half a minute');
  assert.deepEqual(during(rows('10:01', '10:31', '11:01.4')), [], 'every half minute');
  assert.deepEqual(during(rows('10:01', '15:00.6', '20:01')), [], 'every five minutes');
  assert.deepEqual(during(rows('10:01', '10:11', '10:21.3')), [], 'every ten seconds');
  assert.deepEqual(during(rows('10:01', '10:02', '10:03')), [[0, 1, 2]], 'quick retries');
  assert.deepEqual(during(rows('10:01', '10:13', '10:58')), [[0, 1, 2]], 'no rhythm');
});

/** Ids and texts are made up. The seconds between two saves are those of a real app whose form can save an expense twice. */
const spliit: [string, number, string, string][] = [
  ...[1.2, 4.1, 4.1, 4.7, 5.4, 5.7, 8.2].map((gap, i): [string, number, string, string] => ['lost reply, "-" or "_" in the ids', gap, ['tR4k-w_Zp9QmX2vB7nLcY', 'Hq7_dK2sVx-8LmPz3RwTn'][i % 2]!, 'aZ3xK9_mPq-T5vWc8RyBn']),
  ['lost reply', 3.3, 'k4TzQ8mWx2VbN7rLp5HcD', 'Yp6RsK3nZt9GwX4vJq2Mb'], ['lost reply', 20.5, 'Vb8NqT5xLm2KzR7wPc4Hd', 'j3XkW9pZs6TnQ4rMv8GyB'], ['slow next page', 4.3, 'eB7iKz4ZtX9jTw2wHM5ay', 'Ek3Q5ojvR8xB2UwX6YfNb'],
];
test('an expense saved twice is found in all ten recorded cases', () => {
  assert.equal(spliit.length, 10);
  for (const [name, gap, first, second] of spliit) {
    const expense = (id: string, after: number): Row => ({ id, groupId: 'pT5vX2kZq8NwR7mLc4HbY', title: 'Boat trip', amount: '4200', expenseDate: '2026-12-25', notes: null, isReimbursement: 'f', createdAt: new Date(ms('2026-12-25T10:00:05.99Z') + after * 1000).toISOString().slice(0, -1).replace('T', ' ') });
    const activity = { ...expense(UUID[0], 0), groupId: 'g' };
    const found = find([...added('Expense', ['id'], [expense(first, 0), expense(second, gap)]), ...added('Activity', ['id'], [activity, { ...activity, id: UUID[1] }]),
      ...added('ExpensePaidFor', ['expenseId', 'participantId'], [first, second].map((expenseId) => ({ expenseId, participantId: 'p1', shares: '100' })))]);
    assert.deepEqual(found.map((f) => [f.changes, f.message]), [[[0, 1], 'Look here: Expense got 2 rows that differ only in id and createdAt. This may be intended.']], `${name}, ${gap} s`);
  }
});

const same = (a: string, b: string): boolean => messages('items', ['id'], [{ id: a, to: 'x' }, { id: b, to: 'x' }]).length === 1;
test('the ids that apps make up may differ', () => {
  const ids: Record<string, [string, string]> = {
    nanoid: ['gT8g0-v-osbDJ5QP78KKi', 'V1StGXR8_Z5jdHi6B-myT'], 'nanoid with few digits': ['Kdpwq_zvm4hxTgn-rlJsu', 'Zbnwe_rtk7ygPvm-xcHdo'], 'nanoid of 12': ['x7Kq-2mZ9pR4', 'b3T_w8Nc5Vy1'], 'nanoid of 32': ['x7Kq-2mZ9pR4b3T_w8Nc5Vy1Lk6Hs0Jd', 'q2Wm8_nX5cR7tY-4vB9kZ3pL6hG1sD0f'],
    cuid: ['cm5k2x9qw0000v8l4h7r1t3ye', 'cm5k2x9qx0001v8l4d2n6b8zu'], cuid2: ['tz4a98xxat96iws9zmbrgj3a', 'pfh0haxfpzowht3oi213cqos'], ULID: ['01JFYX3V9T8Q2W5E7R4T6Y8V1A', '01JFYX3V9T8Q2W5E7R4T6Y8V1B'],
    KSUID: ['2r5Fk8LmQxW9tZc3VbN7yHsJ4Kd', '2r5Fk9TnRyX2uAd4WcP8zJtK5Le'], ObjectId: ['676bd9a1c3f4e5a6b7c8d9e0', '676bd9a2c3f4e5a6b7c8d9e1'], Snowflake: ['1321450982374502400', '1321450982374502401'],
    'UUID without dashes': ['3f2504e04f8941d39a0c0305e82c3301', '7c9e6679742540de944be07fc1f90ae7'], 'a prefix': ['cus_N4ffrF8eUf2V2h', 'cus_P7kzQ3mWt9Xb5r'], 'a long prefix': ['customer_x7kqm2zprt', 'customer_b3twn8ncvy'], 'two prefixes': ['sk_live_N4ffrF8eUf2V2h', 'sk_live_P7kzQ3mWt9Xb5r'],
  };
  for (const [name, [a, b]] of Object.entries(ids)) assert.ok(same(a, b), name);
});

test('words, slugs and codes are not taken for made up ids', () => {
  const names = ['blue-shirt-2', 'iphone-15-pro-max-256gb', 'a4-paper-80gsm-x2', 'a4-paper-80gsm-x2-500pcs-b2b', 'h264-1080p-x265', 'h264-1080p-x265-video', 'SKU-A12-B34-C56', 'SKU-A12-B34-C56-D78', 'OrderConfirmation2024', 'orderconfirmation2024',
    'intro-to-postgres-17', 'covid19-vaccine-b12', 'plan_pro_monthly_2024', 'role_superadmin2', 'INV-2026-000123', 'ubuntu-22-04-arm64', 'win32-x64-node22', 'GB29NWBK60161331926819', '978-3-16-148410-0', 'newDashboardForAdmins', 'admin', 'en-US', 'x7Kq2', 'tR4k w_Zp9 QmX2vB7nLc'];
  for (const name of names) assert.ok(!same(name, name.replace(/.$/, 'q')), name);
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
