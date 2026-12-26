import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shopResult, t } from '../../../test/fixtures/shop.ts';
import type { Change, Result, Value } from '../../core/result.ts';
import { resultText } from './index.ts';

const plain = (result: Result, late?: number[]): string => resultText(result, { colour: false, late: new Set(late) });
const only = (changes: Change[], part: Partial<Result> = {}): Result => ({ ...shopResult, changes, findings: [], notChecked: [], notes: [], ...part });
const added = (table: string, after: Record<string, Value>): Change => ({ table: t(table), kind: 'added', key: null, before: null, after });
const edited = (before: Value, after: Value): Change => ({ table: t('a'), kind: 'changed', key: { id: '1' }, before: { id: '1', x: before }, after: { id: '1', x: after }, changedColumns: ['x'] });

test('the whole text for one order', () => {
  const gone: Change = { table: t('carts', 'sales'), kind: 'removed', key: { id: '5' }, before: { id: '5', note: null }, after: null };
  assert.equal(plain({ ...shopResult, changes: [...shopResult.changes, gone], notes: ['Something to know.'] }, [4]), `5 rows changed in 4 tables. 1 not checked.

! emails got 2 rows that differ only in id. This may be intended.

orders: 1 added
  + added   id=42  total=49.00  status=pending

stock: 1 changed
  ~ changed product_id=8  quantity: 12 -> 11

emails: 2 added
  + added   id=81  order_id=42  template=order_confirmed
  + added   id=82  order_id=42  template=order_confirmed

sales.carts: 1 removed
  - removed id=5  note=NULL (late)

(late): seen only after the wait, so it was saved after the command ended.

Not checked, so nothing is known about changes in this table:
  payouts: rows may be hidden from this user by row-level security

Note: Something to know.
`);
});

test('the first line when nothing changed or nothing was checked', () => {
  const first = (r: Result): string => plain(r).split('\n')[0]!;
  assert.equal(first({ ...shopResult, changes: [], findings: [] }), 'No rows changed in the 4 tables checked. 1 not checked.');
  assert.equal(first({ ...shopResult, changes: [], findings: [], checked: [] }), 'Nothing could be checked. Reason: rows may be hidden from this user by row-level security.');
  assert.equal(first(only([], { checked: [], notChecked: ['locked', 'too large'].map((reason, i) => ({ table: t(`t${i}`), code: 'locked', reason })) })), 'Nothing could be checked. The reasons are below.');
  assert.equal(first(only([], { checked: [] })), 'This database has no tables to check.');
  assert.equal(first(only([edited('1', '2')])), '1 row changed in 1 table.');
});

test('colour only repeats what sign and word already say', () => {
  const coloured = resultText(shopResult, { colour: true });
  assert.match(coloured, /\x1b\[32m\+ added {2}\x1b\[0m /);
  assert.equal(coloured.replace(/\x1b\[\d+m/g, ''), plain(shopResult));
});

test('long results are cut, and the cut is said', () => {
  const rows = Array.from({ length: 217 }, (_, i) => added('a', { id: `${i}` }));
  assert.match(plain(only(rows)), /^217 rows changed in 1 table\.\n\na: 217 added\n(.*\n){5} {2}and 212 more rows\n$/);
  const tables = Array.from({ length: 12 }, (_, i) => added(`t${i}`, { id: '1' }));
  assert.match(plain(only(tables)), /t9: 1 added\n.*\n\nAnd in 2 more tables: t10 \(1 added\); t11 \(1 added\)\n$/);
  assert.match(plain(only([added('a', Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`c${i}`, 'x'])))])), /c7=x {2}and 12 more columns\n/);
  assert.match(plain(only([added('a', { x: 'y'.repeat(5000) })])), /x=y{60}\.\.\. \(5,000 characters\)\n/);
});

test('every table that was not checked is named, grouped by reason', () => {
  const notChecked = Array.from({ length: 300 }, (_, i) => ({ table: t(`t${i}`), code: 'locked', reason: i % 2 ? 'locked' : 'too large' }) as const);
  const text = plain(only([], { notChecked }));
  for (const { table } of notChecked) assert.match(text, new RegExp(`\\b${table.name}\\b`));
  assert.equal(text.split('\n').filter((line) => /: (locked|too large)$/.test(line)).length, 2);
});

test('two long values are cut where they differ', () => {
  const same = 'x'.repeat(500);
  const line = plain(only([edited(`${same}old`, `${same}new`)])).split('\n')[3]!;
  assert.match(line, /x: \.\.\.x+old -> \.\.\.x+new$/);
});

test('missing, empty and look-alike values are told apart', () => {
  assert.match(plain(only([added('a', { a: null, b: 'NULL', c: '', d: ' x', constructor: '1' })])), /a=NULL {2}b="NULL" {2}c="" {2}d=" x" {2}constructor=1\n/);
  assert.match(plain(only([edited(null, '')])), /x: NULL -> ""\n/);
});

test('nothing from the database can steer the terminal', () => {
  const evil = 'a\x1b]0;x\x07\x1b[2J\r\n\t\x9b\u202e\u2028\ud800';
  const result: Result = {
    ...shopResult, changes: [{ table: t(evil, evil), kind: 'changed', key: { [evil]: evil }, before: { [evil]: evil }, after: { [evil]: `${evil}2` }, changedColumns: [evil] }],
    findings: [{ rule: 'same-row-added-twice', table: t(evil), changes: [0], message: evil }], notes: [evil], notChecked: [{ table: t(evil), code: 'failed', reason: evil }],
  };
  const text = plain(result);
  assert.doesNotMatch(text.replaceAll('\n', ''), /[\p{C}\p{Zl}\p{Zp}]/u);
  assert.ok(text.includes('\\u{1b}[2J\\r\\n\\t'));
  assert.equal(text.split('\n').length, 12);
});
