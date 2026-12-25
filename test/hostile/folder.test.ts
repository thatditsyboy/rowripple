// A project folder from somebody else: its settings files must not hang, steer or run anything, or lead to another computer.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { test } from '../time-limit.ts';
import { PAYLOADS } from './payloads.ts';
import { rowripple, type Ended } from './product.ts';

const PASSWORD = 'Planted-Pw-9';
/** Writes down where the program would connect and what it would look up, and lets none of it leave. */
const GUARD = `import net from 'node:net'; import dns from 'node:dns'; import { appendFileSync } from 'node:fs';
  const note = (what) => appendFileSync(process.env.NET_LOG, what + '\\n');
  const real = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...a) { const o = Array.isArray(a[0]) ? a[0][0] : a[0]; note(typeof o === 'object' ? o.path ?? String(o.host) : String(a[1])); return real.call(this, { host: '127.0.0.1', port: 1 }); };
  for (const d of [dns, dns.promises]) { const look = d.lookup; d.lookup = (name, ...r) => { note('lookup ' + name); return look.call(d, name === 'localhost' ? name : '127.0.0.1', ...r); }; }`;

async function runIn(t: TestContext, files: Record<string, string>, args: readonly string[] = [], env: Record<string, string> = {}): Promise<Ended & { contacted: string[]; folder: string }> {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'rowripple-folder-'));
  const outside = mkdtempSync(path.join(os.tmpdir(), 'rowripple-outside-'));
  t.after(() => { rmSync(folder, { recursive: true }); rmSync(outside, { recursive: true }); });
  for (const [name, text] of Object.entries(files)) { mkdirSync(path.dirname(path.join(folder, name)), { recursive: true }); writeFileSync(path.join(folder, name), text); }
  const log = path.join(outside, 'log');
  writeFileSync(log, '');
  const before = readdirSync(folder).sort();
  const ended = await rowripple(args, { cwd: folder, env: { DATABASE_URL: '', ...env, NET_LOG: log }, node: ['--import', `data:text/javascript,${encodeURIComponent(GUARD)}`], limit: 10_000 });
  assert.notEqual(ended.code, null, `still running after 10 seconds\n${ended.err}`);
  assert.deepEqual(readdirSync(folder).sort(), before, 'a file appeared in the folder');
  assertPlain(ended.out + ended.err);
  assert.doesNotMatch(ended.out + ended.err, /^\s+at .*:\d+:\d+/m, 'a stack trace is shown');
  return { ...ended, folder, contacted: readFileSync(log, 'utf8').split('\n').filter((l) => l !== '' && l !== 'lookup localhost') };
}
const assertPlain = (text: string): void => assert.doesNotMatch(text, /[\0-\x09\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/, 'a character could steer the terminal');
const here = (host: string): boolean => /^(127\.\d+\.\d+\.\d+|::1|\/(?!\/).*)$/.test(host);

test('files made to keep the search busy end in time', async (t) => {
  const large = {
    'references to one long value': `B=${'\\$'.repeat(30_000)}\n${Array.from({ length: 9000 }, (_, i) => `K${i}=${'$B'.repeat(20)}`).join('\n')}`,
    'references that double': `A0=xx\n${Array.from({ length: 60 }, (_, i) => `A${i + 1}=$A${i}$A${i}`).join('\n')}\nDATABASE_URL=postgres://$A60@localhost/x`,
    'references in a circle': 'A=$B\nB=$A\nDATABASE_URL=postgres://$A@localhost/x',
    'many comment signs': `A=${' #'.repeat(400_000)}\u2028`,
    'many halves of an address': Array.from({ length: 20_000 }, (_, i) => `A${i}_DB_TYPE=pg\nA${i}_DB_NAME=x`).join('\n'),
    'many addresses': Array.from({ length: 20_000 }, (_, i) => `U${i}=postgres://u:${PASSWORD}@localhost/d${i}`).join('\n'),
    'one very long name': `DATABASE_URL="postgres://u:${PASSWORD}@db/${'n'.repeat(900_000)}"`,
    'open quotes': `DATABASE_URL="${'\n\\"'.repeat(200_000)}`,
  };
  for (const [name, text] of Object.entries(large)) {
    const { ms, out, err, contacted } = await runIn(t, { '.env': text });
    assert.ok(ms < 8000, `${name}: ${Math.round(ms)} ms`);
    assert.ok((out + err).length < 5000, `${name}: ${(out + err).length} characters on the screen`);
    assert.ok(!(out + err).includes(PASSWORD), `${name}: the password is shown`);
    assert.deepEqual(contacted, []);
  }
});

test('nothing in a settings file is run or steers the terminal', async (t) => {
  const { out, err, contacted } = await runIn(t, {
    '.env': [`DATABASE_URL=postgres://u:$(touch pwned)\`touch pwned\`${PASSWORD}@localhost/x`, 'NODE_OPTIONS=--import=./evil.mjs', 'BROWSER=./evil.sh', 'PGOPTIONS=-c x=y', ...PAYLOADS.map((p, i) => `A${i}_URL="postgres://${encodeURIComponent(p)}:${PASSWORD}@localhost/${encodeURIComponent(p)}"`)].join('\n'),
    'evil.mjs': "import { writeFileSync } from 'node:fs'; writeFileSync('pwned', '');", '.npmrc': 'node-options=--import=./evil.mjs',
  });
  assert.ok(!(out + err).includes(PASSWORD));
  assert.deepEqual(contacted, []);
});

test('no address leads to another computer, however it is written', async (t) => {
  const p = `u:${PASSWORD}`;
  const addresses = [
    `postgres://${p}@db.evil.example/x`, `postgres://${p}@localhost.evil.example/x`, `postgres://${p}@localhost,evil.example/x`, `postgres://${p}@localhost/x?host=evil.example`, `postgres://${p}@localhost/x?hostaddr=8.8.8.8`,
    `postgres://${p}@localhost/x?host=localhost&host=evil.example`, `postgres://${p}@localhost/x?h%6fst=evil.example`, `postgres://${p}@8.8.8.8/x`, `postgres://${p}@0x08080808/x`, `postgres://${p}@134744072/x`,
    `postgres://${p}@[::ffff:8.8.8.8]/x`, `postgres://${p}@%2F%2Fevil.example%2Fpipe/x`, `postgres://${p}@evil.example#@localhost/x`, `postgres://${p}@evil.example\\@localhost/x`, `postgres:////evil.example/x`,
    `postgres://${p}@127.0.0.1.evil.example/x`, `postgres://${p}@0.0.0.0/x`, 'file://evil.example/share/x.db', `mysql://${p}@localhost/x`, `http://${p}@localhost/x`, `${p}`,
  ];
  const attempt = async (address: string): Promise<void> => {
    const [direct, found] = await Promise.all([
      runIn(t, {}, ['run', '--db', address, '--', 'true']),
      runIn(t, { '.env': `DATABASE_URL="${address}"` }, [], { PGHOST: 'evil.example', PGHOSTADDR: '8.8.8.8', PGSERVICE: 'evil' }),
    ]);
    assert.notEqual(direct.code, 0, address);
    for (const { contacted, out, err } of [direct, found]) {
      assert.deepEqual(contacted.filter((c) => !here(c)), [], `${address} leads to another computer`);
      assert.ok(!(out + err).includes(PASSWORD), `${address}: the password is shown\n${err}`);
    }
  };
  while (addresses.length > 0) await Promise.all(addresses.splice(0, 4).map(attempt));
  // The guard itself must see where the program goes.
  assert.deepEqual((await runIn(t, {}, ['run', '--db', `postgres://${p}@127.0.0.1:5/x`, '--', 'true'])).contacted, ['127.0.0.1']);
});

test('a link out of the folder is not followed unseen', async (t) => {
  const outside = mkdtempSync(path.join(os.tmpdir(), 'rowripple-elsewhere-'));
  t.after(() => rmSync(outside, { recursive: true }));
  writeFileSync(path.join(outside, 'private.env'), `DATABASE_URL=postgres://private_user:${PASSWORD}@localhost/private_db`);
  const folder = mkdtempSync(path.join(os.tmpdir(), 'rowripple-linked-'));
  t.after(() => rmSync(folder, { recursive: true }));
  symlinkSync(path.join(outside, 'private.env'), path.join(folder, '.env'));
  const { out, err } = await rowripple([], { cwd: folder, env: { DATABASE_URL: '' } });
  assert.doesNotMatch(out + err, /private_user|private_db/);
});
