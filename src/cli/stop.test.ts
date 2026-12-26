import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from '../../test/time-limit.ts';

const PROGRAM = `const { whenStopped } = await import(process.argv[1]); setInterval(() => {}, 1000); console.log('ready'); await whenStopped(); await new Promise((r) => setTimeout(r, 300)); console.log('clean'); if (process.argv[2] === 'ends') process.exit(0);`;

/** Sends SIGINT after each of these pauses, as npx does when it passes one press on. */
async function press(end: string, pauses: readonly number[]): Promise<[number | null, string | null, string]> {
  const child = spawn(process.execPath, ['--input-type=module', '-e', PROGRAM, import.meta.resolve('./stop.ts'), end], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  const ended = new Promise<[number | null, string | null, string]>((resolve) => child.on('close', (code, signal) => resolve([code, signal, out])));
  await new Promise<void>((resolve) => child.stdout.on('data', (d) => { out += d; if (out.includes('ready')) resolve(); }));
  await new Promise((r) => setTimeout(r, 100));
  for (const pause of pauses) { await new Promise((r) => setTimeout(r, pause)); child.kill('SIGINT'); }
  return ended;
}

// On Windows, kill() ends a program at once and says nothing about Ctrl+C.
const skip = process.platform === 'win32' && 'needs real signals';

test('one press that arrives twice lets the clean-up finish', { skip }, async () => {
  for (const pause of [0, 5, 100]) assert.deepEqual(await press('ends', [0, pause]), [0, null, 'ready\nclean\n'], `${pause} ms`);
});

test('a second press ends a program that hangs', { skip }, async () => {
  assert.deepEqual(await press('hangs', [0, 1300]), [null, 'SIGINT', 'ready\nclean\n']);
});
