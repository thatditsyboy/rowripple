import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { test } from 'node:test';
import type { PostgresDatabase } from '../../core/result.ts';
import { isLoopback, isNetworkPath, readAddress, type Read } from './address.ts';
import type { Env } from './env-file.ts';

const SECRET = 'hunter2';
const read = (text: string, env: Env = {}, localhost?: string[]): Read => readAddress(text, 'The address in .env', os.tmpdir(), env, localhost);

function accepted(r: Read): PostgresDatabase & { label: string; secret: string | undefined } {
  assert.ok('database' in r, 'refused' in r ? r.refused : '');
  assert.ok(r.database.kind === 'postgres');
  return { ...r.database, label: r.label, secret: r.database.password() };
}
function refused(r: Read, reason: RegExp): void {
  assert.ok('refused' in r, 'it was accepted');
  assert.match(r.refused, reason);
  assert.ok(!r.refused.includes(SECRET), r.refused);
}

test('an ordinary address', () => {
  const { label, secret, ...db } = accepted(read(`postgres://dev:${SECRET}@localhost:5433/shop?schema=public`));
  assert.equal(label, 'shop on localhost:5433, user dev');
  assert.equal(secret, SECRET);
  assert.deepEqual({ ...db, password: null }, { kind: 'postgres', hosts: ['127.0.0.1', '::1'], port: 5433, user: 'dev', database: 'shop', password: null, ssl: false });
});

test('printing or saving a database does not show its password', () => {
  const r = read(`postgres://dev:${SECRET}@localhost/shop`);
  assert.ok(!inspect(r, { depth: 9, showHidden: true }).includes(SECRET) && !JSON.stringify(r).includes(SECRET));
});

const same = [
  'postgresql://dev:hunter2@127.0.0.1:5433/shop', 'postgresql+asyncpg://dev:hunter2@127.0.0.1:5433/shop', 'postgis://dev:hunter2@127.0.0.1:5433/shop',
  'psql://dev:hunter2@127.0.0.1:5433/shop', 'pgsql://dev:hunter2@127.0.0.1:5433/shop', 'POSTGRES://dev:hunter2@127.0.0.1:5433/shop',
  'postgres:///shop?host=127.0.0.1&port=5433&user=dev&password=hunter2', 'postgres://dev:hunter2@localhost:5433/shop?hostaddr=127.0.0.1',
  'host=127.0.0.1 port=5433 dbname=shop user=dev password=hunter2', "hostaddr = 127.0.0.1 host=localhost port=5433 dbname='shop' user=dev password='hunter2'",
];
for (const address of same) {
  test(`understood: ${address}`, () => {
    const db = accepted(read(address));
    assert.deepEqual([db.hosts, db.port, db.user, db.database, db.secret], [['127.0.0.1'], 5433, 'dev', 'shop', SECRET]);
  });
}

test('special characters in a password', () => {
  assert.equal(accepted(read('postgres://dev:p%40s%2Fs@localhost/shop')).secret, 'p@s/s');
  assert.equal(accepted(read('postgres://dev:p@s#s@localhost/shop')).secret, 'p@s#s');
  assert.equal(accepted(read(String.raw`host=localhost dbname=shop password='it\'s here'`)).secret, "it's here");
});

test('local sockets', () => {
  for (const address of ['postgres://dev@%2Fvar%2Frun%2Fpostgresql/shop', 'postgres://dev@/shop?host=/var/run/postgresql', 'host=/var/run/postgresql dbname=shop user=dev']) {
    const db = accepted(read(address));
    assert.deepEqual(db.hosts, ['/var/run/postgresql']);
    assert.equal(db.label, 'shop on local socket /var/run/postgresql (port 5432), user dev');
  }
});

test('encryption is kept when the address demands it', () => {
  assert.deepEqual(accepted(read('postgres://dev@localhost/shop?sslmode=require')).ssl, { rejectUnauthorized: false });
  assert.equal(accepted(read('postgres://dev@localhost/shop?sslmode=disable')).ssl, false);
});

test('gaps are filled as Postgres programs fill them', () => {
  const db = accepted(read('postgres://', { PGHOST: '127.0.0.1', PGPORT: '5999', PGUSER: 'ann', PGDATABASE: 'shop', PGPASSWORD: SECRET }));
  assert.deepEqual([db.hosts, db.port, db.user, db.database, db.secret], [['127.0.0.1'], 5999, 'ann', 'shop', SECRET]);
  assert.equal(accepted(read('postgres://ann@localhost')).database, 'ann');
});

const elsewhere: [string, Env?][] = [
  ['postgres://dev:hunter2@db.example.com/shop'], ['postgres://dev:hunter2@10.0.0.5/shop'], ['postgres://dev:hunter2@[2001:db8::1]/shop'],
  ['postgres://dev:hunter2@localhost/shop?host=db.example.com'], ['postgres://dev:hunter2@db.example.com/shop?host=localhost'],
  ['postgres://dev:hunter2@localhost/shop?%68ost=db.example.com'], ['postgres://dev:hunter2@localhost/shop?host=localhost&host=db.example.com'],
  ['postgres://dev:hunter2@localhost/shop?hostaddr=10.0.0.5'], ['host=localhost hostaddr=10.0.0.5 dbname=shop password=hunter2'],
  ['postgres://dev:hunter2@localhost.example.com/shop'], ['postgres://dev:hunter2@127.0.0.1.example.com/shop'], ['postgres://dev:hunter2@127.1.example/shop'],
  ['postgres://localhost:hunter2@db.example.com/shop'], ['postgres:///shop', { PGHOST: 'db.example.com' }], ['postgres://localhost/shop', { PGHOSTADDR: '10.0.0.5' }],
];
for (const [address, env] of elsewhere) {
  test(`not this computer: ${address} ${env ? JSON.stringify(env) : ''}`, () => refused(read(address, env), /can't tell that this is your own computer/));
}

test('other ways to lead a connection away', () => {
  refused(read('postgres://dev:hunter2@localhost,db.example.com/shop'), /several servers/);
  refused(read('postgres:///shop?host=localhost,db.example.com&password=hunter2'), /several servers/);
  refused(read('postgres:///shop?service=prod&password=hunter2'), /service file/);
  refused(read('postgres:///shop', { PGSERVICE: 'prod' }), /service file/);
  refused(read('postgres://dev:hunter2@0.0.0.0/shop'), /every network address/);
  refused(read('postgres://dev:hunter2@localhost/shop', {}, ['127.0.0.1', '10.0.0.5']), /localhost leads to another computer/);
});

test('loopback addresses', () => {
  for (const ip of ['127.0.0.1', '127.9.9.9', '::1', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1']) assert.ok(isLoopback(ip), ip);
  for (const ip of ['128.0.0.1', '::', '::2', '::ffff:10.0.0.5', '::1%lo0', 'fe80::1', '2130706433', '0177.0.0.1', 'localhost', '']) assert.ok(!isLoopback(ip), ip);
});

test('a Docker name gets a suggestion without the password', () => {
  const r = read('postgres://dev:hunter2@postgres:5432/shop');
  refused(r, /"postgres".*only inside Docker.*docker ps.*0\.0\.0\.0:5433->5432\/tcp.*npx rowripple --db postgres:\/\/USER:PASSWORD@localhost:PORT\/shop$/);
  assert.ok('refused' in r && !r.refused.includes('dev'));
  refused(read('postgres://dev:hunter2@host.docker.internal/shop'), /only inside Docker/);
  // The suggestion is made to be copied into a shell.
  refused(read('postgres://dev:hunter2@db/shop$(id)'), /localhost:PORT\/NAME$/);
  refused(read(`postgres://dev:hunter2@db/${'x'.repeat(80)}`), /localhost:PORT\/NAME$/);
});

for (const address of [
  'hunter2', 'postgres:/dev:hunter2@localhost/shop', 'postgres://dev:hun/hunter2@localhost/shop', 'postgres://dev:hun?hunter2@localhost/shop',
  'postgres://dev:123/hunter2@localhost/shop', 'postgres://dev:123?hunter2@localhost/shop', 'postgres://localhost/shop#hunter2',
  'postgres://dev:hunter2', 'postgres://dev:hunter2@localhost:99999/shop', 'postgres://dev:%zzhunter2@localhost/shop', 'postgres://localhost/shop;password=hunter2',
  'postgres://localhost/shop&password=hunter2', 'postgres://localhost/shop password=hunter2', 'postgres://dev%3Ahunter2@localhost/shop', 'postgres://localhost/shop%3Bhunter2',
  'host=localhost dbname=shop password=hunter2 oops', 'postgres://dev:hunter2@local host/shop', 'postgres://dev:hunter2@[::1/shop', 'secret+hunter2://x',
  'postgres://dev:hunter2@localhost/shop%00options', 'postgres://dev%1b[2J:hunter2@localhost/shop',
]) test(`badly formed, and not repeated: ${address}`, () => refused(read(address), /not written in a way/));

test('other databases are named', () => {
  refused(read('mysql://dev:hunter2@localhost/shop'), /is for mysql/);
  refused(read('prisma+postgres://localhost:51213/?api_key=hunter2'), /direct Postgres address/);
});

test('characters that rewrite the screen are not shown', () => {
  const { label } = accepted(read('postgres://dev%E2%80%AE@localhost/shop%E2%80%8B%C2%AD'));
  assert.equal(label, 'shop?? on localhost:5432, user dev?');
});

test('SQLite files', (t) => {
  const folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'find-db-')));
  t.after(() => rmSync(folder, { recursive: true }));
  mkdirSync(path.join(folder, 'prisma'));
  for (const f of ['app.db', 'my app.db', 'prisma/dev.db', 'two.db', 'prisma/two.db']) writeFileSync(path.join(folder, f), '');
  const at = (address: string): Read => readAddress(address, 'The address in .env', folder, {});
  const app = path.join(folder, 'app.db');
  for (const [address, file] of [
    ['file:./app.db', app], ['file:dev.db?connection_limit=1', path.join(folder, 'prisma/dev.db')], ['sqlite:app.db', app], ['sqlite://app.db?authToken=hunter2', app],
    ['sqlite:///app.db', app], ['sqlite+aiosqlite:///app.db', app], [`sqlite://${app}`, app], [`sqlite:///${app}`, app], [`file://${app}`, app],
    ['sqlite3:app.db', app], ['app.db', app], [app, app], ['file:my%20app.db', path.join(folder, 'my app.db')],
  ] as const) {
    const r = at(address);
    assert.ok('database' in r, `${address}: ${'refused' in r ? r.refused : ''}`);
    assert.deepEqual(r.database, { kind: 'sqlite', file });
    assert.equal(r.label, `SQLite file ${path.relative(folder, file)}`);
  }
  // A link is shown and handed on as the place it leads to.
  symlinkSync('prisma/dev.db', path.join(folder, 'link.db'));
  const linked = at('file:link.db');
  assert.ok('database' in linked);
  assert.deepEqual(linked, { database: { kind: 'sqlite', file: path.join(folder, 'prisma/dev.db') }, label: `SQLite file ${path.join('prisma', 'dev.db')}` });
  // Elsewhere this is an odd but ordinary file name. On Windows it is another computer.
  if (process.platform !== 'win32') {
    writeFileSync(path.join(folder, '\\\\server\\x.db'), '');
    for (const address of ['file:\\\\server\\x.db', 'sqlite://\\\\server\\x.db', 'sqlite:///\\\\server\\x.db']) refused(at(address), /isn't there/);
    refused(at('\\\\server\\x.db'), /not written/);
  }
  refused(at('file:two.db'), /fits two/);
  refused(at('file:hunter2.db'), /isn't there/);
  for (const address of ['hunter2.db', './hunter2', '/no/hunter2.sqlite3']) refused(at(address), /isn't there/);
  refused(at('sqlite:///prisma'), /is not a file, such as a folder/);
  refused(at('file://server/share/hunter2.db'), /isn't there/);
  for (const address of ['sqlite://', 'sqlite://:memory:', 'sqlite::memory:']) refused(at(address), /in memory/);
});

test('paths that Windows would look for on another computer', () => {
  for (const text of ['//evil.example/pipe/pg', '\\\\evil.example\\pipe\\pg', '/\\evil.example/pipe', '\\/evil.example/pipe', '/??/UNC/evil.example/x', '\\??\\UNC\\evil.example', '/tmp/..\\\\evil.example']) assert.ok(isNetworkPath(text), text);
  for (const text of ['/tmp', '/var/run/postgresql', './app.db', 'C:\\data\\app.db', 'C:/data/app.db']) assert.ok(!isNetworkPath(text), text);
  for (const address of ['postgres://u:hunter2@%2F%2Fevil.example%2Fpipe%2Fpg/x', 'postgres://u:hunter2@/x?host=%2F%5Cevil.example', 'host=//evil.example/pipe dbname=x password=hunter2']) refused(read(address), /can lead to another computer/);
  refused(read('postgres:///x', { PGHOST: '//evil.example/pipe' }), /can lead to another computer/);
});

test('a name that looks like a token is shortened', () => {
  const label = (user: string): string => accepted(read(`postgres://${user}@localhost/shop`)).label;
  for (const token of ['ghp_secret123', 'sk-live-abc', 'AKIAIOSFODNN7EXAMPLE', '9f86d081884c7d659a2feaa0c55ad015']) {
    assert.equal(label(token), `shop on localhost:5432, user ${token.slice(0, 4)}... (shortened)`);
  }
  for (const name of ['dev', 'my_app_development_2', 'production2024database', 'internationalisation_owner']) assert.equal(label(name), `shop on localhost:5432, user ${name}`);
  refused(read('postgres://u@ghp_hunter2/x'), /"ghp_\.\.\. \(shortened\)"/);
});
