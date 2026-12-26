import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const skip = process.platform === 'win32' ? 'the stand-in for the browser is a shell script' : false;

/** Runs `openBrowser` with a stand-in for the system's own command, which notes its arguments and what they lead to. */
function run(address: string, isTerminal: boolean, after = '') {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'browser-test-'));
  for (const name of ['open', 'xdg-open']) {
    writeFileSync(path.join(folder, name), '#!/bin/sh\necho "$@" > "$NOTED"\ncp "$1" "$NOTED.html"; ls -ld "$1" "$(dirname "$1")" > "$NOTED.rights"\ntouch "$NOTED.done"\n');
    chmodSync(path.join(folder, name), 0o755);
  }
  const script = `process.stdout.isTTY = ${isTerminal}; const { openBrowser } = await import(process.argv[1]); const { existsSync } = await import('node:fs');
    const forget = openBrowser(process.argv[2]);
    for (let i = 0; ${isTerminal} && i < 200 && !existsSync(process.env.NOTED + '.done'); i++) await new Promise((r) => setTimeout(r, 20));
    ${after}`;
  const temp = path.join(folder, 'temp');
  return new Promise<{ files: string[]; read(name: string): string; left: string[]; clean(): void }>((resolve, reject) => {
    execFile('mkdir', [temp], () => execFile(process.execPath, ['--input-type=module', '-e', script, path.join(import.meta.dirname, 'browser.ts'), address],
      { env: { ...process.env, PATH: `${folder}:${process.env['PATH']}`, NOTED: path.join(folder, 'noted'), TMPDIR: temp } }, (e) => (e ? reject(e) : resolve({
        files: readdirSync(folder), read: (name) => readFileSync(path.join(folder, name), 'utf8'), left: readdirSync(temp), clean: () => rmSync(folder, { recursive: true }),
      }))));
  });
}

test('the secret address is in a private file, not in the arguments that everybody can see', { skip }, async () => {
  const address = 'http://127.0.0.1:1234/s3cret-Word/?a=1&b="x"';
  const r = await run(address, true, 'forget();');
  try {
    assert.doesNotMatch(r.read('noted'), /s3cret|127\.0/);
    assert.match(r.read('noted.html'), /http-equiv="refresh" content="0;url=http:\/\/127\.0\.0\.1:1234\/s3cret-Word\/\?a=1&#38;b=&#34;x&#34;"/);
    assert.match(r.read('noted.rights'), /^-rw-------[ @.]/m);
    assert.match(r.read('noted.rights'), /^drwx------[ @.]/m);
    assert.deepEqual(r.left, [], 'the file stayed behind');
  } finally { r.clean(); }
});

test('without a terminal nothing is opened or written', { skip }, async () => {
  const r = await run('http://127.0.0.1:1/x/', false);
  try { assert.deepEqual([r.files.includes('noted'), r.left], [false, []]); } finally { r.clean(); }
});

test('where the system forbids to open anything, the program goes on and leaves nothing behind', { skip: process.platform !== 'darwin' && 'needs the sandbox of macOS' }, async () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'browser-test-'));
  const script = "process.stdout.isTTY = true; const { openBrowser } = await import(process.argv[1]); openBrowser('http://127.0.0.1:1/x/'); console.log('goes on');";
  try {
    const out = await new Promise((resolve) => {
      execFile('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)(deny process-exec (literal "/usr/bin/open"))', process.execPath, '--input-type=module', '-e', script, path.join(import.meta.dirname, 'browser.ts')], { env: { PATH: '/usr/bin', TMPDIR: temp } }, (_e, text) => resolve(text));
    });
    assert.deepEqual([out, readdirSync(temp)], ['goes on\n', []]);
  } finally { rmSync(temp, { recursive: true }); }
});

test('without a usable temporary folder the program goes on: the address is on the screen anyway', { skip }, async () => {
  const script = "process.stdout.isTTY = true; const { openBrowser } = await import(process.argv[1]); openBrowser('http://127.0.0.1:1/x/')(); console.log('goes on');";
  const out = await new Promise((resolve) => {
    execFile(process.execPath, ['--input-type=module', '-e', script, path.join(import.meta.dirname, 'browser.ts')], { env: { PATH: '/nowhere', TMPDIR: '/nowhere' } }, (_e, text) => resolve(text));
  });
  assert.equal(out, 'goes on\n');
});
