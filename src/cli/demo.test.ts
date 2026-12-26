import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { test } from 'node:test';
import { NO_CTRL_C, OWN_CONSOLE, pressCtrlC } from '../../test/ctrl-c.ts';
import { endsWith, folderFor } from '../../test/leftovers.ts';
import { compare } from '../core/compare.ts';
import { createShop } from '../demo/index.ts';
import { sqlite } from '../readers/sqlite/driver.ts';
import { openSqlite } from '../readers/sqlite/index.ts';

test('one command, one order, and RowRipple shows the double email', { timeout: 40_000 }, async (t) => {
  // Its own temporary folder, so that anything left behind shows.
  const temp = folderFor(t);
  const child = endsWith(t, spawn(process.execPath, ['--input-type=module', '-e', 'await (await import(process.argv[1])).demo()', import.meta.resolve('./demo.ts')], { ...OWN_CONSOLE, env: { ...process.env, TMPDIR: temp, TEMP: temp } }));
  let out = '';
  let errors = '';
  child.stdout.on('data', (part) => { out += part; });
  child.stderr.on('data', (part) => { errors += part; });
  const until = async (what: string, ready: () => boolean | Promise<boolean>): Promise<void> => {
    for (const end = Date.now() + 15_000; !(await ready());) {
      assert.ok(Date.now() < end, `waited too long for ${what}\n${out}\n${errors}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };

  await until('the shop', () => out.includes('Press Ctrl+C'));
  const [shop, rowripple] = [...out.matchAll(/http:\S+/g)].map(([address]) => address) as [string, string];
  await fetch(`${shop}order`, { method: 'POST', headers: { origin: new URL(shop).origin }, body: 'token=x' });
  let page = '';
  await until('the result', async () => { page = await (await fetch(rowripple)).text(); return page.includes('5 rows changed in 4 tables'); });
  assert.match(page, /ada@example\.test[^]*ada@example\.test/);

  await t.test('Ctrl+C ends it and leaves nothing behind', { skip: NO_CTRL_C }, async () => {
    const ended = new Promise((resolve) => { child.once('exit', resolve); });
    pressCtrlC(child);
    assert.equal(await ended, 0);
    assert.equal(errors, '');
    assert.deepEqual(readdirSync(temp), []);
  });
});

test('the planted mistake is the only finding', async (t) => {
  const shop = createShop(sqlite());
  t.after(() => shop.close());
  const address = await shop.open('http://127.0.0.1:1/');
  const reader = await openSqlite({ kind: 'sqlite', file: shop.file });
  t.after(() => reader.close());
  const before = await reader.read();
  await fetch(`${address}order`, { method: 'POST', headers: { origin: new URL(address).origin }, body: 'token=x' });
  const { findings, notChecked } = compare(before, await reader.read());
  // The two emails are queued one after the other, so now and then their times differ by a millisecond.
  assert.equal(findings.length, 1);
  assert.match(findings[0]!.message, /^Look here: emails got 2 rows that differ only in id( and queued_at)?\. This may be intended\.$/);
  assert.deepEqual(notChecked, []);
});
