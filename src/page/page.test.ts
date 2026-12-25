import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import { shopResult, t } from '../../test/fixtures/shop.ts';
import type { Result } from '../core/result.ts';
import type { Action, Session, SessionState } from '../session/index.ts';
import { pageData } from './data.ts';
import { pageHtml } from './html.ts';
import { startPage } from './index.ts';
import { test } from '../../test/time-limit.ts';

const state: SessionState = { phase: 'ready', watching: 'signal', reading: false, start: { at: 0, tables: 4, notChecked: shopResult.notChecked }, action: null, previous: null, muted: [], error: null };
const asAction = (result: Partial<Result> = {}, more: Partial<Action> = {}): Action => {
  const full = { ...shopResult, ...result };
  return { result: full, later: full.changes.map(() => null), background: full.changes.map(() => false), newsAt: 1000, ...more };
};
const page = (part: Partial<SessionState>): string => pageHtml(pageData({ ...state, ...part }));
const show = (result: Partial<Result>, more: Partial<Action> = {}): string => page({ action: asAction(result, more) });

test('before a reading it never claims that nothing changed', () => {
  const early = page({ phase: 'getting-ready', start: null });
  assert.match(early, /Getting ready\. Don&#39;t click in your app yet\./); assert.doesNotMatch(early, /<button/);
  for (const html of [early, page({}), page({ watching: 'off' }), page({ watching: 'lost' })]) assert.doesNotMatch(html, /No changes|nothing/i);
  assert.match(page({}), /Ready\. Click something in your app\.[^]*No activity noticed yet\. Watching 4 tables\. 1 not checked\./);
  assert.match(page({ watching: 'off' }), /press &#34;Check now&#34; after your click/);
});

test('a result names rows, values, both times and what was not checked', () => {
  const html = show({ views: [t('totals')], notes: ['a note'] });
  for (const part of ['4 rows changed in 3 tables.', 'Not checked: 1', 'public.payouts', 'row-level security', '<td><bdi>12</bdi></td><td><bdi>11</bdi></td>', 'order_confirmed', 'public.totals', 'a note', 'Checked: 4 tables']) assert.ok(html.includes(part), part);
  assert.match(html, /Between \d\d:\d\d:\d\d and \d\d:\d\d:\d\d\./);
  assert.equal(pageData({ ...state, action: asAction({ changes: [] }) }).said.replace(/ Read at.*/, ''), 'No changes in the 4 tables checked. 1 not checked.');
});

test('late rows say so; tables that were already changing are counted apart and folded', () => {
  const data = pageData({ ...state, action: asAction({}, { later: [null, 4200, null, null], background: [false, false, true, true] }) });
  assert.match(data.said, /^2 rows changed in 2 tables\. Read at/);
  assert.equal(data.action!.background!.headline, 'Already changing before your click: 2 rows in 1 table.');
  const html = pageHtml(data);
  assert.match(html, /arrived 4 s later/);
  assert.match(html, /<details[^>]*><summary>Already changing before your click: 2 rows in 1 table\.<\/summary>[^]*order_confirmed/);
  const only = pageData({ ...state, action: asAction({}, { background: [true, true, true, true] }) });
  assert.match(only.said, /^No changes in the other 1 table checked\. 1 not checked\./);
});

test('findings stand above the rows; those about background tables stay with them', () => {
  const [finding] = shopResult.findings;
  const html = show({});
  const [at, rows] = [html.indexOf(finding!.message), html.indexOf('data-key="table')];
  assert.ok(at > 0 && rows > 0 && at < rows, `${at} ${rows}`);
  const folded = pageData({ ...state, action: asAction({}, { background: [false, false, true, true] }) }).action!;
  assert.deepEqual([folded.findings, folded.background!.findings], [[], [finding!.message]]);
  assert.doesNotMatch(show({ findings: [] }), /Worth a look/);
});

test('screen readers are told about news only', () => {
  const said = (action: Action | null, more: Partial<SessionState> = {}) => pageData({ ...state, action, ...more }).said;
  const first = asAction();
  assert.equal(said(asAction({ to: 99_000 })), said(first), 'a later reading with the same rows is not news');
  assert.equal(said(first, { reading: true, watching: 'lost' }), said(first));
  assert.notEqual(said(asAction({}, { newsAt: 60_000 })), said(first));
  assert.equal(said(asAction({ changes: [] }, { newsAt: null })), said(null), 'activity without a change is not news');
  assert.equal(page({}).match(/role="status"/g)!.length, 1);
});

test('trouble is explained, with what to do', () => {
  assert.match(page({ watching: 'lost', error: 'It is <down>.' }), /lost its connection[^]*Check now[^]*It is &#60;down&#62;\./);
  assert.doesNotMatch(page({}), /class="trouble"/);
});

test('missing, empty and absent values look different; long lists say that they are cut', () => {
  const change = { table: t('x'), kind: 'changed', key: null, before: { a: null, b: '' }, after: { b: 'z' }, changedColumns: ['a', 'b', 'constructor'] } as const;
  const html = show({ changes: [change] });
  for (const part of ['missing (NULL)', 'empty text', 'no such column', 'no primary key']) assert.ok(html.includes(part), part);
  assert.doesNotMatch(html, /native code/);
  const many = Array.from({ length: 1001 }, () => change);
  const cut = pageData({ ...state, action: asAction({ changes: [...many, { ...change, table: t('own') }] }, { background: [...many.map(() => true), false] }) }).action!;
  assert.equal(cut.cut, 'Only 1,000 of 1,002 changed rows are shown.');
  assert.equal(cut.tables[0]!.table.name, 'public.own', 'a noisy table pushed out the user\'s own row');
});

const ATTACK = '</bdi></script><script>alert(1)</script><img src=x onerror="alert(1)">\'`&\u202e\0';
test('text from the database never becomes markup, wherever it stands', () => {
  const table = t(ATTACK, ATTACK), row = { [ATTACK]: ATTACK };
  const action = asAction({
    checked: [{ table, rowsBefore: 1, rowsAfter: 1 }], views: [table], notes: [ATTACK], notChecked: [{ table, code: 'muted', reason: ATTACK }, { table, code: 'muted', reason: 'muted by you' }],
    findings: [{ rule: 'same-row-added-twice', table, changes: [0, 1], message: ATTACK }],
    changes: [{ table, kind: 'added', key: row, before: null, after: row }, { table, kind: 'changed', key: null, before: row, after: { [ATTACK]: null }, changedColumns: [ATTACK] }],
  }, { background: [false, true] });
  const html = page({ action, previous: action, error: ATTACK });
  assert.equal(html.match(/<script/g)!.length, 1); assert.equal(html.match(/<\/script/g)!.length, 1);
  assert.doesNotMatch(html, /<img|\0/);
  assert.equal(html.match(/<bdi>/g)!.length, html.match(/<\/bdi>/g)!.length);
});

function fakeSession() {
  const calls: string[] = [];
  let current = state;
  let tell = (): void => {};
  const session: Session = {
    ready: Promise.resolve(), state: () => current,
    onChange: (listener) => { tell = listener; return () => { calls.push('left'); }; },
    checkNow: async () => { calls.push('check'); throw new Error('no'); },
    startNext: async () => { calls.push('next'); },
    mute: async (table, on) => { calls.push(`${on ? 'mute' : 'unmute'} ${table}`); return true; },
    close: () => {},
  };
  return { calls, session, set(part: Partial<SessionState>) { current = { ...current, ...part }; tell(); } };
}
const request = (address: string, options: http.RequestOptions = {}, body = '') => new Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
  http.request(address, { agent: false, ...options }, (res) => {
    let text = '';
    res.setEncoding('utf8').on('data', (d) => { text += d; }).on('end', () => resolve({ status: res.statusCode!, body: text, headers: res.headers }));
  }).on('error', reject).end(body);
});

test('the buttons work, a failed step does not break the page, and only our own script may run', async () => {
  const { calls, session } = fakeSession();
  const page = await startPage(session);
  try {
    const { origin } = new URL(page.address);
    const press = (what: string, body = '') => request(page.address + what, { method: 'POST', headers: { origin } }, body);
    const first = await request(page.address);
    assert.equal(first.status, 200);
    const policy = String(first.headers['content-security-policy']);
    const sha = (tag: string) => createHash('sha256').update(new RegExp(`<${tag}>([^]*?)</${tag}>`).exec(first.body)![1]!).digest('base64');
    assert.equal(policy, `default-src 'none'; style-src 'sha256-${sha('style')}'; script-src 'sha256-${sha('script')}'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`);
    const check = await press('check');
    assert.deepEqual([check.status, check.headers.location], [303, './']);
    for (const what of ['next', 'mute', 'unmute']) assert.equal((await press(what, new URLSearchParams({ table: '["a","b&c"]' }).toString())).status, 303);
    assert.equal((await press('mute', `table=${'x'.repeat(20_000)}`)).status, 413);
    assert.deepEqual(calls, ['check', 'next', 'mute ["a","b&c"]', 'unmute ["a","b&c"]']);
  } finally { await page.close(); }
  await assert.rejects(request(page.address), /ECONNREFUSED/);
});

test('a link back to the app, if there is one', async () => {
  const page = await startPage(fakeSession().session);
  try {
    assert.doesNotMatch((await request(page.address)).body, /<a /);
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'nothing']) assert.throws(() => page.linkTo('x', bad), bad);
    page.linkTo('the <shop>', 'http://127.0.0.1:1/a"b/');
    assert.match((await request(page.address)).body, /<a href="http:\/\/127\.0\.0\.1:1\/a&#34;b\/" target="_blank" rel="noopener noreferrer">Back to the &#60;shop&#62;<\/a>/);
  } finally { await page.close(); }
});

test('an open page receives only the parts that changed, until it leaves', async () => {
  const { calls, session, set } = fakeSession();
  const page = await startPage(session);
  const received: Record<string, string>[] = [];
  try {
    const browser = http.get(`${page.address}events`, { agent: false }, (res) => {
      assert.match(String(res.headers['content-type']), /^text\/event-stream/);
      res.setEncoding('utf8').on('data', (d: string) => { for (const m of d.split('\n\n').filter(Boolean)) received.push(JSON.parse(m.replace('data: ', ''))); }).on('error', () => {});
    });
    browser.on('error', () => {});
    const until = async (n: number) => { for (let i = 0; i < 200 && received.length < n; i++) await new Promise((r) => setTimeout(r, 10)); assert.equal(received.length, n); };
    await until(1);
    assert.deepEqual(Object.keys(received[0]!), ['said', 'activity', 'trouble', 'buttons', 'action', 'previous']);
    set({ reading: true }); set({ reading: false, action: asAction({ notes: ['line\n\nbreak'] }) });
    await until(2);
    assert.deepEqual(Object.keys(received[1]!), ['said', 'activity', 'action']);
    assert.match(received[1]!['said']!, /4 rows changed in 3 tables/);
    set({});
    set({ reading: true });
    await until(3);
    assert.deepEqual(Object.keys(received[2]!), ['activity']);
    browser.destroy();
    for (let i = 0; i < 200 && calls.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(calls, ['left']);
  } finally { await page.close(); }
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
      ['events', { headers: { host: `evil.example:${port}` } }, 403], ['events', { headers: { origin: 'https://evil.example' } }, 403], ['mute', { method: 'POST' }, 403],
      ['check', {}, 404], ['events', { method: 'POST', headers: { origin } }, 404], ['other', { method: 'POST', headers: { origin } }, 404], ['', { method: 'DELETE', headers: { origin } }, 404],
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
