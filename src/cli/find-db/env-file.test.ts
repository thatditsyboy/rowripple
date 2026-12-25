import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseEnvFile, valuesOf, type Env } from './env-file.ts';

const value = (text: string, env: Env = {}): string | undefined => valuesOf(parseEnvFile(text), env)('A');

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
  assert.equal(value(`A='${'x'.repeat(10_001)}'`), undefined);
});

test('the time grows with the size of the file, whatever is in it', { timeout: 10_000 }, () => {
  const names = Array.from({ length: 12_000 }, (_, i) => `K${i}`);
  const files: Record<string, string> = {
    'references to a long value': `B=${'\\$'.repeat(4900)}\n${names.map((n) => `${n}=$B$B$B$B`).join('\n')}`,
    'references to a plain long value': `B=${'x'.repeat(9000)}\n${names.map((n) => `${n}=$B`).join('\n')}`,
    'comment signs before an odd line end': `A=${' #'.repeat(100_000)}\u2028`,
    'a long chain': names.map((n, i) => `${n}=$K${i + 1}`).join('\n'),
    'open braces': `A=${'${a:-'.repeat(1900)}\n${names.map((n) => `${n}=\${`).join('\n')}`,
    'quotes never closed': names.map((n, i) => `${n}=${`"'\``[i % 3]}\\`).join('\n'),
  };
  for (const [what, text] of Object.entries(files)) {
    // Time of this process alone: a busy computer must not fail the test.
    const start = process.cpuUsage();
    const file = parseEnvFile(text);
    const valueOf = valuesOf(file, {});
    let length = 0;
    for (const name of file.keys()) length += valueOf(name)?.length ?? 0;
    const { user, system } = process.cpuUsage(start);
    const took = (user + system) / 1000;
    assert.ok(took < 1000, `${what}: ${Math.round(took)} ms`);
    assert.ok(length <= 11 * text.length + 10_000, `${what}: grew to ${length}`);
  }
});

test('very deep nesting is given up, sensible nesting is not', () => {
  const chain = (n: number): string => ['A=$L1', ...Array.from({ length: n }, (_, i) => `L${i + 1}=\${L${i + 2}}`), `L${n + 1}=x`].join('\n');
  assert.equal(value(chain(5)), 'x');
  assert.equal(value(chain(50)), undefined);
  assert.equal(value(chain(50_000)), undefined);
});

test('a file that multiplies itself is given up quickly', () => {
  const lines = ['A=${L0}'];
  for (let i = 0; i < 30; i++) lines.push(`L${i}=${`\${L${i + 1}}`.repeat(10)}`);
  assert.equal(value([...lines, 'L30=x'].join('\n')), undefined);
});
