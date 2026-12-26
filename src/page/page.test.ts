import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import { shopResult, t } from '../../test/fixtures/shop.ts';
import type { Action, Session, SessionState } from '../session/index.ts';
import { compare } from '../core/compare.ts';
import type { Change, Link, Reading, Result } from '../core/result.ts';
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
  assert.match(early, /Getting ready\. Don&#39;t click in your app yet\.[^]*What you click now may not show/); assert.doesNotMatch(early, /<button/);
  for (const html of [early, page({}), page({ watching: 'off' }), page({ watching: 'lost' })]) assert.doesNotMatch(html, /No changes|nothing/i);
  assert.match(page({}), /Ready\. Click something in your app\./);
  for (const part of ['No activity noticed yet. Watching 4 tables.', '1 table can&#39;t be checked: payouts.', 'appear here by themselves']) assert.ok(page({}).includes(part), part);
  assert.doesNotMatch(page({}), /Start next action/, 'there is no action to finish yet');
  assert.match(page({ watching: 'off' }), /press &#34;Check now&#34; after your click/);
});

test('a result names rows, values, both times and what was not checked', () => {
  const html = show({ views: [t('totals')], notes: ['a note'] });
  for (const part of ['4 rows changed in 3 tables.', '1 table not checked: payouts.', 'Not checked: 1', 'row-level security', '<bdi>12</bdi></del> → <ins><span class="sr">after </span><bdi>11</bdi>', '<td class="val"><bdi>12</bdi></td><td class="val"><bdi>11</bdi></td>', 'order_confirmed', 'totals', 'a note', 'Checked: 4 tables']) assert.ok(html.includes(part), part);
  assert.match(html, /Compared two readings of the database, taken at \d\d:\d\d:\d\d and \d\d:\d\d:\d\d\./);
  assert.equal(pageData({ ...state, action: asAction({ changes: [] }) }).said, 'No rows changed in the 4 tables checked.');
  assert.ok(show({ notChecked: [] }).includes('Every table was checked.'));
  assert.match(show({}), />Ignore this table</);
  const jobs = { action: asAction({ notChecked: [{ table: t('jobs'), code: 'muted', reason: 'you chose to stop checking it' }] }) };
  assert.match(page({ ...jobs, muted: [t('jobs')] }), /jobs<\/bdi><\/span>: you chose to stop checking it <form method="post" action="unmute">/);
  assert.doesNotMatch(page(jobs), /action="unmute"/, 'it is already checked again from the next action');
  assert.ok(show({ notChecked: Array.from({ length: 5 }, (_, i) => ({ table: t(`n${i}`), code: 'locked', reason: 'locked' })) }).includes('5 tables not checked: n0, n1, n2 and 2 more tables.'));
});

test('if nothing could be checked, it says so and why, and never "no changes"', () => {
  const locked = (name: string, reason = 'another program kept it locked') => ({ table: t(name), code: 'locked', reason }) as const;
  const blind = (notChecked: Result['notChecked'], newsAt: number | null = null) => page({ action: asAction({ checked: [], changes: [], findings: [], notChecked }, { newsAt }) });
  for (const html of [blind([locked('orders')]), blind([locked('orders')], 1000), page({ start: { at: 0, tables: 0, notChecked: [locked('orders')] } })]) {
    assert.match(html, /<bdi>Nothing could be checked\.<\/bdi>[^]*Reason: another program kept it locked \(orders\)\./);
    assert.doesNotMatch(html, /No changes|Ready\.|appear here by themselves/);
  }
  assert.match(blind([locked('a'), locked('b', 'too large')]), /Each table has its own reason: a and b\./);
  assert.match(page({ previous: asAction({ checked: [], changes: [], notChecked: [locked('a')] }) }), /Previous action: Nothing could be checked\./);
  assert.equal(pageData({ ...state, action: asAction({ checked: [], changes: [], notChecked: [] }) }).said, 'This database has no tables to check.');
});

test('a column that is new or gone was not compared, and is not called unchanged', () => {
  const change: Change = { table: t('x'), kind: 'changed', key: { id: '1' }, before: { id: '1', v: 'a', old: 'WAS' }, after: { id: '1', v: 'b', fresh: 'NOW' }, changedColumns: ['v'] };
  const html = show({ changes: [change], findings: [] });
  const [, same, isNew, isGone] = /Not changed in this row:([^]*?)Not compared, because the column is new:([^]*?)Not compared, because the column is gone:([^]*?)<\/details>/.exec(html)!;
  assert.match(same!, />id</); assert.doesNotMatch(same!, /fresh|old|NOW|WAS/);
  assert.match(isNew!, /fresh[^]*NOW/); assert.match(isGone!, /old[^]*WAS/);
  assert.doesNotMatch(show({}), /Not compared/);
});

test('rows that arrive long after the first ones bring up the forgotten button, and others do not', () => {
  const late = (later: (number | null)[], background = [false, false, false, false]) => page({ action: asAction({}, { later, background }) });
  const html = late([null, null, 27_400, 31_000]);
  assert.match(html, /<div class="box second"[^>]*><p>2 rows arrived 27 s or more after the first\. Was that a second click\?[^<]*Press &#34;Start next action&#34; before each click[^<]*<\/p><form method="post" action="next">/);
  assert.doesNotMatch(html, /Before each new click, press/, 'one hint is enough');
  for (const quiet of [late([null, null, 4000, 9900]), late([null, null, null, 60_000], [false, false, false, true])]) {
    assert.doesNotMatch(quiet, /class="box second"/);
    assert.match(quiet, /Before each new click, press &#34;Start next action&#34;\./);
  }
});

test('an action that was started before anything happened is not shown as a previous one', () => {
  const nothing = { changes: [], findings: [] };
  assert.doesNotMatch(page({ previous: asAction(nothing) }), /Previous action/);
  assert.match(page({ previous: asAction() }), /Previous action: 4 rows changed/);
  assert.match(page({ previous: asAction({ ...nothing, notes: ['The columns of a changed between the readings: added b.'] }) }), /Previous action: No rows changed/);
});

test('a folded row says how many columns it hides', () => {
  const wide = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [i === 0 ? 'id' : `c${i}`, `${i}`]));
  assert.match(show({ changes: [add('a', wide)], findings: [] }), /<span class="rest">11 more columns<\/span><\/span><span class="cells">/);
  assert.match(show({ changes: [{ table: t('a'), kind: 'changed', key: { id: '0' }, before: wide, after: { ...wide, c1: 'x' }, changedColumns: ['c1'] }], findings: [] }), />14 more columns</);
  assert.doesNotMatch(show({ changes: [add('a', { id: '1', x: 'y' })], findings: [] }), /more column/);
});

test('times inside rows are explained only where there are some', () => {
  const at = (value: string) => show({ changes: [add('a', { id: '1', x: value })], findings: [] });
  for (const time of ['2026-12-25 12:05:45.99', '2026-12-25T12:05:45Z', '2026-12-25 12:05:45+05:30']) assert.match(at(time), /often in UTC/, time);
  for (const other of ['2026-12-25', '12:05', 'on 2026-12-25 12:05']) assert.doesNotMatch(at(other), /UTC/, other);
});

test('while the connection is lost it does not promise that rows appear by themselves', () => {
  assert.match(page({}), /appear here by themselves/);
  assert.doesNotMatch(page({ watching: 'lost' }), /appear here by themselves/);
  assert.doesNotMatch(page({ watching: 'crowded' }), /appear here by themselves/);
  assert.match(page({ watching: 'crowded' }), /about to run out of free connections[^]*Check now&#34; may not work, unless you started/);
  for (const watching of ['lost', 'crowded'] as const) {
    assert.match(page({ watching }), /Not watching right now\./);
    assert.doesNotMatch(page({ watching }), /Ready\.|No activity|Watching 4/);
  }
});

test('an answer without changes, and a click that came too early, are said', () => {
  assert.match(page({ action: asAction({ changes: [], findings: [] }, { newsAt: null }) }), /No row in the checked tables changed up to \d\d:\d\d:\d\d, so a click before that has changed nothing in them\./);
  assert.match(page({ isEarly: true }), /Something was saved while RowRipple was getting ready\. That is not shown/);
  assert.doesNotMatch(page({}), /Something was saved/);
});

test('the page names the database, as text', () => {
  assert.doesNotMatch(page({}), /id="database"/);
  assert.match(pageHtml(pageData(state, null, 'shop<b>')), /<span id="database"><bdi>shop&#60;b&#62;<\/bdi>/);
});

test('late rows say so; tables that were already changing are counted apart and folded', () => {
  const data = pageData({ ...state, action: asAction({}, { later: [null, 4200, null, null], background: [false, false, true, true] }) });
  assert.match(data.said, /^2 rows changed in 2 tables\.$/);
  assert.equal(data.action!.background!.headline, 'Already changing before your click: 2 rows in 1 table.');
  const html = pageHtml(data);
  assert.match(html, /arrived 4 s later/);
  assert.match(show({}, { later: [null, 200, null, null] }), /arrived 1 s later/);
  assert.match(html, /<details[^>]*id="background"[^>]*><summary>Already changing before your click: 2 rows in 1 table\.<\/summary>[^]*order_confirmed/);
  const only = pageData({ ...state, action: asAction({}, { background: [true, true, true, true] }) });
  assert.equal(only.said, '4 rows changed in orders, stock and emails, which were already changing before your click.');
  assert.match(pageHtml(only), /Show these rows\.<[^]*<details[^>]*id="background"[^>]* open>/, 'the only rows there are should not be folded');
  const noisy = (tables: string[]) => pageData({ ...state, action: asAction({ changes: tables.map((name) => ({ ...shopResult.changes[0]!, table: t(name) })) }, { background: tables.map(() => true) }) }).said;
  assert.equal(noisy(['orders']), '1 row changed in orders, which was already changing before your click.');
  assert.equal(noisy(['a', 'b', 'c', 'd', 'e', 'e']), '6 rows changed in a, b, c and 2 more tables, which were already changing before your click.');
  assert.ok(noisy(['x'.repeat(5000)]).length < 200);
});

test('findings stand above the rows; those about background tables stay with them', () => {
  const [finding] = shopResult.findings;
  const html = show({});
  const [at, rows] = [html.indexOf('emails got 2 rows that differ only in id'), html.indexOf('What was touched')];
  assert.ok(at > 0 && rows > 0 && at < rows, `${at} ${rows}`);
  const folded = pageData({ ...state, action: asAction({}, { background: [false, false, true, true] }) }).action!;
  assert.deepEqual([folded.findings, folded.background!.findings], [[], [{ message: finding!.message, table: { id: '["public","emails"]', name: 'emails' } }]]);
  assert.doesNotMatch(show({ findings: [] }), /Look here|look here/);
});

test('screen readers are told about news only', () => {
  const said = (action: Action | null, more: Partial<SessionState> = {}) => /<span id="said"[^>]*><bdi>(.*?)<\/span><\/h1>/.exec(page({ action, ...more }))![1];
  const first = asAction();
  assert.equal(said(asAction({ to: 99_000 })), said(first), 'a later reading with the same rows is not news');
  assert.equal(said(first, { reading: true, watching: 'lost' }), said(first));
  assert.notEqual(said(asAction({}, { newsAt: 60_000 })), said(first));
  assert.equal(said(asAction({ changes: [] }, { newsAt: null })), said(null), 'activity without a change is not news');
  assert.equal(page({}).match(/role="status"/g)!.length, 1);
});

test('trouble is explained, with what to do', () => {
  assert.match(page({ watching: 'lost', error: 'It is <down>.' }), /lost its connection[^]*Check now[^]*It is &#60;down&#62;\./);
  assert.doesNotMatch(page({}), /class="box trouble"/);
});

test('without a result to trust it gives the reason, and never sounds like "nothing changed"', () => {
  const html = page({ error: 'RowRipple found a mistake in its own result, so it is not shown.' });
  for (const part of ['There is no result to show.', 'found a mistake in its own result', 'Watching 4 tables.', 'Check now', 'Start next action']) assert.ok(html.includes(part), part);
  assert.doesNotMatch(html, /No activity|No rows changed|Every table|be checked|Click something/);
});

test('a finished action without a result says why, where the action before would stand', () => {
  const html = page({ previousError: 'RowRipple could not <compare>.' });
  assert.match(html, /<div id="previous"><p class="box trouble"[^>]*>Previous action: RowRipple could not &#60;compare&#62;\.<\/p><\/div>/);
  assert.match(html, /Ready\. Click something in your app\./);
  assert.doesNotMatch(page({}), /Previous action/);
});

test('missing, empty and absent values look different; long lists say that they are cut', () => {
  const change = { table: t('x'), kind: 'changed', key: null, before: { a: null, b: '' }, after: { b: 'z' }, changedColumns: ['a', 'b', 'constructor'] } as const;
  const html = show({ changes: [change] });
  for (const part of ['missing (NULL)', 'empty text', 'no such column', 'no primary key']) assert.ok(html.includes(part), part);
  assert.doesNotMatch(html, /native code/);
  const many = Array.from({ length: 5000 }, () => change);
  const cut = pageData({ ...state, action: asAction({ changes: [...many, { ...change, table: t('own') }] }, { background: [...many.map(() => true), false] }) }).action!;
  assert.equal(cut.cut, 'This page lists 201 of the 5,001 changed rows, some from every table.');
  assert.equal(cut.tables[0]!.table.name, 'own', 'a noisy table pushed out the user\'s own row');
  assert.ok(show({ changes: many }).includes('Only 200 of 5,000 rows are listed here.'));
  const wide = pageData({ ...state, action: asAction({ changes: Array.from({ length: 6000 }, (_, i) => ({ ...change, table: t(`t${i % 1500}`) })) }) }).action!;
  assert.deepEqual([wide.tables.length, wide.tables.every((x) => x.rows.length === 1 && x.counts.changed === 4)], [1500, true], 'every table shows a row');
  const both = pageData({ ...state, action: asAction({ changes: Array.from({ length: 2000 }, (_, i) => ({ ...change, table: t(`t${i % 10}`) })) }, { background: Array.from({ length: 2000 }, (_, i) => i % 10 === 9) }) }).action!;
  assert.deepEqual([both.tables.reduce((n, x) => n + x.rows.length, 0), both.background!.tables[0]!.rows.length], [1000, 1], 'background rows only get the room that is left');
});

const add = (table: string, row: Record<string, string | null>, kind: 'added' | 'changed' = 'added'): Change =>
  (kind === 'added' ? { table: t(table), kind, key: { id: row['id'] ?? null }, before: null, after: row } : { table: t(table), kind, key: { id: row['id'] ?? null }, before: row, after: row, changedColumns: ['id'] });
const link = (from: string, column: string, to: string): Link => ({ from: t(from), fromColumns: [column], to: t(to), toColumns: ['id'] });
const order = (changes: Change[], links: Link[]) => pageData({ ...state, action: asAction({ changes, links, findings: [] }) }).action!.tables.map(({ table, relations }) =>
  [table.name, relations.map((r) => [r.before, r.tables.map((x) => `${x.table.name}${x.remark && ` ${x.remark}`}`).join(', '), r.after].filter(Boolean).join(' ')).join('; ')]);

test('the row that most others point to comes first, tables without a link last', () => {
  const changes = [add('caches', { id: '1' }, 'changed'), add('emails', { id: '4', user_id: '3' }), add('lines', { id: '1', order_id: '9', user_id: null }), add('lines', { id: '2', order_id: '9' }),
    add('orders', { id: '9', user_id: '3', address_id: '7' }), add('prices', { id: '1', line_id: '2' }), add('addresses', { id: '7' }), add('payments', { id: '1', order_id: '9' }), add('sessions', { id: '1' }, 'changed')];
  const links = [link('emails', 'user_id', 'users'), link('orders', 'user_id', 'users'), link('lines', 'user_id', 'users'), link('lines', 'order_id', 'orders'), link('prices', 'line_id', 'lines'), link('orders', 'address_id', 'addresses'), link('payments', 'order_id', 'orders')];
  const expected = [['orders', 'refers to addresses; 2 tables below refer to it'], ['lines', 'refers to orders'], ['addresses', 'orders refers to it'], ['payments', 'refers to orders'],
    ['emails', 'same row in users as orders'], ['prices', 'refers to lines'], ['caches', ''], ['sessions', '']];
  assert.deepEqual(order(changes, links), expected);
  // Only links between these very rows count, not links between their tables.
  assert.deepEqual(order([add('lines', { id: '1', order_id: '8' }), add('orders', { id: '9' })], links), [['lines', 'can refer to orders (but to none of its rows listed here)'], ['orders', '']]);
  assert.deepEqual(order(changes, []).map(([name]) => name), ['caches', 'emails', 'lines', 'orders', 'prices', 'addresses', 'payments', 'sessions']);
  // A new row counts more than an old one that more tables point to, such as the customer.
  const customer = [add('users', { id: '3' }, 'changed'), add('emails', { id: '4', user_id: '3' }), add('orders', { id: '9', user_id: '3' }), add('payments', { id: '1', order_id: '9' })];
  assert.equal(order(customer, links)[0]![0], 'orders');
  // A table that points to itself, and a circle.
  assert.deepEqual(order([add('a', { id: '1', a_id: '1', b_id: '1' }), add('b', { id: '1', a_id: '1' })], [link('a', 'a_id', 'a'), link('a', 'b_id', 'b'), link('b', 'a_id', 'a')]), [['a', 'refers to a, b; 1 table below refers to it'], ['b', 'refers to a']]);
});

test('every declared link between the changed tables is shown, also between equals and to the background', () => {
  const changes = [add('orders', { id: '9', bill_id: '7', ship_id: '7', parent_id: '9' }), add('lines', { id: '1', order_id: '9', stock_id: '5' }), add('prices', { id: '1', order_id: '9', line_id: '1' }), add('stock', { id: '5' }), add('addresses', { id: '7' })];
  const links = [link('lines', 'order_id', 'orders'), link('lines', 'stock_id', 'stock'), link('prices', 'order_id', 'orders'), link('prices', 'line_id', 'lines'),
    link('orders', 'bill_id', 'addresses'), link('orders', 'ship_id', 'addresses'), link('orders', 'parent_id', 'orders'), link('stock', 'order_id', 'orders'), link('lines', 'x', 'unchanged')];
  const texts = Object.fromEntries(order(changes, links));
  assert.equal(texts['prices'], 'refers to orders, lines');
  assert.equal(texts['lines'], 'refers to orders, stock');
  assert.equal(texts['orders'], 'refers to addresses (2 links), orders; 2 tables below refer to it');
  assert.match(texts['stock']!, /can refer to orders \(but to none of its rows listed here\)$/);
  assert.doesNotMatch(JSON.stringify(texts), /unchanged/);
  const html = page({ action: asAction({ changes, links, findings: [] }, { background: [false, false, false, true, false] }) });
  const to = /refers to <a[^>]*>[^]*?orders<\/bdi><\/span><\/a>, <a href="#(background-[\w-]+)"/.exec(html)!;
  assert.ok(html.includes(`id="${to[1]}"`), 'the link leads into the background group');
});

test('a folded row shows columns that differ or say something, and names the empty ones when opened', () => {
  const row = (id: string, more: Record<string, string | null>) => add('x', { id, zero: '0', none: null, blank: '', long: 'y'.repeat(300), same: 'EUR', ...more });
  const [table] = pageData({ ...state, action: asAction({ changes: [row('1', { a: '1', b: 'p' }), row('2', { a: '2', b: 'p' })], findings: [] }) }).action!.tables;
  assert.deepEqual(table!.rows[0]!.columns, ['a', 'same', 'b', 'long']);
  const html = show({ changes: [row('1', {})], findings: [] });
  assert.match(html, /Missing \(NULL\): <bdi>none<\/bdi><\/p><p class="dim">Empty text: <bdi>blank<\/bdi>/);
  assert.match(html, /all 300 characters/);
  const x = 'x'.repeat(500);
  assert.match(show({ changes: [{ table: t('x'), kind: 'changed', key: null, before: { a: `${x}old` }, after: { a: `${x}new` }, changedColumns: ['a'] }] }), /xold<\/bdi><\/del>[^]*xnew<\/bdi><\/ins>/);
});

test('rows of a finding are marked and never folded away', () => {
  const changes = Array.from({ length: 20 }, (_, i) => add('emails', { id: `${i}`, to: `${i % 19}` }));
  const html = show({ changes, findings: [{ rule: 'same-row-added-twice', table: t('emails'), changes: [0, 19], message: 'Look here: emails got 2 rows.' }] });
  const shown = html.slice(html.indexOf('Every changed row'), html.indexOf('Show 12 more rows'));
  assert.equal(shown.match(/look here/g)!.length, 2);
  // Column names are repeated where the reader has lost sight of them.
  assert.deepEqual([...html.matchAll(/<details class="row added( again)?"/g)].flatMap((m, i) => (m[1] ? [] : [i])), [0, 8]);
  assert.match(html, /<b>Look here:<\/b> <a href="#current-[\w-]+"><bdi>emails got 2 rows\.<\/bdi>/);
});

test('notes about columns that were not compared stand beside the headline, also when nothing changed', () => {
  const reading = (columns: string[], types: string[], key: string[] = ['id']): Reading => ({ database: 'postgres', at: 1, notChecked: [], links: [], views: [], notes: ['Something else.'],
    tables: [{ table: t('a'), columns, types, key, rows: [columns.map(() => '1')] }] });
  const start = reading(['id', 'x'], ['int', 'int']);
  for (const [now, about] of [[reading(['id', 'x', 'y'], ['int', 'int', 'int']), 'added y'], [reading(['id', 'x'], ['int', 'text']), 'type of x'], [reading(['id', 'x'], ['int', 'int'], ['x']), 'primary key of'], [{ ...start, tables: [] }, 'no longer listed'], [reading(['k', 'z'], ['int', 'int'], ['k']), 'no column in common']] as const) {
    const action = { ...asAction(), result: compare(start, now) };
    const html = page({ action: { ...action, later: action.result.changes.map(() => null), background: action.result.changes.map(() => false) } });
    const beside = html.slice(html.indexOf('id="limits"'), html.indexOf('id="action"'));
    assert.ok(beside.includes(about), about);
    assert.ok(!beside.includes('Something else.') && html.includes('Something else.'));
  }
});

const ATTACK = '</bdi></script><script>alert(1)</script><img src=x onerror="alert(1)">\'`&\u202e\0';
test('text from the database never becomes markup, wherever it stands', () => {
  const table = t(ATTACK, ATTACK), row = { [ATTACK]: ATTACK };
  const action = asAction({
    checked: [{ table, rowsBefore: 1, rowsAfter: 1 }], views: [table], notes: [ATTACK], notChecked: [{ table, code: 'muted', reason: ATTACK }, { table, code: 'muted', reason: 'you chose to stop checking it' }],
    findings: [{ rule: 'same-row-added-twice', table, changes: [0, 1], message: ATTACK }],
    changes: [{ table, kind: 'added', key: row, before: null, after: row }, { table, kind: 'changed', key: null, before: row, after: { [ATTACK]: null }, changedColumns: [ATTACK] }],
  }, { background: [false, true] });
  const html = page({ action, previous: action, muted: [table], error: ATTACK });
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
    treatAsNormal: async (table) => { calls.push(`normal ${table}`); return true; },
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
    for (const what of ['next', 'mute', 'unmute', 'normal']) assert.equal((await press(what, new URLSearchParams({ table: '["a","b&c"]' }).toString())).status, 303);
    assert.equal((await press('mute', `table=${'x'.repeat(20_000)}`)).status, 413);
    assert.deepEqual(calls, ['check', 'next', 'mute ["a","b&c"]', 'unmute ["a","b&c"]', 'normal ["a","b&c"]']);
  } finally { await page.close(); }
  await assert.rejects(request(page.address), /ECONNREFUSED/);
});

test('a report is saved from the live page, with its own strict headers', async () => {
  const { session, set } = fakeSession();
  const page = await startPage(session);
  try {
    const headers = { origin: new URL(page.address).origin };
    assert.doesNotMatch((await request(page.address)).body, />Save report</);
    assert.equal((await request(`${page.address}save`)).status, 303);
    set({ action: asAction({}, { background: [true, false, false, false], later: [null, 4200, null, null] }) });
    assert.match((await request(page.address)).body, /<a class="button" href="save">Save report<\/a>/);
    const screen = await request(`${page.address}save`);
    assert.match(screen.body, /also holds 1 row from tables that were already changing before your click/);
    const [id, preview] = ['screen', 'preview'].map((name) => new RegExp(`name="${name}" value="([\\w-]+)"`).exec(screen.body)![1]!);
    const frame = await request(`${page.address}preview-${preview}`);
    const file = await request(`${page.address}file`, { method: 'POST', headers }, `screen=${id}&preview=${preview}`);
    assert.equal(file.body, frame.body);
    assert.match(file.body, /arrived later/);
    assert.match(file.body, /<h2 id="already">Already changing before the action<\/h2>[^]*orders/);
    assert.match(String(file.headers['content-disposition']), /^attachment; filename="rowripple-report-[\d-]+\.html"$/);
    for (const answer of [screen, frame, file]) {
      assert.match(String(answer.headers['content-security-policy']), /^default-src 'none'; style-src 'sha256-/);
      assert.deepEqual([answer.headers['cache-control'], answer.headers['x-content-type-options'], answer.headers['cross-origin-resource-policy']], ['no-store', 'nosniff', 'same-origin']);
    }
    for (const place of ['save', 'file']) assert.equal((await request(page.address + place, { method: 'POST' }, 'screen=x')).status, 403);
    assert.equal((await request(`${page.address}constructor`, { method: 'POST', headers })).status, 404);
    assert.equal((await request(`${page.address}save`, { method: 'POST', headers }, `screen=${id}&${'column=1&'.repeat(8000)}`)).status, 200);
    assert.equal((await request(`${page.address}save`, { method: 'POST', headers }, 'x'.repeat(200_000))).status, 413);
  } finally { await page.close(); }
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
    assert.deepEqual(Object.keys(received[0]!), ['said', 'activity', 'trouble', 'buttons', 'limits', 'action', 'previous']);
    set({ reading: true }); set({ reading: false, action: asAction({ notes: ['line\n\nbreak'] }) });
    await until(2);
    assert.deepEqual(Object.keys(received[1]!), ['said', 'activity', 'buttons', 'limits', 'action']);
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
