import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseEnvFile, valueOf, type Env } from './env-file.ts';

const value = (text: string, env: Env = {}): string | undefined => valueOf('A', parseEnvFile(text), env);

const cases: [string, string, string | undefined][] = [
  ['plain', 'A=x', 'x'], ['spaces', '  A = x  ', 'x'], ['export', 'export A=x', 'x'], ['Windows line endings', 'B=1\r\nA=x\r\n', 'x'], ['byte order mark', '\uFEFFA=x', 'x'],
  ['double quotes', 'A="x y" # note', 'x y'], ['single quotes', "A='x # y'", 'x # y'], ['backticks', 'A=`x`', 'x'], ['escaped quote', 'A="x\\"y"', 'x"y'],
  ['comment', 'A=x # note', 'x'], ['# inside a value', 'A=x#y', 'x#y'], ['commented out', '#A=x', undefined], ['commented out later', 'A=x\n# A=y', 'x'],
  ['blank', 'A=', ''], ['blank with comment', 'A= # note', ''], ['blank before another line', 'A=\nB=2', ''], ['blank quotes', 'A=""', ''], ['last one wins', 'A=x\nA=y', 'y'],
  ['quote never closed', 'A="x\nB=2', '"x'], ['inside a longer quoted value', 'B="one\nA=wrong\n"\nA=x', 'x'], ['longer name', 'BA=1\nA=x', 'x'],
  ['reference', 'B=1\nA=x$B-${B}', 'x1-1'], ['reference to a later line', 'A=${B}\nB=1', '1'], ['reference in a reference', 'C=1\nB=${C}2\nA="${B}3"', '123'],
  ['fallback', 'A=${B:-y}', 'y'], ['fallback for a blank value', 'B=\nA=${B:-y}', 'y'], ['no reference in single quotes', "B=1\nA='${B}'", '${B}'], ['escaped $', 'B=1\nA=\\$B', '$B'],
  ['plain $ in a password', 'A=pa$word', 'pa$word'], ['unknown reference', 'A=x${B}', undefined], ['nested braces', 'A=${B:-${C}}', undefined],
  ['refers to itself', 'A=${A}', undefined], ['refers in a circle', 'A=${B}\nB=${A}', undefined],
  ['command', 'A=$(touch /tmp/x)', undefined], ['command in quotes', 'A="x$(id)"', undefined], ['backtick command stays text', 'A=x`id`', 'x`id`'],
];
for (const [name, text, expected] of cases) test(`env file: ${name}`, () => assert.equal(value(text), expected));

test('the file comes before the environment, which fills gaps', () => {
  assert.equal(value('B=file\nA=$B-${C}', { B: 'env', C: 'env' }), 'file-env');
});

test('a value that grows too long is given up', () => {
  assert.equal(value(`B=${'x'.repeat(6000)}\nA=$B$B`), undefined);
});

test('a file that multiplies itself is given up quickly', () => {
  const lines = ['A=${L0}'];
  for (let i = 0; i < 30; i++) lines.push(`L${i}=${`\${L${i + 1}}`.repeat(10)}`);
  assert.equal(value([...lines, 'L30=x'].join('\n')), undefined);
});
