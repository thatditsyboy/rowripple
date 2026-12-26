import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { NO_CTRL_C, OWN_CONSOLE, pressCtrlC } from '../../test/ctrl-c.ts';
import { endsWith, folderFor } from '../../test/leftovers.ts';

/** Runs `run` in its own process. Its reader is a small fake: the "database" is a text file with one row a line. */
const HARNESS = `
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const { run } = await import(process.argv[1]);
const { NoRoom } = await import(new URL('../core/result.ts', process.argv[1]));
const file = process.argv[2];
let reads = 0;
const fake = {
  choose: async () => ({ kind: 'sqlite', file }),
  open: async () => ({
    async read(options) {
      reads++;
      if (existsSync(file + '.options')) appendFileSync(file + '.options', JSON.stringify(options.noTimeLimit) + '\\n');
      if (existsSync(file + '.hang' + reads)) await new Promise((resolve) => setTimeout(resolve, 60_000));
      if (existsSync(file + '.full' + reads)) throw new NoRoom('No room.');
      if (existsSync(file + '.fail' + reads)) throw new Error('The database went away.');
      const rows = readFileSync(file, 'utf8').split('\\n').filter(Boolean).map((line) => [line]);
      return { database: 'sqlite', at: Date.now(), tables: [{ table: { schema: null, name: 'lines' }, columns: ['text'], key: ['text'], rows }], notChecked: [], links: [], views: [], notes: [] };
    },
    async close() {},
  }),
};
process.exitCode = await run(process.argv.slice(3), file ? fake : undefined);
if (process.exitCode === 130) process.exit();
`;
const RUN = import.meta.resolve('./run.ts');

interface Ended { readonly code: number | null; readonly out: string; readonly err: string }
interface Running { readonly child: ChildProcess; readonly out: () => string; readonly err: () => string; readonly ended: Promise<Ended> }

function begin(t: TestContext, file: string, args: string[], cwd = os.tmpdir()): Running {
  const child = endsWith(t, spawn(process.execPath, ['--input-type=module', '-e', HARNESS, RUN, file, ...args], { ...OWN_CONSOLE, cwd, env: { ...process.env, DATABASE_URL: '' } }));
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  return { child, out: () => out, err: () => err, ended: new Promise((resolve) => { child.once('close', (code) => resolve({ code, out, err })); }) };
}
const finish = (t: TestContext, file: string, args: string[], input = ''): Promise<Ended> => {
  const running = begin(t, file, args);
  running.child.stdin!.end(input);
  return running.ended;
};
function database(t: TestContext): string {
  const folder = folderFor(t);
  writeFileSync(path.join(folder, 'db'), 'first\n');
  return path.join(folder, 'db');
}
const until = async (ready: () => boolean): Promise<void> => {
  for (const end = Date.now() + 15_000; !ready();) { assert.ok(Date.now() < end, 'waited too long'); await new Promise((r) => setTimeout(r, 20)); }
};
const isRunning = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const limit = { timeout: 30_000 };
const WINDOWS = process.platform === 'win32';
/** For what only the shell and the signals of Unix can show. */
const unix = { ...limit, skip: WINDOWS ? 'Windows has no Unix shell and no signals between programs' : false };
const keys = { ...limit, skip: NO_CTRL_C };
/** A command that every system has: a line of JavaScript. */
const js = (code: string): string[] => ['--', process.execPath, '-e', code];
const adds = (file: string, line: string): string => `require('node:fs').appendFileSync(${JSON.stringify(file)}, '${line}\\n');`;

test('input, output, arguments and exit code pass through unchanged', limit, async (t) => {
  const code = `process.stdin.on('data', (d) => process.stdout.write(d)).on('end', () => { process.stdout.write(JSON.stringify(process.argv.slice(1))); process.stderr.write('its own error'); process.exitCode = 3; });`;
  const args = ['two words', '$HOME', '*', '"\'', '', '--', '--json', 'x;y'];
  const { code: exit, out, err } = await finish(t, database(t), ['--', process.execPath, '-e', code, '--', ...args], 'some input\n');
  assert.equal(out, `some input\n${JSON.stringify(args)}`);
  assert.equal(exit, 3);
  assert.match(err, /its own error[^]*No rows changed in the 1 table checked\./);
});

test('the changes of the command are shown and written as JSON', limit, async (t) => {
  const db = database(t);
  const json = path.join(path.dirname(db), 'out.json');
  writeFileSync(json, 'old');
  const { code, out, err } = await finish(t, db, ['--json', json, ...js(`${adds(db, 'second')} console.log('hello')`)]);
  assert.deepEqual([code, out], [0, 'hello\n']);
  assert.match(err, /1 row changed in 1 table\.[^]*\+ added {3}text=second/);
  assert.equal(err.match(/real values/g)?.length, 1);
  const result = JSON.parse(readFileSync(json, 'utf8'));
  assert.deepEqual(result.changes[0].after, { text: 'second' });
  assert.deepEqual(result.run, { exitCode: 0, settleSeconds: 0, late: [] });
  if (!WINDOWS) assert.equal(statSync(json).mode & 0o777, 0o600); // Windows gives a file the rights of its folder
  assert.deepEqual(readdirSync(path.dirname(db)).sort(), ['db', 'out.json']);
});

test('with --json - standard output holds only the JSON', limit, async (t) => {
  const { code, out, err } = await finish(t, database(t), ['--json', '-', ...js("console.log('{not json'); process.exitCode = 4")]);
  assert.equal(code, 4);
  assert.equal(JSON.parse(out).run.exitCode, 4);
  assert.match(err, /\{not json/);
  assert.equal(err.match(/real values/g)?.length, 1);
});

test('--settle reads again and marks what came late', limit, async (t) => {
  const db = database(t);
  const { out, err } = await finish(t, db, ['--settle', '1.5', '--json', '-', ...js(`${adds(db, 'early')} require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(`setTimeout(() => { ${adds(db, 'late')} }, 700)`)}], { detached: true, stdio: 'ignore', windowsHide: true }).unref()`)]);
  const { changes, run } = JSON.parse(out);
  assert.deepEqual(changes.map((c: { after: unknown }) => c.after), [{ text: 'early' }, { text: 'late' }]);
  assert.deepEqual(run, { exitCode: 0, settleSeconds: 1.5, late: [1] });
  assert.match(err, /text=early\n.*text=late \(late\)\n/);
});

test('our own failures end with 70, before the command where possible', limit, async (t) => {
  const db = database(t);
  const folder = path.dirname(db);
  const touch = js(adds(db, 'ran'));
  const cases: [string[], RegExp][] = [
    [['npm', 'test'], /Write the command after --/], [['--json', ...touch], /--json needs a value after it, as in: --json changes\.json/], [['--jsn', 'x', ...touch], /no option --jsn\. Did you mean --json\?/], [['--'], /command to run is missing/], [[], /command to run is missing/],
    [['--nope=hunter2', ...touch], /has no option --nope\. For the list/], [['-x', ...touch], /no option -x\. Options of the command come after --/], [['-phunter', ...touch], /no option -p\. /], [['--no', ...touch], /no option --no\. For the list/], [['postgres://u:hunter2@localhost/x', ...touch], /does not understand/],
    [['--settle', 'soon', ...touch], /number of seconds/], [['--settle', '1e9', ...touch], /at most 3600/], [['--json=', ...touch], /name of a file/],
    [['--json', db, ...touch], /names the database itself/], [['--json', `${db}-wal`, ...touch], /names the database itself/],
    [['--json', path.join(folder, 'no/such.json'), ...touch], /could not be written/], [['--json', folder, ...touch], /could not be written/],
  ];
  for (const [args, message] of cases) {
    const { code, out, err } = await finish(t, db, args);
    assert.deepEqual([code, out], [70, ''], args.join(' '));
    assert.match(err, message);
    assert.match(err, /The command was not started\./);
    assert.doesNotMatch(err, /hunter2/);
  }
  writeFileSync(`${db}.fail1`, '');
  assert.match((await finish(t, db, touch)).err, /The database went away\. The command was not started\./);
  assert.equal(readFileSync(db, 'utf8'), 'first\n');

  rmSync(`${db}.fail1`);
  writeFileSync(`${db}.fail2`, '');
  const late = await finish(t, db, ['--json', path.join(folder, 'o.json'), ...js('process.exitCode = 5')]);
  assert.equal(late.code, 70);
  assert.match(late.err, /The database went away\. The command itself ended with exit code 5\./);
  assert.deepEqual(readdirSync(folder).sort(), ['db', 'db.fail2']);
});

test('no failure leaves an older result behind', limit, async (t) => {
  const db = database(t);
  const folder = path.dirname(db);
  const json = path.join(folder, 'out.json');
  await finish(t, db, ['--json', json, ...js('')]);
  const old = readFileSync(json, 'utf8');
  const gone = async (code: number, args: string[], file = db): Promise<void> => {
    writeFileSync(json, old);
    assert.equal((await finish(t, file, ['--json', json, ...args])).code, code, args.join(' '));
    assert.equal(existsSync(json), false, `${args.join(' ')} left the old result`);
  };
  await gone(127, ['--', 'no-such-command-here']);
  if (!WINDOWS) await gone(126, ['--', folder]); // Windows says of a folder that no such program exists
  await gone(70, []);
  await gone(70, ['--nope', ...js('')]);
  await gone(70, ['--db', 'postgres://db.example.com/shop', ...js('')], '');
  writeFileSync(`${db}.fail2`, '');
  await gone(70, js(''));
  rmSync(`${db}.fail2`);

  await t.test('Ctrl+C before the command', keys, async () => {
    writeFileSync(json, old);
    writeFileSync(`${db}.hang1`, '');
    const running = begin(t, db, ['--json', json, ...js('')]);
    await until(() => readdirSync(folder).some((name) => name.endsWith('.part')));
    pressCtrlC(running.child);
    assert.equal((await running.ended).code, 130);
    assert.equal(existsSync(json), false);
  });
});

test('a file for --json that is not an older result is replaced only by a new one, and a link stays a link', limit, async (t) => {
  const db = database(t);
  const json = path.join(path.dirname(db), 'out.json');
  const link = path.join(path.dirname(db), 'link.json');
  writeFileSync(json, '{ "name": "mine" }');
  symlinkSync(json, link);
  await finish(t, db, ['--json', link, '--', 'no-such-command-here']);
  assert.equal(readFileSync(json, 'utf8'), '{ "name": "mine" }');
  for (const code of [3, 4]) {
    assert.equal((await finish(t, db, ['--json', link, ...js(`process.exitCode = ${code}`)])).code, code);
    assert.equal(JSON.parse(readFileSync(json, 'utf8')).run.exitCode, code);
    assert.ok(lstatSync(link).isSymbolicLink());
  }
});

test('without a terminal and --db it stops with the message of the search', limit, async (t) => {
  const folder = path.dirname(database(t));
  const running = begin(t, '', js(adds('ran', 'x')), folder);
  running.child.stdin!.end();
  const { code, err } = await running.ended;
  assert.equal(code, 70);
  assert.match(err, /can't ask here, because there is no terminal/);
  assert.deepEqual(readdirSync(folder), ['db']);
});

test('a command that cannot start, or is ended by a signal, gets the code a shell would give', limit, async (t) => {
  const db = database(t);
  const missing = await finish(t, db, ['--', 'no-such-command-here', 'a']);
  assert.equal(missing.code, 127);
  assert.match(missing.err, /"no-such-command-here" was not found[^]*sh -c/);
  await t.test('a folder, and a signal', unix, async () => {
    assert.equal((await finish(t, db, ['--', path.dirname(db)])).code, 126);
    assert.equal((await finish(t, db, ['--', 'sh', '-c', 'kill -TERM $$'])).code, 143);
  });
});

test('names from the command line are cleaned before they are shown', limit, async (t) => {
  const db = database(t);
  const evil = 'x\u001b[2J\u202ey';
  assert.match((await finish(t, db, ['--', evil])).err, /"x\?\[2J\?y" was not found/);
  await t.test('also in the name of a file', { skip: WINDOWS && 'Windows allows no such signs in a file name' }, async () => {
    const { code, err } = await finish(t, db, ['--json', path.join(path.dirname(db), evil), ...js('')]);
    assert.equal(code, 0);
    assert.match(err, /holds the whole result/);
    assert.doesNotMatch(err, /[\u001b\u202e]/);
  });
});

test('--help explains the exit codes', limit, async (t) => {
  const { code, out } = await finish(t, database(t), ['--help']);
  assert.equal(code, 0);
  assert.match(out, /70 +RowRipple itself failed/);
});

test('Ctrl+C reaches the command, leaves nothing running, and still shows what changed, also with a shell in between', unix, async (t) => {
  const db = database(t);
  // The shell starts "sleep" so that it ignores Ctrl+C.
  const running = begin(t, db, ['--settle', '20', '--', 'sh', '-c', `trap 'exit 130' INT; sleep 60 & echo $!; echo second >> ${db}; wait`]);
  await until(() => running.out().includes('\n') && readFileSync(db, 'utf8').includes('second'));
  const sleeping = Number(running.out());
  assert.ok(isRunning(sleeping));
  const pressed = Date.now();
  running.child.kill('SIGINT');
  const { code, err } = await running.ended;
  assert.equal(code, 130);
  assert.match(err, /1 row changed/);
  assert.ok(Date.now() - pressed < 10_000, 'it still waited for --settle');
  await until(() => !isRunning(sleeping));
});

test('Ctrl+C ends an ordinary command, and what it changed is shown', keys, async (t) => {
  const db = database(t);
  const running = begin(t, db, ['--settle', '20', ...js(`${adds(db, 'second')} console.log(process.pid); process.on('SIGINT', () => process.exit(130)); setInterval(() => {}, 1000);`)]);
  await until(() => running.out().includes('\n'));
  const pressed = Date.now();
  pressCtrlC(running.child);
  const { code, err } = await running.ended;
  assert.equal(code, 130);
  assert.match(err, /1 row changed/);
  assert.ok(Date.now() - pressed < 15_000, 'it still waited for --settle');
  assert.equal(isRunning(Number(running.out())), false);
});

// The first command in every help text and in the README. On Windows, npm is a script and not a program.
test('npm is started as it is on every system', limit, async (t) => {
  const db = database(t);
  const folder = path.dirname(db);
  writeFileSync(path.join(folder, 'package.json'), JSON.stringify({ scripts: { test: 'node add.cjs' } }));
  writeFileSync(path.join(folder, 'add.cjs'), adds(db, 'second'));
  const running = begin(t, db, ['--', 'npm', 'test'], folder);
  running.child.stdin!.end();
  const { code, err } = await running.ended;
  assert.equal(code, 0, err);
  assert.match(err, /1 row changed in 1 table/);
});

test('a command that ignores Ctrl+C is ended by the third', unix, async (t) => {
  const running = begin(t, database(t), ['--', process.execPath, '-e', `process.on('SIGINT', () => console.log('no')); console.log(process.pid); setInterval(() => {}, 1000);`]);
  await until(() => running.out().includes('\n'));
  const pid = Number(running.out());
  running.child.kill('SIGINT');
  await until(() => running.out().includes('no'));
  // At once: npx passes one press on like this, and it must not count as the second.
  running.child.kill('SIGINT');
  await new Promise((r) => setTimeout(r, 400));
  assert.doesNotMatch(running.err(), /once more/);
  running.child.kill('SIGINT');
  await until(() => running.err().includes('once more to end it by force'));
  await new Promise((r) => setTimeout(r, 400));
  running.child.kill('SIGINT');
  assert.equal((await running.ended).code, 137);
  assert.equal(isRunning(pid), false);
});

test('without room it waits a moment, and --settle never costs the first result', limit, async (t) => {
  const db = database(t);
  writeFileSync(`${db}.full2`, '');
  assert.match((await finish(t, db, js(adds(db, 'second')))).err, /1 row changed/);
  const other = database(t);
  for (let n = 3; n <= 7; n++) writeFileSync(`${other}.full${n}`, '');
  const { code, err } = await finish(t, other, ['--settle', '0.1', ...js(adds(other, 'second'))]);
  assert.equal(code, 0);
  assert.match(err, /no connection to spare for the reading after --settle[^]*1 row changed/);
});

test('Ctrl+C during --settle ends it at once', unix, async (t) => {
  const db = database(t);
  const running = begin(t, db, ['--settle', '20', ...js(`${adds(db, 'second')} console.log('done')`)]);
  await until(() => running.out().includes('done'));
  await new Promise((r) => setTimeout(r, 700));
  const pressed = Date.now();
  running.child.kill('SIGINT');
  await running.ended;
  assert.ok(Date.now() - pressed < 5000, 'it waited for --settle');
});

test('Ctrl+C during our own reading stops at once', keys, async (t) => {
  for (const [n, message] of [[1, /Stopped, so there is no result\. The command was not started\./], [2, /The command itself ended with exit code 6\./]] as const) {
    const db = database(t);
    writeFileSync(`${db}.hang${n}`, '');
    const running = begin(t, db, js(`${adds(db, 'ran')} process.exitCode = 6`));
    await (n === 1 ? new Promise((r) => setTimeout(r, 700)) : until(() => readFileSync(db, 'utf8').includes('ran')));
    await new Promise((r) => setTimeout(r, 200));
    pressCtrlC(running.child);
    const { code, err } = await running.ended;
    assert.equal(code, 130);
    assert.match(err, message);
    assert.equal(readFileSync(db, 'utf8').includes('ran'), n === 2);
  }
});

test('a real SQLite file, from start to end', limit, async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const folder = path.join(path.dirname(database(t)), 'app');
  mkdirSync(folder);
  const file = path.join(folder, 'app.db');
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE stock (id INTEGER PRIMARY KEY, quantity INTEGER); INSERT INTO stock VALUES (8, 12)");
  db.close();
  const change = `const { DatabaseSync } = require('node:sqlite'); new DatabaseSync(process.argv[1]).exec('UPDATE stock SET quantity = 11');`;
  const { code, err } = await finish(t, '', ['--db', file, '--', process.execPath, '-e', change, file]);
  assert.equal(code, 0);
  assert.match(err, /1 row changed in 1 table\.\n\nstock: 1 changed\n {2}~ changed id=8 {2}quantity: 12 -> 11\n/);
  assert.deepEqual(readdirSync(folder), ['app.db']);
});

test('a table named with --table gets all the time it needs, in every reading', async (t) => {
  const folder = folderFor(t);
  const file = path.join(folder, 'lines');
  writeFileSync(file, 'one\n');
  writeFileSync(`${file}.options`, '');
  const good = await finish(t, file, ['--table', 'lines', '--settle', '0.1', '--', process.execPath, '-e', '']);
  assert.equal(good.code, 0, good.err);
  const seen = readFileSync(`${file}.options`, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as object[]);
  assert.equal(seen.length, 3);
  for (const tables of seen) assert.deepEqual(tables[0], { schema: null, name: 'lines' });
  const wrong = await finish(t, file, ['--table', 'lime', '--', process.execPath, '-e', 'console.log("started")']);
  assert.deepEqual([wrong.code, wrong.out], [70, '']);
  assert.match(wrong.err, /There is no table called "lime"\. Check the spelling.*The command was not started/s);
});

test("a settings file that only looks a little like a result is never deleted", async (t) => {
  const folder = folderFor(t);
  const lines = path.join(folder, 'lines');
  writeFileSync(lines, 'one\n');
  const settings = path.join(folder, 'settings.json');
  for (const text of ['{ "format": 2, "database": "crm_live", "owner": "me" }', '{ "format": 1, "database": "postgres", "from": "backup" }', '{ "format": 1, "database": "postgres", "from": 12 }']) {
    writeFileSync(settings, text);
    assert.equal((await finish(t, lines, ['--json', settings, '--', 'no-such-command-here'])).code, 127);
    assert.equal(readFileSync(settings, 'utf8'), text);
  }
});
