import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import sqlite from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createShop } from './index.ts';

const ROWRIPPLE = 'http://127.0.0.1:1/secret/';

async function openShop(t: TestContext): Promise<{ address: string; origin: string; file: string; count: (table: string) => number; stock: () => number }> {
  const shop = createShop(sqlite);
  t.after(() => shop.close());
  const address = await shop.open(ROWRIPPLE);
  const ask = (sql: string): number => {
    const db = new sqlite.DatabaseSync(shop.file, { readOnly: true });
    try { return (db.prepare(sql).get() as { n: number }).n; } finally { db.close(); }
  };
  return { file: shop.file, address, origin: new URL(address).origin, count: (table) => ask(`SELECT count(*) AS n FROM ${table}`), stock: () => ask('SELECT quantity AS n FROM stock') };
}

const tokenIn = (html: string): string => /name="token" value="([\w-]+)"/.exec(html)![1]!;
const order = (address: string, token: string, headers: Record<string, string> = { origin: new URL(address).origin }): Promise<Response> =>
  fetch(`${address}order`, { method: 'POST', headers, body: new URLSearchParams({ token }) });

test('one order adds an order, an item and the same email twice, and takes one from the stock', async (t) => {
  const shop = await openShop(t);
  const before = await (await fetch(shop.address)).text();
  assert.match(before, /Place order/);
  assert.doesNotMatch(before, /twice|two emails|mistake/i);
  const after = await order(shop.address, tokenIn(before));
  assert.match(after.url, /thanks\?order=1042$/);
  const html = await after.text();
  assert.ok(html.includes(`href="${ROWRIPPLE}"`));
  assert.match(html, /<details>\s*<summary>What happened here\?/);
  assert.deepEqual([shop.count('orders'), shop.count('order_items'), shop.count('emails'), shop.stock()], [2, 2, 3, 11]);
  assert.equal(shop.count('(SELECT DISTINCT order_id, to_address, template FROM emails WHERE order_id = 1042)'), 1);
});

test('an order waits while another program reads the database', async (t) => {
  const shop = await openShop(t);
  const token = tokenIn(await (await fetch(shop.address)).text());
  const reading = spawn(process.execPath, ['-e', `const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1], { readOnly: true }); db.exec('BEGIN; SELECT count(*) FROM orders');
    db.prepare('SELECT * FROM orders').all(); console.log('reading');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500); db.close();`, shop.file], { stdio: ['ignore', 'pipe', 'ignore'] });
  await once(reading.stdout, 'data');
  assert.match((await order(shop.address, token)).url, /thanks/);
});

test('a double click places one order', async (t) => {
  const shop = await openShop(t);
  const token = tokenIn(await (await fetch(shop.address)).text());
  const [a, b] = await Promise.all([order(shop.address, token), order(shop.address, token)]);
  assert.equal(a.url, b.url);
  assert.equal(shop.count('orders'), 2);
});

test('the last bell can be bought, and no more', async (t) => {
  const shop = await openShop(t);
  for (let i = 0; i < 14; i++) await order(shop.address, `t${i}`);
  assert.deepEqual([shop.stock(), shop.count('orders')], [0, 13]);
  assert.match(await (await fetch(shop.address)).text(), /<button disabled>Sold out/);
});

test('other websites and other names for this computer are refused', async (t) => {
  const shop = await openShop(t);
  for (const headers of [{ origin: 'http://evil.example' }, { origin: 'null' }, {}] as Record<string, string>[]) {
    assert.equal((await order(shop.address, 'x', headers)).status, 403);
  }
  const { port, pathname } = new URL(shop.address);
  const renamed = await new Promise<number | undefined>((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: pathname, headers: { host: `evil.example:${port}` } }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
  assert.equal(renamed, 403);
  for (const wrong of ['/', '/wrong/', `${pathname}x/y`]) assert.equal((await fetch(shop.origin + wrong)).status, 404, wrong);
  assert.equal(shop.count('orders'), 1);
});

test('the page runs no script and loads nothing from elsewhere', async (t) => {
  const shop = await openShop(t);
  const res = await fetch(shop.address);
  const policy = res.headers.get('content-security-policy')!;
  assert.match(policy, /default-src 'none'/);
  assert.match(policy, /frame-ancestors 'none'/);
  assert.doesNotMatch(policy, /script-src|unsafe|http/);
  assert.equal(res.headers.get('referrer-policy'), 'same-origin');
  const html = await res.text();
  assert.doesNotMatch(html, /<script|\ssrc=|@import/);
});

test('closing removes the folder', async () => {
  const shop = createShop(sqlite);
  await shop.open(ROWRIPPLE);
  assert.ok(existsSync(shop.file));
  await shop.close();
  assert.equal(existsSync(path.dirname(shop.file)), false);
});
