import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startOfScript } from './windows.ts';

const env = { PATH: 'relative;"C:\\Program Files\\nodejs";C:\\tools', PATHEXT: '.COM;.EXE;.BAT;.CMD', ComSpec: 'C:\\Windows\\cmd.exe' };
const find = (name: string, ...files: string[]) => startOfScript(name, ['test'], env, (f) => files.some((x) => x.toLowerCase() === f.toLowerCase()));

test('a script is found as Windows does, and started through cmd.exe', () => {
  const npm = 'C:\\Program Files\\nodejs\\npm.cmd';
  assert.deepEqual(find('npm', npm), { file: 'C:\\Windows\\cmd.exe', args: ['/d', '/s', '/c', '"C:\\Program^ Files\\nodejs\\npm.CMD test"'], verbatim: true });
  assert.ok(find('npm.cmd', npm));
  assert.ok(find('.\\go', '.\\go.cmd') && find('./sub/go.bat', 'sub\\go.bat'));
});

test('programs, unknown names and scripts in the current folder are left alone', () => {
  assert.equal(find('node', 'C:\\tools\\node.exe', 'C:\\tools\\node.cmd'), null);
  assert.equal(find('nothing'), null);
  assert.equal(find('npm', 'npm.cmd', 'relative\\npm.cmd'), null);
});

test('a script that would read dangerous arguments more than twice does not get them', () => {
  const start = (text: string | null, arg: string) => startOfScript('go', [arg], env, (f) => f === 'C:\\tools\\go.CMD', () => text);
  for (const text of ['set ARGS=%*\njava %ARGS%', '@call other.cmd %*', 'SET "A=%~1"', '@cmd /c "x %*"', '"%ComSpec%" /d /c x %1', 'start x %*', null]) {
    assert.throws(() => start(text, 'a"&calc&"b'), /could run part of them as a command/, String(text));
    assert.throws(() => start(text, 'a&calc'), /could run part of them/, String(text));
    assert.ok(start(text, 'two words') && start(text, 'a"b'));
  }
  for (const text of ['"%NODE_EXE%" "%NPM_CLI_JS%" %*', 'SET "NODE_EXE=%~dp0\\node.exe"\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\..\\x\\x.js" %*']) assert.ok(start(text, 'a"&calc&"b'));
});

test('a script in this folder stays one, and a line break is refused', () => {
  assert.match(find('.\\go', '.\\go.cmd')!.args[3]!, /^"\.\\go/);
  assert.throws(() => startOfScript('npm', ['a\nb'], env, (f) => /npm\.cmd$/i.test(f)), /line break/);
});

// What is right here only Windows itself can say.
test('every argument arrives as it was written', { skip: process.platform !== 'win32' && 'only Windows has cmd.exe' }, () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'windows test & '));
  // With only one round of escaping, the ones with a quote and an & start a second command.
  const args = ['a"&echo hacked&"b', 'say "x|y"', '%PATH:a=b%', '%USERNAME:a=b%', '%OS%', 'a=b,c;d', 'plain', 'two words', '', 'a"b', 'end\\', 'c:\\x\\"y"', '100%', '%PATH%', 'a&echo hacked', 'x|y>z<w', '^', '!wow!', '(a)', "it's", 'é'];
  try {
    const shims = path.join(folder, 'node_modules', '.bin');
    mkdirSync(shims, { recursive: true });
    writeFileSync(path.join(folder, 'show.cjs'), 'console.log(JSON.stringify(process.argv.slice(2)))');
    const script = `@"${process.execPath}" "${path.join(folder, 'show.cjs')}" %*\r\n`;
    writeFileSync(path.join(shims, 'show.cmd'), script);
    const start = startOfScript(path.join(shims, 'show'), args)!;
    const { stdout, stderr } = spawnSync(start.file, [...start.args], { windowsVerbatimArguments: true, encoding: 'utf8' });
    assert.deepEqual(JSON.parse(stdout || JSON.stringify(stderr)), args);
    // npm's own script, with ours in the place of npm itself.
    const real = (process.env['PATH'] ?? '').split(';').map((f) => path.join(f, 'npm.cmd')).find((f) => existsSync(f))!;
    const bin = path.join(folder, 'node_modules', 'npm', 'bin');
    mkdirSync(bin, { recursive: true });
    copyFileSync(real, path.join(folder, 'npm.cmd'));
    copyFileSync(path.join(folder, 'show.cjs'), path.join(bin, 'npm-cli.js'));
    writeFileSync(path.join(bin, 'npm-prefix.js'), '');
    const copy = startOfScript(path.join(folder, 'npm'), args)!;
    const said = spawnSync(copy.file, [...copy.args], { windowsVerbatimArguments: true, encoding: 'utf8' });
    assert.deepEqual(JSON.parse(said.stdout || JSON.stringify(said.stderr)), args);
    // An ordinary script that compares its first argument.
    writeFileSync(path.join(folder, 'build.cmd'), '@if "%~1"=="test" (echo same) else (echo other)\r\n');
    const build = startOfScript(path.join(folder, 'build'), ['test'])!;
    assert.match(spawnSync(build.file, [...build.args], { windowsVerbatimArguments: true, encoding: 'utf8' }).stdout, /^same/);
    const npm = startOfScript('npm', ['--version'])!;
    assert.match(spawnSync(npm.file, [...npm.args], { windowsVerbatimArguments: true, encoding: 'utf8' }).stdout, /^\d+\./);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
