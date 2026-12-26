// What the documents say must be what the program does.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TestContext } from 'node:test';
import { LIMITS } from '../../src/core/limits.ts';
import { test } from '../time-limit.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');
const MAIN = path.join(ROOT, 'src/cli/main.ts');
const read = (file: string): string => readFileSync(path.join(ROOT, file), 'utf8');
const README = read('README.md');
const DOCUMENTS = ['README.md', 'CONTRIBUTING.md', 'SECURITY.md', 'CHANGELOG.md', 'docs/json.md', 'skills/rowripple/SKILL.md'];
const SKILL = read('skills/rowripple/SKILL.md');

const PICTURES = 'https://raw.githubusercontent.com/thatditsyboy/rowripple/main/';

/** The contents of every code block in one language. */
const blocks = (text: string, language: string): string[] => [...text.matchAll(new RegExp(`^\`\`\`${language}\\n([^]*?)^\`\`\``, 'gm'))].map((m) => m[1]!.trim());

test('the README lists every limit in the words of the program', () => {
  const section = /^## What it can't see\n([^]*?)^## /m.exec(README)?.[1] ?? '';
  assert.deepEqual([...section.matchAll(/^- (.*)$/gm)].map((m) => m[1]), LIMITS.map((l) => l.text));
});

test('every file that a document links to or shows exists', () => {
  for (const document of DOCUMENTS) {
    const targets = [...read(document).matchAll(/\]\(([^)#]+)\)|(?:src|srcset)="([^"]+)"/g)].map((m) => (m[1] ?? m[2])!);
    for (const address of targets) {
      // The README shows its pictures by full address, because npm shows it too.
      const isPicture = address.startsWith(PICTURES);
      if (address.startsWith('https://') && !isPicture) continue;
      const target = isPicture ? address.slice(PICTURES.length) : address;
      assert.ok(existsSync(path.join(ROOT, path.dirname(document), target)), `${document} names ${target}, which does not exist`);
    }
  }
});

/** What the tests know how to try. A new command in the README needs a line here. */
const TRIED = [
  'npx rowripple demo',
  'npx rowripple',
  'npx rowripple --db ./app.db',
  'npx rowripple run --db ./app.db -- npm test',
  'npx rowripple run --yes --json changes.json -- npm test',
];
/** Installs the skill with somebody else's tool, so it is not tried here. */
const INSTALL_SKILL = 'npx skills add thatditsyboy/rowripple';
test('every command in the README is tried below', () => assert.deepEqual(blocks(README, 'sh').filter((c) => c !== INSTALL_SKILL), TRIED));

const unix = { skip: process.platform === 'win32' ? 'the commands are tried in a Unix shell' : false };

/** An app's folder with a small database, in which `npx rowripple` starts the program from this repository. */
function app(t: TestContext, change: string): { folder: string; shell(command: string, more?: NodeJS.ProcessEnv): ReturnType<typeof spawnSync> & { stdout: string; stderr: string }; env: NodeJS.ProcessEnv } {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'rowripple-docs-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const db = new DatabaseSync(path.join(folder, 'app.db'));
  db.exec(`CREATE TABLE customers (id INTEGER PRIMARY KEY, email TEXT NOT NULL);
    CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers, total_cents INTEGER NOT NULL, status TEXT NOT NULL);
    INSERT INTO customers VALUES (1, 'ada@example.test');
    INSERT INTO orders VALUES (1, 1, 900, 'new');`);
  db.close();
  writeFileSync(path.join(folder, 'change.mjs'), `import { DatabaseSync } from 'node:sqlite'; new DatabaseSync('app.db').exec(${JSON.stringify(change)});`);
  writeFileSync(path.join(folder, 'package.json'), JSON.stringify({ scripts: { test: 'node change.mjs' } }));
  writeFileSync(path.join(folder, 'npx'), `#!/bin/sh\n[ "$1" = -y ] && shift\n[ "$1" = rowripple ] || exit 99\nshift\nexec "${process.execPath}" "${MAIN}" "$@"\n`);
  chmodSync(path.join(folder, 'npx'), 0o755);
  const { DATABASE_URL: _, ...rest } = process.env;
  const env = { ...rest, PATH: `${folder}:${path.dirname(process.execPath)}:${process.env['PATH']}` };
  return { folder, env, shell: (command, more) => spawnSync('sh', ['-c', command], { cwd: folder, env: { ...env, ...more }, encoding: 'utf8', input: '', timeout: 30_000 }) };
}
const ADD = "INSERT INTO orders (customer_id, total_cents, status) VALUES (1, 2400, 'new');";
const ADD_AND_PAY = `${ADD} UPDATE orders SET status = 'paid' WHERE id = 1;`;

test('the README shows what `run` really prints', unix, async (t) => {
  const { status, stderr } = app(t, ADD_AND_PAY).shell(TRIED[3]!);
  assert.equal(status, 0, stderr);
  assert.ok(stderr.includes(blocks(README, 'text')[0]!), stderr);
});

test('the command for AI tools works without a terminal, and gives the JSON of docs/json.md', unix, async (t) => {
  const { folder, shell } = app(t, ADD);
  const { status, stderr } = shell(TRIED[4]!, { DATABASE_URL: './app.db' });
  assert.equal(status, 0, stderr);
  const timeless = (json: string): unknown => ({ ...JSON.parse(json) as object, from: 0, to: 0 });
  assert.deepEqual(timeless(readFileSync(path.join(folder, 'changes.json'), 'utf8')), timeless(blocks(read('docs/json.md'), 'json')[0]!));
});

test('the skill has the form that AI tools read', () => {
  const [, head, body] = /^---\n([^]*?)\n---\n([^]*)$/.exec(SKILL)!;
  const fields = Object.fromEntries(head!.split('\n').map((line) => [line.slice(0, line.indexOf(': ')), line.slice(line.indexOf(': ') + 2)]));
  assert.deepEqual(Object.keys(fields), ['name', 'description', 'license', 'compatibility']);
  assert.equal(fields['name'], 'rowripple', 'the name must be that of the folder');
  assert.ok(fields['description']!.length <= 1024 && fields['compatibility']!.length <= 500);
  // ": " and " #" would need quotes in YAML.
  for (const value of Object.values(fields)) assert.doesNotMatch(value, /: | #|^["'[{>|*&!%@`]/);
  assert.ok(body!.split('\n').length < 500);
});

test('every command in the skill does what the skill says', unix, async (t) => {
  const [find, run, sqlite, click, json, ...more] = blocks(SKILL, 'sh');
  assert.deepEqual(more, []);
  assert.equal(click, TRIED[1]);
  const { folder, shell } = app(t, ADD_AND_PAY);
  const env = { DATABASE_URL: './app.db' };
  // Nothing is read, and the command is not started, before somebody agrees.
  const found = shell(find!.replace('true', 'touch started'), env);
  assert.equal(found.status, 70);
  assert.match(found.stderr, /Found in DATABASE_URL: SQLite file app\.db\./);
  assert.ok(!existsSync(path.join(folder, 'started')));

  const shown = shell(run!, env);
  assert.equal(shown.status, 0, shown.stderr);
  assert.ok(shown.stderr.includes(blocks(SKILL, 'text')[0]!), shown.stderr);
  const named = shell(sqlite!);
  assert.equal(named.status, 0, named.stderr);
  assert.match(named.stderr, /orders: 1 added/);

  const before = readdirSync(folder);
  const printed = shell(json!, env);
  assert.equal(printed.status, 0, printed.stderr);
  const result = JSON.parse(printed.stdout);
  assert.deepEqual(readdirSync(folder), before, 'no file may stay behind');
  for (const field of ['changes', 'notChecked', 'findings']) assert.ok(Array.isArray(result[field]), field);
  for (const field of ['table', 'kind', 'key', 'before', 'after']) assert.ok(field in result.changes[0], field);
});

test('`npx rowripple` finds the address in .env, and reads nothing before somebody agrees', unix, async (t) => {
  const { folder, shell } = app(t, ADD);
  writeFileSync(path.join(folder, '.env'), 'DATABASE_URL=postgres://dev:secret@localhost:1/shop\n');
  const { status, stdout, stderr } = shell(TRIED[1]!);
  assert.equal(status, 1);
  assert.match(stdout + stderr, /Found in \.env: shop on localhost:1, user dev\./);
  assert.doesNotMatch(stdout + stderr, /secret/);
});

for (const command of [TRIED[0]!, TRIED[2]!]) {
  test(`\`${command}\` gets ready, stops on Ctrl+C and leaves nothing behind`, unix, async (t) => {
    const { folder, env } = app(t, ADD);
    const before = readdirSync(folder);
    const child = spawn('sh', ['-c', `exec ${command}`], { cwd: folder, env: { ...env, TMPDIR: folder } });
    t.after(() => child.kill('SIGKILL'));
    const ended = new Promise((resolve) => { child.once('exit', resolve); });
    let out = '';
    let isPressed = false;
    for await (const part of child.stdout) {
      out += part;
      if (!isPressed && /^Ready\.[^]*Ctrl\+C/m.test(out)) isPressed = child.kill('SIGINT');
    }
    assert.equal(await ended, 0);
    assert.match(out, /http:\/\/127\.0\.0\.1:/);
    assert.deepEqual(readdirSync(folder), before);
  });
}

test('the format number and the reasons in docs/json.md are those of the program', () => {
  const contract = read('src/core/result.ts');
  const codes = [.../type NotCheckedCode =([^;]*);/.exec(contract)![1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  const row = /^\| `code` \|(.*)$/m.exec(read('docs/json.md'))![1]!;
  assert.deepEqual([...row.matchAll(/`([^`]+)`/g)].map((m) => m[1]), codes);
  assert.ok(read('docs/json.md').includes(`\`${/FORMAT = (\d+)/.exec(contract)![1]}\`. It goes up`));
});
