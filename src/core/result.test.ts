import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shopResult, t } from '../../test/fixtures/shop.ts';
import { problems, tableId, type Result } from './result.ts';

const known = [...shopResult.checked, ...shopResult.notChecked].map((x) => x.table);

test('a complete result has no problems', () => assert.deepEqual(problems(shopResult, known), []));

test('a table that vanished without a word is a problem', () => {
  assert.deepEqual(problems(shopResult, [...known, t('audit')]), ['public.audit is missing from the result']);
});

const broken: [string, Partial<Result>, RegExp][] = [
  ['checked and not checked', { notChecked: [{ table: t('orders'), code: 'locked', reason: 'locked' }, ...shopResult.notChecked] }, /both checked and not checked/],
  ['checked twice', { checked: [...shopResult.checked, shopResult.checked[0]!] }, /checked twice/],
  ['not checked twice', { notChecked: [...shopResult.notChecked, ...shopResult.notChecked] }, /not checked twice/],
  ['no reason', { notChecked: [{ table: t('payouts'), code: 'failed', reason: ' ' }] }, /no reason/],
  ['change in an unchecked table', { checked: shopResult.checked.slice(1), notChecked: [...shopResult.notChecked, { table: t('orders'), code: 'locked', reason: 'locked' }] }, /has a change but/],
  ['empty change', { changes: [{ ...shopResult.changes[1]!, changedColumns: [] } as Result['changes'][number]], findings: [] }, /no changed column/],
  ['finding without a change', { findings: [{ ...shopResult.findings[0]!, changes: [99] }] }, /does not exist/],
];
for (const [name, part, message] of broken) {
  test(`caught: ${name}`, () => assert.match(problems({ ...shopResult, ...part }, known).join('\n'), message));
}

test('names with dots are not confused', () => assert.notEqual(tableId(t('b.c', 'a')), tableId(t('c', 'a.b'))));
