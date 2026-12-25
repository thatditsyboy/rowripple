import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import { test } from 'node:test';
import { shopResult, t } from '../../test/fixtures/shop.ts';
import type { Result } from '../core/result.ts';
import type { Session, SessionState } from '../session/index.ts';
import { headline, pageHtml } from './html.ts';
import { startPage } from './index.ts';

const state: SessionState = { startedAt: 0, tablesRead: 4, tablesNotChecked: 1, result: null, previous: null };
const show = (result: Partial<Result>): string => pageHtml({ ...state, result: { ...shopResult, ...result } }, null);

test('before a check it never claims that nothing changed', () => {
  const html = pageHtml(state, null);
  assert.match(html, /Ready since/); assert.match(html, /Reading 4 tables; 1 not checked/);
  assert.doesNotMatch(html, /No changes|nothing/i);
});

test('a result names rows, values and what was not checked', () => {
  const html = show({ views: [t('totals')], notes: ['a note'] });
  for (const part of ['4 rows changed in 3 tables', 'Not checked: 1', 'public.payouts', 'row-level security', '<td><bdi>12</bdi></td><td><bdi>11</bdi></td>', 'order_confirmed', 'public.totals', 'a note', 'Checked: 4 tables']) assert.ok(html.includes(part), part);
  assert.equal(headline({ ...shopResult, changes: [] }), 'No changes in the 4 tables checked. 1 not checked.');
});

test('missing, empty and absent values look different; long lists say that they are cut', () => {
  const change = { table: t('x'), kind: 'changed', key: null, before: { a: null, b: '' }, after: { b: 'z' }, changedColumns: ['a', 'b', 'constructor'] } as const;
  const html = show({ changes: [change] });
  for (const part of ['missing (NULL)', 'empty text', 'no such column', 'no primary key']) assert.ok(html.includes(part), part);
  assert.doesNotMatch(html, /function|native code/);
  assert.match(show({ changes: Array.from({ length: 1001 }, () => change) }), /Only the first 1,000 rows are shown/);
});

const ATTACK = '</bdi><script>alert(1)</script><img src=x onerror="alert(1)">\'`&\u202e\0';
test('text from the database never becomes markup, wherever it stands', () => {
  const table = t(ATTACK, ATTACK), row = { [ATTACK]: ATTACK };
  const html = pageHtml({ ...state, previous: shopResult, result: {
    ...shopResult, checked: [{ table, rowsBefore: 1, rowsAfter: 1 }], views: [table], notes: [ATTACK], notChecked: [{ table, code: 'failed', reason: ATTACK }],
    changes: [{ table, kind: 'added', key: row, before: null, after: row }, { table, kind: 'changed', key: null, before: row, after: { [ATTACK]: null }, changedColumns: [ATTACK] }],
  } }, ATTACK);
  assert.doesNotMatch(html, /<script|<img|\0/);
  assert.equal(html.match(/<bdi>/g)!.length, html.match(/<\/bdi>/g)!.length);
});

function fakeSession() {
  const calls: string[] = [];
  const session: Session = {
    state: () => state,
    checkNow: async () => { calls.push('check'); if (calls.length === 2) throw new Error('The database <is> gone.'); },
    startNext: async () => { calls.push('next'); },
  };
  return { calls, session };
}
const request = (address: string, options: http.RequestOptions = {}) => new Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
  http.request(address, { agent: false, ...options }, (res) => {
    let body = '';
    res.setEncoding('utf8').on('data', (d) => { body += d; }).on('end', () => resolve({ status: res.statusCode!, body, headers: res.headers }));
  }).on('error', reject).end();
});

test('the buttons work, an error is shown once, and the page allows no script', async () => {
  const { calls, session } = fakeSession();
  const page = await startPage(session);
  try {
    const { origin } = new URL(page.address);
    const press = (what: string) => request(page.address + what, { method: 'POST', headers: { origin } });
    const first = await request(page.address);
    assert.equal(first.status, 200);
    assert.match(String(first.headers['content-security-policy']), /^default-src 'none'; style-src 'sha256-[^']+'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'$/);
    assert.deepEqual([(await press('check')).status, (await press('check')).status], [303, 303]);
    assert.match((await request(page.address)).body, /The database &#60;is&#62; gone\./);
    assert.equal((await press('next')).headers.location, './');
    assert.doesNotMatch((await request(page.address)).body, /role="alert"/);
    assert.deepEqual(calls, ['check', 'check', 'next']);
  } finally { await page.close(); }
  await assert.rejects(request(page.address), /ECONNREFUSED/);
});

test('others are refused, and refused requests do nothing', async () => {
  const { calls, session } = fakeSession();
  const page = await startPage(session);
  try {
    const url = new URL(page.address), { origin, port } = url;
    const refused: [string, http.RequestOptions, number][] = [
      ['', { headers: { host: `evil.example:${port}` } }, 403], ['', { headers: { host: `localhost:${port}` } }, 403],
      ['', { headers: { origin: 'https://evil.example' } }, 403], ['check', { method: 'POST' }, 403],
      ['check', { method: 'POST', headers: { origin: 'null' } }, 403], ['next', { method: 'POST', headers: { origin: 'http://127.0.0.1:1' } }, 403],
      ['check', {}, 404], ['other', { method: 'POST', headers: { origin } }, 404], ['', { method: 'DELETE', headers: { origin } }, 404],
    ];
    for (const [path, options, status] of refused) assert.equal((await request(page.address + path, options)).status, status, `${path} ${JSON.stringify(options)}`);
    const wrong = `${origin}/${'x'.repeat(url.pathname.length - 2)}/`;
    for (const address of [origin, wrong, page.address.slice(0, -2)]) {
      const { status, body } = await request(address);
      assert.equal(status, 404); assert.doesNotMatch(body, /Ready/);
    }
    assert.equal((await request(`${wrong}check`, { method: 'POST', headers: { origin } })).status, 404);
    assert.deepEqual(calls, []);
    // Not reachable through this computer's address in the local network.
    const outside = Object.values(os.networkInterfaces()).flat().find((i) => i && !i.internal && i.family === 'IPv4');
    if (outside) await assert.rejects(request(page.address.replace('127.0.0.1', outside.address), { timeout: 2000 }), /ECONNREFUSED/);
  } finally { await page.close(); }
  const other = await startPage(session);
  assert.notEqual(new URL(other.address).pathname, new URL(page.address).pathname);
  await other.close();
});
