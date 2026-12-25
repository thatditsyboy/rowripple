import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shopResult } from '../../../test/fixtures/shop.ts';
import { resultJson, type RunResult } from './index.ts';

const run = { exitCode: 3, settleSeconds: 2, late: [1] };

test('the JSON holds the whole result and how the command ended', () => {
  const text = resultJson({ ...shopResult, run });
  assert.deepEqual(JSON.parse(text), { ...shopResult, run });
  assert.ok(text.endsWith('}\n'));
});

test('invisible characters are escaped and still mean the same', () => {
  const value = 'a\x1b[2J\x07\x7f\x9b\u202e\u2028\u{e0001}\ud800 é 😀\n';
  const result: RunResult = { ...shopResult, notes: [value], run };
  const text = resultJson(result);
  assert.deepEqual(JSON.parse(text).notes, [value]);
  assert.doesNotMatch(text.replaceAll('\n', ''), /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u);
  assert.ok(text.includes('é 😀'));
});
