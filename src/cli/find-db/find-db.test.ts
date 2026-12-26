import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import type { Database } from '../../core/result.ts';
import { chooseDatabase, decide, type Options } from './index.ts';
import { search } from './search.ts';
import { terminalOn } from './terminal.ts';

const SECRET = 'hunter2';
const url = (name: string, host = 'localhost:5433'): string => `postgres://dev:${SECRET}@${host}/${name}`;

function folderWith(t: TestContext, files: Record<string, string>): string {
  const folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'find-db-')));
  t.after(() => rmSync(folder, { recursive: true }));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
    writeFileSync(path.join(folder, name), text);
  }
  return folder;
}

/** `answers` null means that there is no terminal. */
async function run(folder: string, answers: (string | null)[] | null, options: Options = {}): Promise<{ database: Database | null; screen: string; asked: boolean[] }> {
  let screen = '';
  const asked: boolean[] = [];
  const database = await chooseDatabase({
    folder, env: {}, localhost: async () => ['127.0.0.1'], ...options,
    terminal: {
      interactive: answers !== null, write: (text) => { screen += text; }, takeKeyboard: () => {}, releaseKeyboard: () => {},
      ask: async (question, hidden) => { screen += question; asked.push(hidden); return answers!.shift() ?? null; },
    },
  });
  assert.ok(!screen.includes(SECRET), screen);
  assert.ok(asked.length <= 2, 'asked too often');
  return { database, screen, asked };
}
const nameOf = (d: Database | null): string | undefined => (d?.kind === 'postgres' ? d.database : d?.file);

test('one address: shown as specified, asked once, Enter means yes', async (t) => {
  const folder = folderWith(t, { '.env': `DATABASE_URL="${url('shop')}"\n` });
  for (const yes of ['', 'y', 'YES']) {
    const { database, screen } = await run(folder, [yes]);
    assert.equal(screen, 'Found in .env: shop on localhost:5433, user dev. Read this database? [Y/n] ');
    assert.equal(nameOf(database), 'shop');
  }
  for (const no of ['n', 'what', null]) {
    const { database, screen } = await run(folder, [no]);
    assert.equal(database, null);
    assert.match(screen, /Nothing was read/);
  }
});

test('several addresses: a list in the order the app uses them', async (t) => {
  const folder = folderWith(t, { '.env': `DATABASE_URL=${url('d')}`, '.env.development': `DATABASE_URL=${url('c')}`, '.env.local': `DATABASE_URL=${url('b')}`, '.env.test': `DATABASE_URL=${url('x')}` });
  const { database, screen } = await run(folder, ['3'], { env: { DATABASE_URL: url('a') } });
  assert.equal(nameOf(database), 'c');
  assert.match(screen, /Found 4 databases:\n {2}1\. a on .*\(DATABASE_URL\)\n {2}2\. b on .*\(\.env\.local\)\n {2}3\. c on .*\(\.env\.development\)\n {2}4\. d on .*\(\.env\)\n/);
  for (const wrong of ['', '0', '5', '1x', null]) assert.equal((await run(folder, [wrong])).database, null, String(wrong));
});

test('the same database in two places is listed once', (t) => {
  const folder = folderWith(t, { '.env.local': `DATABASE_URL=${url('shop')}`, '.env': `DATABASE_URL=${url('shop')}` });
  assert.deepEqual(search(folder, {}).candidates.map((c) => c.source), ['.env.local']);
});

test('nothing found: the demo is mentioned and the typed address stays hidden', async (t) => {
  const folder = folderWith(t, { '.env': 'DATABASE_URL=\nOTHER=1' });
  const { database, screen, asked } = await run(folder, [` ${url('typed')} `]);
  assert.equal(nameOf(database), 'typed');
  assert.deepEqual(asked, [true]);
  assert.match(screen, /npx rowripple demo[^]*Using typed on localhost:5433, user dev\.\n$/);
  assert.ok(screen.includes(`No complete database address found in ${folder}. If that is not the app's folder, go there and try again.`), screen);
  assert.equal((await run(folder, [''])).database, null);
  assert.equal((await run(folder, [url('typed', 'db.example.com')])).database, null);
});

test('--yes takes the only database, and never one in doubt', async (t) => {
  const one = folderWith(t, { '.env': `DATABASE_URL=${url('shop')}` });
  for (const answers of [null, []]) {
    const { database, screen, asked } = await run(one, answers, { yes: true });
    assert.deepEqual([nameOf(database), asked], ['shop', []]);
    assert.equal(screen, 'Using shop on localhost:5433, user dev (found in .env).\n');
  }
  assert.match((await run(one, null, { isRun: true })).screen, /To read the one it found, add --yes\. To name another: npx rowripple run --db \S+ -- npm test/);
  for (const files of [{ '.env': `DATABASE_URL=${url('a')}`, 'apps/x/.env': `DATABASE_URL=${url('b')}` }, { '.env': `TEST_DATABASE_URL=${url('x')}` },
    // The app in apps/web uses a remote database, and so does the main folder.
    { '.env': `DATABASE_URL=${url('main', 'db.example.com')}`, 'apps/web/.env.local': `DATABASE_URL=${url('web', 'db.example.com')}`, 'apps/web/.env': `DATABASE_URL=${url('old')}` },
    { '.env': `DATABASE_URL=${url('main', 'db.example.com')}`, 'tutorial/.env': `DATABASE_URL=${url('old')}` }]) {
    const { database, screen } = await run(folderWith(t, files), null, { yes: true });
    assert.equal(database, null);
    assert.doesNotMatch(screen, /add --yes/);
  }
});

test('an address that cannot be used casts doubt on the next one in the same folder, wherever that is', async (t) => {
  const { database, screen } = await run(folderWith(t, { '.env': `DATABASE_URL=${url('main', 'db.example.com')}`, 'apps/web/.env.local': `DATABASE_URL=${url('web', 'db.example.com')}`, 'apps/web/.env': `DATABASE_URL=${url('old')}` }), ['']);
  assert.equal(database, null);
  assert.match(screen, /apps\/web\/\.env\.local comes first for the app but can't be used/);
});

test('--db skips the search and the question', async (t) => {
  const folder = folderWith(t, { '.env': `DATABASE_URL=${url('shop')}` });
  assert.equal(nameOf((await run(folder, null, { db: url('other') })).database), 'other');
  assert.equal((await run(folder, null, { db: '' })).database, null);
  const remote = await run(folder, null, { db: url('other', 'db.example.com') });
  assert.equal(remote.database, null);
  assert.match(remote.screen, /The address after --db leads to db\.example\.com\. RowRipple can't tell/);
});

test('without a terminal nothing is guessed', async (t) => {
  for (const files of [{}, { '.env': `DATABASE_URL=${url('shop')}` }] as Record<string, string>[]) {
    const { database, screen } = await run(folderWith(t, files), null);
    assert.equal(database, null);
    assert.match(screen, /--db postgres:\/\/USER/);
  }
});

test('a refused address is mentioned next to a usable one, and alone it stops', async (t) => {
  const both = await run(folderWith(t, { '.env.local': `DATABASE_URL=${url('live', 'db.example.com')}`, '.env': `DATABASE_URL=${url('shop')}` }), ['']);
  assert.match(both.screen, /^The address in \.env\.local leads to db\.example\.com[^]*Found in \.env: shop/);
  const alone = await run(folderWith(t, { '.env': `DATABASE_URL=${url('shop', 'db:5432')}` }), ['']);
  assert.deepEqual([alone.database, alone.asked], [null, [true]], 'it offers the hidden question');
  assert.match(alone.screen, /only inside Docker/);
});

test('PGHOST in the same file is checked too', (t) => {
  const found = search(folderWith(t, { '.env': 'PGHOST=db.example.com\nDATABASE_URL=postgres:///shop' }), {});
  assert.equal(found.candidates.length, 0);
  assert.match(found.refused[0]!, /db\.example\.com/);
});

test('commands in a file are not run', (t) => {
  const folder = folderWith(t, {});
  const trap = path.join(folder, 'trap');
  writeFileSync(path.join(folder, '.env'), `X=$(touch ${trap})\nDATABASE_URL="postgres://$(touch ${trap})@localhost/shop"`);
  assert.match(search(folder, {}).refused[0]!, /never runs commands/);
  assert.throws(() => execFileSync('cat', [trap], { stdio: 'ignore' }));
});

test('files that cannot be read are named and do not block', { skip: process.platform === 'win32' ? 'Windows has no pipes among files' : false, timeout: 5000 }, (t) => {
  const folder = folderWith(t, { '.env.development': 'x'.repeat(1_000_001) });
  mkdirSync(path.join(folder, '.env.local'));
  execFileSync('mkfifo', [path.join(folder, '.env')]);
  assert.deepEqual(search(folder, {}).unclear.map((s) => s.split(' ')[0]), ['.env.local', '.env.development', '.env']);
});

test('nothing from a file can steer the terminal', (t) => {
  const file = `DATABASE_URL=postgres://dev\u202E@localhost/shop\u200B\n`;
  const next = decide(search(folderWith(t, { '.env': file, '.env.local': 'DATABASE_URL=postgres://\u001b[2J@evil\u001b]0;x\u0007/shop' }), {}), true, '/x');
  assert.ok(next.kind === 'confirm');
  assert.match(next.question, /shop\? on localhost:5432, user dev\?/);
  assert.doesNotMatch(next.question.replaceAll('\n', ''), /[\p{Cc}\p{Cf}]/u);
});

const sources = (folder: string): string[] => search(folder, {}).candidates.map((c) => c.source);

test('the folders below are searched too, but not hidden ones', (t) => {
  const folder = folderWith(t, { 'backend/.env': `DATABASE_URL=${url('a')}`, 'services/web/.env': `DATABASE_URL=${url('b')}`, 'apps/web/.env': `DATABASE_URL=${url('c')}`, '.cache/.env': `DATABASE_URL=${url('wrong')}` });
  assert.deepEqual(sources(folder), ['apps/web/.env', 'services/web/.env', 'backend/.env']);
});

test('in a part of a repository without an address, it names the main folder', async (t) => {
  const folder = folderWith(t, { '.git/HEAD': '', '.env': `DATABASE_URL=${url('main')}`, 'apps/web/package.json': '{}' });
  const { database, screen } = await run(path.join(folder, 'apps/web'), ['']);
  assert.equal(database, null);
  assert.ok(screen.includes(`It is part of ${folder}. If the address is kept there, go there and try again.`), screen);
});

test('an unusable address in the main folder casts no doubt on that of an app', async (t) => {
  const { database, screen } = await run(folderWith(t, { '.env': `DATABASE_URL=${url('main', 'db')}`, 'apps/web/.env': `DATABASE_URL=${url('web')}` }), ['']);
  assert.equal(nameOf(database), 'web');
  assert.match(screen, /"db", which probably works only inside Docker[^]*Found in apps\/web\/\.env: web .*\[Y\/n\]/);
});

test('apps and packages are searched, and links out of the folder are not followed', (t) => {
  const outside = folderWith(t, { '.env': `DATABASE_URL=${url('outside')}`, 'app/.env': `DATABASE_URL=${url('outside')}` });
  const folder = folderWith(t, {
    'apps/api/.env': `DATABASE_URL=${url('api')}`, 'packages/server/.env.local': `PG_DATABASE_URL=${url('server')}`,
    'apps/node_modules/.env': `DATABASE_URL=${url('wrong')}`, 'apps/api/deep/.env': `DATABASE_URL=${url('wrong')}`, 'other/api/.env': `DATABASE_URL=${url('wrong')}`,
  });
  symlinkSync(path.join(outside, 'app'), path.join(folder, 'apps/linked'));
  symlinkSync(path.join(outside, '.env'), path.join(folder, '.env'));
  symlinkSync('../../packages/server/.env.local', path.join(folder, 'apps/api/.env.local'));
  assert.deepEqual(sources(folder), ['apps/api/.env', 'apps/api/.env.local, PG_DATABASE_URL']);
  assert.deepEqual(search(folder, {}).refused, ['.env is a link to a place outside this folder, so it was not read.']);
});

test('only so many folders are searched, and that is said', (t) => {
  const folder = folderWith(t, { 'apps/z/.env': `DATABASE_URL=${url('z')}` });
  for (let i = 0; i < 200; i++) mkdirSync(path.join(folder, `apps/a${i}`));
  assert.match(search(folder, {}).unclear.join(), /Only the first 200/);
});

test('any variable with a Postgres address counts, DATABASE_URL and the main folder first', (t) => {
  const folder = folderWith(t, {
    '.env': `HUB_URL=${url('hub')}\nREDIS_URL=redis://localhost\nSITE=http://localhost/shop\nNOTE="see ${url('note')}"\nDATABASE_URL=${url('main')}`,
    'apps/a/.env': `OTHER=${url('other')}\nDATABASE_URL=${url('a')}`,
  });
  assert.deepEqual(sources(folder), ['.env', 'apps/a/.env', '.env, HUB_URL', 'apps/a/.env, OTHER']);
});

test('copies are offered only when there is nothing else', async (t) => {
  const copies = `SHADOW_DATABASE_URL=${url('shadow')}\nDATABASE_REPLICA_URL=${url('replica')}\nTEST_DB_HOST=localhost\nTEST_DB_USER=dev\nTEST_DB_NAME=t\nTEST_DB_PORT=5432\n`;
  const both = await run(folderWith(t, { '.env': `${copies}THREAD_URL=${url('main')}`, 'packages/e2e-tests/.env': `DATABASE_URL=${url('e2e')}` }), ['']);
  assert.equal(nameOf(both.database), 'main');
  assert.match(both.screen, /^Not offered: 4 test, shadow or replica databases\./);
  assert.equal(search(folderWith(t, { '.env': copies }), {}).candidates.length, 3);
});

test('a refusal is shown only if it comes before the best candidate', async (t) => {
  const { screen } = await run(folderWith(t, { '.env': `DATABASE_URL=${url('main')}\nHUB_URL=${url('hub', 'db')}` }), ['']);
  assert.match(screen, /^Found in \.env: main/);
});

test('one refused address is mentioned once, however often the project repeats it', (t) => {
  const folder = folderWith(t, { '.env': `POSTGRES_HOST=db\nPOSTGRES_USER=dev\nPOSTGRES_DB=shop\nDATABASE_URL=${url('shop', 'db')}` });
  mkdirSync(path.join(folder, 'packages/prisma'), { recursive: true });
  symlinkSync('../../.env', path.join(folder, 'packages/prisma/.env'));
  assert.equal(search(folder, {}).refused.length, 1);
});

test('at most nine choices', async (t) => {
  const folder = folderWith(t, { '.env': Array.from({ length: 12 }, (_, i) => `U${i}=${url(`n${i}`)}`).join('\n') });
  const { screen, database } = await run(folder, ['9']);
  assert.match(screen, /Found 12 databases:[^]* 9\. n8 [^]*3 more are not shown[^]*\[1-9,/);
  assert.doesNotMatch(screen, /10\./);
  assert.equal(nameOf(database), 'n8');
  assert.equal((await run(folder, ['10'])).database, null);
});

test('separate parts are put together', async (t) => {
  const files = [
    'DB_CONNECTION=pgsql\nDB_HOST=127.0.0.1\nDB_PORT=5433\nDB_DATABASE=shop\nDB_USERNAME=dev\nDB_PASSWORD=hunter2',
    'POSTGRES_HOST=127.0.0.1\nPOSTGRES_PORT=5433\nPOSTGRES_DB=shop\nPOSTGRES_USER=dev\nPOSTGRES_PASSWORD=hunter2',
    'PGHOST=127.0.0.1\nPGPORT=5433\nPGDATABASE=shop\nPGUSER=dev\nPGPASSWORD=hunter2',
    'DATABASE_CLIENT=postgres\nDATABASE_HOST=127.0.0.1\nDATABASE_PORT=5433\nDATABASE_NAME=shop\nDATABASE_USERNAME=dev\nDATABASE_PASSWORD=hunter2',
    'DB_HOSTNAME=127.0.0.1\nDB_PORT=5433\nDB_DATABASE_NAME=shop\nDB_USERNAME=dev\nDB_PASSWORD=hunter2',
    'POSTGRES_DB_HOST=127.0.0.1\nPOSTGRES_DB_PORT=5433\nPOSTGRES_DB_NAME=shop\nPOSTGRES_DB_USER=dev\nPOSTGRES_DB_PASS=hunter2',
    'DB_TYPE=postgresdb\nDB_POSTGRESDB_HOST=127.0.0.1\nDB_POSTGRESDB_PORT=5433\nDB_POSTGRESDB_DATABASE=shop\nDB_POSTGRESDB_USER=dev\nDB_POSTGRESDB_PASSWORD=hunter2',
  ];
  for (const text of files) {
    const { database, screen } = await run(folderWith(t, { '.env': text }), ['']);
    assert.match(screen, /^Found in \.env, \w+\*: shop on 127\.0\.0\.1:5433, user dev\. Read this database\?/, text);
    assert.ok(database?.kind === 'postgres' && database.password() === SECRET, text);
  }
});

test('separate parts of another database are not offered', (t) => {
  const rest = '\nDB_HOST=localhost\nDB_DATABASE=shop\nDB_USERNAME=dev\nDB_POSTGRESDB_HOST=localhost\nDB_POSTGRESDB_USER=dev\nDB_POSTGRESDB_DATABASE=x';
  for (const text of [`DB_CONNECTION=mysql${rest}`, `DATABASE_TYPE=mariadb${rest}`, 'DB_PORT=3306\nDB_HOST=localhost\nDB_NAME=shop\nDB_USER=dev']) {
    const found = search(folderWith(t, { '.env': text }), {});
    assert.deepEqual([found.candidates, found.unclear, found.refused], [[], [], []], text);
  }
});

test('a missing part is named, not guessed', async (t) => {
  const missing = (text: string): string => search(folderWith(t, { '.env': text }), {}).unclear.join();
  assert.match(missing('POSTGRES_HOST=localhost\nPOSTGRES_USERNAME=dev'), /\.env, POSTGRES_\* are not complete\. Missing: database name\./);
  assert.match(missing('POSTGRES_DB=shop\nPOSTGRES_USER=dev'), /Missing: host\./);
  assert.match(missing('DB_HOST=localhost\nDB_NAME=shop'), /Missing: user, port\./);
  assert.equal(missing('DB_HOST=localhost\nPOSTGRES_PASSWORD=hunter2'), '');
  const { screen, asked } = await run(folderWith(t, { '.env': 'DB_HOST=localhost\nDB_NAME=shop' }), ['']);
  assert.match(screen, /Missing: user, port/);
  assert.equal(asked.length, 1);
});

test('separate parts obey the same rules as an address', async (t) => {
  const { database, screen } = await run(folderWith(t, { '.env': 'POSTGRES_HOST=db.example.com\nPOSTGRES_USER=dev\nPOSTGRES_DB=shop\nPOSTGRES_PASSWORD=hunter2' }), ['']);
  assert.equal(database, null);
  assert.match(screen, /built from \.env, POSTGRES_\* leads to db\.example\.com/);
});

test('Enter means no for a database the app probably does not use', async (t) => {
  const cases: [Record<string, string>, RegExp][] = [
    [{ '.env': `DATABASE_URL=${url('main', 'db')}\nSHADOW_DATABASE_URL=${url('x')}` }, /marks a test, shadow or replica copy/],
    [{ '.env': `TEST_DATABASE_URL=${url('x')}` }, /marks a test, shadow or replica copy/],
    [{ '.env.local': `DATABASE_URL=${url('main', 'db.example.com')}`, '.env': `DATABASE_URL=${url('x')}` }, /\.env\.local comes first for the app but can't be used/],
    [{ '.env.local': 'x'.repeat(200_001), '.env': `DATABASE_URL=${url('x')}` }, /\.env\.local comes first for the app but can't be used/],
  ];
  for (const [files, why] of cases) {
    const folder = folderWith(t, files);
    const { database, screen } = await run(folder, ['']);
    assert.equal(database, null, screen);
    assert.match(screen, why);
    assert.match(screen, /Read this database anyway\? \[y\/N\] /);
    assert.equal(nameOf((await run(folder, ['y'])).database), 'x');
  }
});

test('a SQLite link out of the folder shows its target, and Enter means no', async (t) => {
  const outside = path.join(folderWith(t, { 'other.db': '' }), 'other.db');
  const folder = folderWith(t, { '.env': 'DATABASE_URL=file:./data.db' });
  symlinkSync(outside, path.join(folder, 'data.db'));
  const { database, screen } = await run(folder, ['']);
  assert.equal(database, null);
  assert.ok(screen.includes(`SQLite file ${outside}.\nThis file is outside the folder`), screen);
  assert.equal(nameOf((await run(folder, ['y'])).database), outside);
});

test('.env.development.local comes first', (t) => {
  const line = (name: string): string => `DATABASE_URL=${url(name)}`;
  assert.deepEqual(sources(folderWith(t, { '.env': line('a'), '.env.development': line('b'), '.env.local': line('c'), '.env.development.local': line('d') })),
    ['.env.development.local', '.env.local', '.env.development', '.env']);
});

test('the largest allowed files are searched in under a second', { timeout: 20_000 }, (t) => {
  const fill = (line: (i: number) => string): string => { let text = ''; for (let i = 0; text.length < 199_000; i++) text += `${line(i)}\n`; return text.slice(0, 199_000); };
  const kinds: Record<string, (i: number) => string> = {
    settings: (i) => `A${i}_DB_TYPE=pg\nA${i}_DB_NAME=x\nA${i}_DB_HOST=h`, addresses: (i) => `U${i}=postgres://u@localhost/d${i}`,
    remote: (i) => `U${i}=postgres://u@db.example.com/d${i}`, prefixes: (i) => `${'A_'.repeat(45)}${i}_DB_NAME=x`, 'one long name': () => `DB_TYPE=pg\n${'A_'.repeat(99_000)}DB_NAME=x`, 'PG names': (i) => `PG${i}=$PG${i + 1}`,
  };
  for (const [what, line] of Object.entries(kinds)) {
    const text = fill(line);
    const folder = folderWith(t, Object.fromEntries(['.env', '.env.local', 'apps/a/.env', 'apps/b/.env', 'apps/c/.env'].map((name) => [name, text])));
    // Time of this process alone: a busy computer must not fail the test.
    const start = process.cpuUsage();
    decide(search(folder, {}), true, folder);
    const { user, system } = process.cpuUsage(start);
    const took = (user + system) / 1000;
    assert.ok(took < 1000, `${what}: ${Math.round(took)} ms`);
  }
});

test('only so much is read in all', (t) => {
  const text = 'x'.repeat(190_000);
  const found = search(folderWith(t, { '.env.development.local': text, '.env.local': text, '.env.development': text, '.env': `DATABASE_URL=${url('shop')}` }), {});
  assert.match(found.refused.join(), /^\.env\.development was not read, because it is too large/);
  assert.equal(found.candidates.length, 1);
});

/** A keyboard and a screen without a real terminal. */
function desk(): { keyboard: PassThrough & { raw: boolean[] }; shown: () => string; terminal: ReturnType<typeof terminalOn> } {
  const raw: boolean[] = [];
  const keyboard = Object.assign(new PassThrough(), { isTTY: true, raw, setRawMode: (on: boolean) => raw.push(on) });
  const screen = Object.assign(new PassThrough(), { isTTY: true });
  let text = '';
  screen.on('data', (part) => { text += part; });
  return { keyboard, shown: () => text, terminal: terminalOn(keyboard, screen) };
}
const until = async (ready: () => boolean): Promise<void> => { while (!ready()) await new Promise((resolve) => setTimeout(resolve, 5)); };

test('keys pressed before the question do not answer it', { timeout: 10_000 }, async () => {
  for (const hidden of [false, true]) {
    const { keyboard, shown, terminal } = desk();
    keyboard.write('early\r');
    const answer = terminal.ask('Read it? ', hidden);
    // Each key starts the wait again, as when Enter is held down.
    for (let i = 0; i < 5; i++) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(shown(), '');
      keyboard.write('also early\r');
    }
    await until(() => shown().includes('Read it?'));
    keyboard.write('later\r');
    assert.equal(await answer, 'later');
    assert.equal(shown().includes('early'), false);
    assert.equal(shown().includes('later'), !hidden);
  }
});

test('Ctrl+C before the question stops', { timeout: 10_000 }, async () => {
  const { keyboard, shown, terminal } = desk();
  keyboard.write('\x03');
  assert.equal(await terminal.ask('Read it? ', false), null);
  assert.equal(shown(), '');
});

test('typing is kept off the screen from before the search until the end', { timeout: 10_000 }, async (t) => {
  const { keyboard, terminal } = desk();
  let atSearch: boolean[] = [];
  const choosing = chooseDatabase({ folder: folderWith(t, {}), env: {}, terminal, localhost: async () => { atSearch = [...keyboard.raw]; return ['127.0.0.1']; } });
  setTimeout(() => keyboard.write('\x03'), 20);
  assert.equal(await choosing, null);
  assert.deepEqual(atSearch, [true]);
  assert.equal(keyboard.raw.at(-1), false);
  assert.ok(keyboard.isPaused());
});

test('a "no" leads to the hidden question for an address, and Enter stops', async (t) => {
  const one = folderWith(t, { '.env': `DATABASE_URL=${url('found')}` });
  const several = folderWith(t, { '.env': `A=${url('a')}\nB=${url('b')}` });
  const copy = folderWith(t, { '.env': `TEST_DATABASE_URL=${url('x')}` });
  for (const [folder, no] of [[one, 'n'], [several, ''], [several, '7'], [copy, '']] as const) {
    const pasted = await run(folder, [no, url('mine')]);
    assert.equal(nameOf(pasted.database), 'mine');
    assert.deepEqual(pasted.asked, [false, true], 'only the second question hides what is typed');
    assert.match(pasted.screen, /Paste the address of the local database, such as\npostgres:\/\/USER:PASSWORD@localhost:5432\/NAME \(it stays hidden\), or press Enter to stop: Using mine on/);
    const left = await run(folder, [no, '']);
    assert.equal(left.database, null);
    assert.match(left.screen, /Stopped\. Nothing was read\.\n$/);
  }
  assert.deepEqual((await run(one, [null, url('mine')])).asked, [false], 'Ctrl+C stops at once');
});

test('a path after --db or pasted means exactly that file; in .env it keeps its other meanings', async (t) => {
  const files = { 'dev.db': '', 'prisma/dev.db': '', 'prisma/only.db': '' };
  const folder = folderWith(t, files);
  assert.equal(nameOf((await run(folder, null, { db: './dev.db' })).database), path.join(folder, 'dev.db'));
  assert.equal(nameOf((await run(folder, ['./dev.db'])).database), path.join(folder, 'dev.db'));
  const missing = await run(folder, null, { db: './only.db' });
  assert.equal(missing.database, null);
  assert.match(missing.screen, /isn't there/);
  assert.equal(nameOf((await run(folder, null, { db: 'file:./only.db' })).database), path.join(folder, 'prisma/only.db'));
  assert.equal(nameOf((await run(folderWith(t, { ...files, '.env': 'DATABASE_URL=only.db' }), ['y'])).database)?.endsWith(path.join('prisma', 'only.db')), true);
});

test('the hidden question hides typing also after another question', { timeout: 10_000 }, async () => {
  const { keyboard, shown, terminal } = desk();
  const first = terminal.ask('Read it? ', false);
  await until(() => shown().includes('Read it?'));
  keyboard.write('n\r');
  assert.equal(await first, 'n');
  const before = keyboard.raw.length;
  const second = terminal.ask('Paste: ', true);
  assert.deepEqual(keyboard.raw.slice(before), [true], 'the keyboard must be silent before the question appears');
  await until(() => shown().includes('Paste:'));
  keyboard.write('hunter2\r');
  assert.equal(await second, 'hunter2');
  assert.ok(!shown().includes('hunter2'));
});
