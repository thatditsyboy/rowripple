import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sqlite from 'node:sqlite';
import { test } from 'node:test';
import { NO_CTRL_C, OWN_CONSOLE, pressCtrlC } from '../../../test/ctrl-c.ts';
import { endsWith, folderFor } from '../../../test/leftovers.ts';
import { sentenceFor, whyNotStarted } from './errors.ts';
import { DEMO_HELP, HELP, RUN_HELP } from './help.ts';
import { IN_HELP, LIMITS, limitsText } from '../../core/limits.ts';
import { downloadProblem, nodeProblem } from './node.ts';

interface Ended { readonly code: number; readonly out: string; readonly err: string }
/** The whole program, in a folder of its own and without a terminal. */
function rowripple(args: string[], cwd = os.tmpdir()): Promise<Ended> {
  const start = 'process.exitCode = await (await import(process.argv[1])).program(process.argv.slice(2));';
  return new Promise((resolve) => {
    execFile(process.execPath, ['--input-type=module', '-e', start, '--', import.meta.resolve('../program.ts'), ...args], { cwd, env: { PATH: process.env['PATH'] }, timeout: 10_000 },
      (e, out, err) => resolve({ code: e ? Number(e.code) : 0, out, err }));
  });
}

test('each help fits one screen and has a real example', () => {
  for (const [name, text] of Object.entries({ HELP, DEMO_HELP, RUN_HELP })) {
    const lines = text.trimEnd().split('\n');
    assert.ok(lines.length <= 24, `${name} has ${lines.length} lines`);
    for (const line of lines) assert.ok(line.length <= 80, `${name}: ${line}`);
    assert.match(text, /npx rowripple/);
  }
});

test('help shows the most important limits and where to find the rest', async () => {
  const flat = HELP.replace(/\s+/g, ' ');
  LIMITS.forEach(({ text }, i) => assert.equal(flat.includes(text), i < IN_HELP, text));
  assert.equal(IN_HELP, 3);
  assert.ok(LIMITS.length <= 14, 'nobody reads a longer list');
  for (const topic of [/only on a Mac with Postgres 17/, /added or dropped/, /renamed table/, /replaced by one with the same columns/, /migration/, /query log/, /without a primary key/, /sequences/, /large objects/, /PgBouncer/]) assert.ok(LIMITS.some(({ text }) => topic.test(text)), String(topic));
  assert.match(HELP, /npx rowripple limits/);
  const all = await rowripple(['limits']);
  assert.deepEqual([all.code, all.out, all.err], [0, limitsText(), '']);
  for (const { title, text } of LIMITS) assert.ok(all.out.replace(/\s+/g, ' ').includes(`${title} ${text}`), title);
  assert.ok(all.out.split('\n').every((line) => line.length <= 80));
});

test('help and version are answered without looking for a database', async () => {
  const { version } = JSON.parse(readFileSync(path.join(import.meta.dirname, '../../../package.json'), 'utf8')) as { version: string };
  const expected: [string[], string][] = [[['--help'], HELP], [['-h'], HELP], [['help'], HELP], [['demo', '--help'], DEMO_HELP], [['run', '--help'], RUN_HELP], [['--version'], `${version}\n`], [['-v'], `${version}\n`]];
  for (const [args, out] of expected) assert.deepEqual(await rowripple(args), { code: 0, out, err: '' }, args.join(' '));
});

test('a mistake on the command line is explained, and never repeated', async () => {
  const wrong: [string[], RegExp][] = [
    [['--dbs=postgres://u:hunter2@localhost/x'], /has no option --dbs\. Did you mean --db\? For the list: npx rowripple --help/], [['--db'], /--db needs a value after it/],
    [['--db', 'postgres://u:hunter2@localhost/x', 'run', '--', 'true'], /Write run first/], [['--json', 'x.json'], /--json works only with run/], [['curl', '-s', 'x'], /no option -s\. To see which rows a command changes/], [['--hunter2x'], /does not understand/],
    [['postgres://u:hunter2@localhost/x'], /write --db before it, as in/], [['./app.db'], /write --db before it/],
    [['npm', 'test'], /does not know this command\. .*npx rowripple run -- npm test/], [['demo', 'hunter2'], /does not know this command/],
  ];
  for (const [args, message] of wrong) {
    const { code, out, err } = await rowripple(args);
    assert.deepEqual([code, out], [1, ''], args.join(' '));
    assert.match(err, message);
    assert.doesNotMatch(err, /hunter2|\n./);
  }
});

test('the live page opens an own SQLite file, and stops cleanly', async (t) => {
  const folder = folderFor(t);
  const file = path.join(folder, 'app.db');
  const app = new sqlite.DatabaseSync(file);
  app.exec('CREATE TABLE a (id INTEGER PRIMARY KEY)');
  app.close();
  const tool = endsWith(t, spawn(process.execPath, [path.join(import.meta.dirname, '../main.ts'), '--db', './app.db'], { ...OWN_CONSOLE, cwd: folder, stdio: ['pipe', 'pipe', 'pipe'] }));
  let out = '';
  for await (const part of tool.stdout) { out += part; if (/http:\/\/127\.0\.0\.1:\d+\//.test(out)) break; }
  assert.match(out, /http:\/\/127\.0\.0\.1:\d+\//);
  await t.test('Ctrl+C ends it and leaves nothing behind', { skip: NO_CTRL_C }, async () => {
    const ended = once(tool, 'exit');
    pressCtrlC(tool);
    assert.deepEqual(await ended, [0, null]);
    assert.deepEqual(readdirSync(folder), ['app.db']);
  });
});

test('versions of Node that lack what we need', () => {
  for (const old of ['0.12.18', '12.22.12', '18.20.8', '20.19.5', '22.12.0', '22.15.9', '23.11.0', 'x']) assert.match(nodeProblem(old)!, /needs Node 24 or newer.*This is Node .*Install/, old);
  for (const good of ['22.16.0', '22.20.1', '24.0.0', '26.1.0']) assert.equal(nodeProblem(good), null, good);
});

test('an old Node can read what it runs before the version check', () => {
  const code = readFileSync(path.join(import.meta.dirname, 'node.ts'), 'utf8').replace(/\/\*[^]*?\*\//g, '');
  assert.doesNotMatch(code, /\bimport\b|\?\?|\?\.|\bawait\b|#|`|\b\d+_\d/);
});

test('errors of Node are translated, and nothing private is repeated', () => {
  const nodes = (code: string, syscall: string): Error => Object.assign(new Error(`${code}: hunter2 '/Users/me'`), { code, syscall });
  assert.equal(sentenceFor(new Error('Our own sentence.')), 'Our own sentence.');
  assert.match(sentenceFor(nodes('EPERM', 'listen')), /could not open its page on this computer \(EPERM\)/);
  assert.match(sentenceFor(nodes('ENOSPC', 'mkdtemp')), /disk is full/);
  assert.match(sentenceFor(nodes('ENOENT', 'mkdtemp')), /temporary folder of this computer \(ENOENT\)/);
  assert.match(sentenceFor(nodes('EMFILE', 'open')), /Too many files/);
  for (const odd of [nodes('EWEIRD', 'open'), new TypeError('hunter2'), Object.assign(new Error('hunter2'), { code: 'hunter2 /x' }), 'hunter2', null, undefined]) {
    assert.match(sentenceFor(odd), /^RowRipple made a mistake and had to stop \([\w ]+\)\. Please report this/);
    assert.doesNotMatch(sentenceFor(odd), /hunter2|Users/);
  }
});

test('the help says what goes before each click, and names every option', () => {
  assert.match(HELP, /reads the database before and after a click, and compares the two readings/);
  assert.match(HELP, /Press "Start next action" on the page before each new click/);
  for (const option of ['--db', '--table', '--version', '--json', '--settle']) assert.ok(HELP.includes(option), option);
});

test('a command that does not start gets a reason and a next step', () => {
  assert.match(whyNotStarted('./x.sh', 'ENOEXEC'), /first line such as #!\/bin\/sh\. Or name the program yourself: -- sh \.\/x\.sh$/);
  assert.match(whyNotStarted('./x.sh', 'EACCES'), /not marked as a program.*-- sh \.\/x\.sh$/);
  assert.match(whyNotStarted('nope', 'ENOENT'), /was not found.*sh -c/);
  assert.match(whyNotStarted('x', undefined), /could not be started\. Check/);
  assert.doesNotMatch(whyNotStarted('a; rm b', 'ENOEXEC'), /-- sh a/, 'the advice is made to be copied');
});

test('a download that was cut off is explained, with the folder to delete', () => {
  const missing = Object.assign(new Error("Cannot find module 'pg-pool'"), { code: 'MODULE_NOT_FOUND' });
  assert.equal(downloadProblem(missing, '/home/ada/.npm/_npx/1f2e3d/node_modules/rowripple/dist/cli/main.js'),
    'Part of RowRipple is missing, probably because its download was cut off. Delete this folder, then start it again: /home/ada/.npm/_npx/1f2e3d');
  assert.match(downloadProblem(missing, 'C:\\npm\\_npx\\1f2e3d\\node_modules\\rowripple\\dist\\cli\\main.js')!, /: C:\\npm\\_npx\\1f2e3d$/);
  assert.match(downloadProblem(missing, '/app/node_modules/rowripple/dist/cli/main.js')!, /Install it again\.$/);
  assert.equal(downloadProblem(new Error('something else'), '/x'), null);
});
