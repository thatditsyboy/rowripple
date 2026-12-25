import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shopResult, t } from '../../../test/fixtures/shop.ts';
import type { Change, NotCheckedCode, Result, Value } from '../../core/result.ts';
import { prepareSave, type SavedResult } from '../../privacy/index.ts';
import { REPORT_FILE, reportHtml, tableOrder } from './index.ts';

const file = (result: Result, ...shown: string[]): string => {
  const draft = prepareSave(result);
  return reportHtml(draft.preview(draft.columns.filter((c) => shown.includes(`${c.table.name}.${c.column}`))).report);
};
const inBackground = (result: Result, ...tables: string[]): string => reportHtml(prepareSave(result, tables.map((name) => t(name))).preview([]).report);
const only = (changes: Change[], part: Partial<Result> = {}): Result => ({ ...shopResult, changes, findings: [], links: [], ...part });
const added = (table: string, after: Record<string, Value>): Change => ({ table: t(table), kind: 'added', key: { id: after['id'] ?? null }, before: null, after });
const plain = (html: string): string => html.replace(/<style>[^]*?<\/style>|<[^>]*>/g, ' ').replace(/\s+/g, ' ');

const SECRETS = { name: 'Zoe Quagmire', mail: 'zoe.q@corp.example', amount: '83517.29', born: '1987-03-14', json: '{"token":"sk_live_Zx81"}', id: '77120934', old: 'Wolverhampton', note: 'quoted Grizzlebeck' };
/** Each secret stands where a real one could: values, keys, what a change replaced, notes, reasons and names that hold data. */
const planted: Result = {
  ...shopResult, from: 1_766_640_123_456, to: 1_766_640_129_876,
  changes: [
    { table: t('people'), kind: 'added', key: { id: SECRETS.id }, before: null, after: { id: SECRETS.id, name: SECRETS.name, mail: SECRETS.mail, amount: SECRETS.amount, born: SECRETS.born, extra: SECRETS.json, nothing: null } },
    { table: t('people'), kind: 'changed', key: { id: '5' }, before: { id: '5', city: SECRETS.old, plan: 'free' }, after: { id: '5', city: 'Leeds-on-Sea', plan: 'gold' }, changedColumns: ['city', 'plan'] },
  ],
  checked: [{ table: t('people'), rowsBefore: 48_213, rowsAfter: 48_214 }, { table: t(`orders_${SECRETS.mail}`), rowsBefore: 1, rowsAfter: 1 }],
  notChecked: [{ table: t('jobs'), code: 'failed', reason: SECRETS.note }], notes: [SECRETS.note], findings: [], links: [],
};

/** The secret itself, its parts, and simple disguises. */
function traces(html: string, secret: string): string[] {
  const escaped = secret.replace(/[&<>"'`]/g, (c) => `&#${c.charCodeAt(0)};`);
  const words = secret.split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 4);
  return [secret, escaped, ...words, [...secret].reverse().join(''), Buffer.from(secret).toString('base64').replace(/=+$/, ''), Buffer.from(secret).toString('hex')].filter((x) => html.toLowerCase().includes(x.toLowerCase()));
}

test('with everything hidden, no planted secret is in the file', () => {
  const html = file(planted);
  for (const secret of [...Object.values(SECRETS), 'Leeds-on-Sea', 'gold', '48213', '48,213', '91357', '91,357', String(planted.from), String(planted.to), '2025-12-25']) assert.deepEqual(traces(html, secret), [], secret);
  assert.match(plain(html), /All values are hidden\..*Hidden: id , name , mail , amount , born , extra Empty: nothing/);
  assert.match(plain(html), /could not be compared\. .*jobs : Reading it failed\..*extra notes about this result/);
  assert.ok(traces(file(planted, 'people.name'), SECRETS.name).length > 0, 'the search itself must be able to find something');
});

test('a ticked column shows its values and nothing else', () => {
  const html = file(planted, 'people.city');
  assert.match(plain(html), /Values are shown in 1 column: people\.city \. All others are hidden\./);
  assert.match(plain(html), /city Wolverhampton → Leeds-on-Sea plan hidden → new value/);
  for (const [name, secret] of Object.entries(SECRETS)) if (name !== 'old') assert.deepEqual(traces(html, secret), [], secret);
});

test('the file loads nothing, runs nothing and says where it comes from without a link', () => {
  for (const html of [file(shopResult), file(shopResult, 'emails.template', 'stock.quantity')]) {
    assert.doesNotMatch(html, /https?:|\/\/|<script|<link|<img|<iframe|<form|\ssrc=|url\(|@import|javascript:|\son\w+=/i);
    assert.match(html, /default-src 'none'; style-src 'unsafe-inline'/);
    for (const [, to] of html.matchAll(/href="([^"]*)"/g)) assert.ok(html.includes(`id="${to!.slice(1)}"`), to);
    assert.match(html, /Made with RowRipple, a tool that shows/);
    assert.doesNotMatch(html, /safe to share|caused by|nothing else/i);
  }
  assert.match(REPORT_FILE, /^[a-z-]+\.html$/);
});

test('only the very object that the save screen made is accepted', () => {
  const { report } = prepareSave(shopResult).preview([]);
  assert.throws(() => reportHtml({ ...report }), /did not come from the save screen/);
  assert.throws(() => reportHtml(shopResult as unknown as SavedResult), /did not come from the save screen/);
});

test('with everything hidden it still says what was touched, in the order of the declared links', () => {
  const page = plain(file(shopResult));
  assert.match(page, /4 rows changed in 3 tables during one action/);
  assert.match(page, /Look here: emails got 2 rows that match in everything except their key and times\./);
  assert.match(page, /In short \+ added orders , emails \(2 rows\) ~ changed stock : quantity How to read/);
  assert.match(page, /emails \+ 2 rows added refers to orders \+ added emails row 1 and emails row 2 Hidden: id , order_id , template/);
  assert.match(page, /quantity hidden → new value Key, not changed and hidden: product_id/);
  assert.match(page, /1 table was checked and did not change products/);
  assert.deepEqual(tableOrder(prepareSave(shopResult).preview([]).report).map((id) => JSON.parse(id)[1]), ['orders', 'emails', 'stock']);
});

test('tables that were already changing are counted and listed apart', () => {
  const html = inBackground(shopResult, 'emails', 'products');
  const [above, below] = plain(html).split(' Already changing before the action ') as [string, string];
  assert.match(above, /^ *2 rows changed in 2 tables during one action 2 rows changed in 2 tables during one action /);
  assert.match(above, /Not counted here: 2 rows in 1 table that was already changing before the action\. They are listed apart\./);
  assert.match(above, /In short \+ added orders ~ changed stock : quantity How to read/);
  assert.doesNotMatch(above, /emails|Look here/);
  assert.match(below, /^This table also changed before the action, so the rows below may have nothing to do with the action\. Look here: emails got 2 rows.*emails \+ 2 rows added/);
  assert.match(below, /1 table was checked and did not change products /);
  assert.doesNotMatch(below.split('What was checked')[0]!, /orders row|stock/);
  for (const [, to] of html.matchAll(/href="#([^"]*)"/g)) assert.equal(html.split(`id="${to}"`).length, 2, to);
  assert.deepEqual([...html.matchAll(/<section class="table" id="(t\d)"><header><h3><span class="name"><bdi>(\w+)/g)].map((m) => m[1]! + m[2]!), ['t1orders', 't2stock', 't3emails']);
  assert.doesNotMatch(plain(file(shopResult)), /already changing/i);
});

test('if only tables that were already changing changed, the headline says so', () => {
  const page = plain(inBackground(shopResult, 'emails', 'orders', 'stock'));
  assert.match(page, /4 rows changed, only in 3 tables that were already changing before the action/);
  assert.doesNotMatch(page, /Not counted here|In short| Details /);
  assert.match(page, /How to read the details.*These tables also changed before the action/);
  assert.match(plain(inBackground(only([shopResult.changes[1]!]), 'stock')), /1 row changed, only in 1 table that was already changing/);
});

test('if nothing could be checked, the title says so and the reasons follow at once', () => {
  const lost = (...codes: NotCheckedCode[]): Result => only([], { checked: [], notChecked: codes.map((code, i) => ({ table: t(`t${i}`), code, reason: 'x' })) });
  const one = file(lost('locked', 'locked'));
  assert.match(one, /<title>Nothing could be checked<\/title>/);
  assert.match(plain(one), /^ *Nothing could be checked Nothing could be checked This report can't say whether anything changed\. The reason: Another program had locked it\. This report was meant to compare/);
  assert.match(plain(file(lost('failed', 'locked', 'locked'))), /The reason: 2 tables: Another program had locked it\. 1 table: Reading it failed\. /);
  for (const html of [one, file(lost())]) assert.doesNotMatch(plain(html), /No rows changed|did not change|All values are hidden|Every table/);
  assert.doesNotMatch(plain(one), /rows were different/);
  assert.match(plain(file(lost())), /^ *The database had no tables to check /);
});

test('rows that arrived later are marked wherever they are named', () => {
  const { report } = prepareSave(shopResult, [], [false, true, true, false]).preview([]);
  const page = plain(reportHtml(report));
  assert.match(page, /2 rows arrived later than the first changes\. They may belong to the action, or come from something else, such as a background job\./);
  assert.match(page, /added orders , emails \(2 rows, 1 arrived later\) ~ changed stock \(arrived later\): quantity/);
  assert.match(page, /emails \+ 2 rows added 1 arrived later refers to/);
  // The two emails look alike but for the mark, so they are not merged.
  assert.equal(page.match(/added emails row \d , arrived later Hidden/g)!.length, 1);
  assert.equal(page.match(/added emails row \d Hidden/g)!.length, 1);
  assert.match(page, /changed stock row 1 , arrived later/);
  assert.doesNotMatch(plain(file(shopResult)), /arrived later/);
});

test('a note about a table without a key stays with its rows', () => {
  const edit: Change[] = [{ table: t('jobs'), kind: 'removed', key: null, before: { x: 'a' }, after: null }, { table: t('jobs'), kind: 'added', key: null, before: null, after: { x: 'b' } }];
  assert.match(plain(inBackground(only([...edit, shopResult.changes[0]!]), 'jobs')), /Already changing before the action .*Rows of jobs could not be matched/);
  assert.match(plain(file(only(edit))), /Details .*Rows of jobs could not be matched/);
});

test('changes to and from an empty value, and removed rows, are told apart', () => {
  const row = (before: Value, after: Value): Change => ({ table: t('a'), kind: 'changed', key: { id: '1' }, before: { id: '1', x: before }, after: { id: '1', x: after }, changedColumns: ['x'] });
  assert.match(plain(file(only([row(null, 'v')]))), / x empty → hidden /);
  assert.match(plain(file(only([row('v', null)]))), / x hidden → empty /);
  assert.match(plain(file(only([row('', 'v')]), 'a.x')), / x text without characters → v /);
  assert.match(plain(file(only([{ table: t('a'), kind: 'removed', key: null, before: { x: 'v', y: null }, after: null }]))), /- removed a How to read.*Hidden: x Empty: y/);
  assert.match(plain(file(only([]))), /No rows changed in the tables that were checked/);
});

test('many rows stay readable, and rows left out are counted', () => {
  const changes = Array.from({ length: 5000 }, (_, i) => added('a', { id: `${i}`, x: 'v' }));
  const hidden = file(only(changes));
  assert.match(plain(hidden), /5,000 rows with the same pattern Hidden: id , x/);
  assert.ok(hidden.length < 12_000);
  assert.equal(file(only(changes), 'a.x').match(/<bdi>v<\/bdi>/g)!.length, 200);
  assert.match(plain(file(only(changes), 'a.x')), /4,800 more rows changed in this table\. They are not in this file\./);
  assert.match(plain(file(only([added('a', { id: '1', x: 'y'.repeat(9000) })]), 'a.x')), /all 9,000 characters.*7,000 more characters, not in this file/);
});

test('names and shown values never become markup', () => {
  const evil = '</bdi></style><script>alert(1)</script><img src=x onerror="a">\'`&\u202e\0';
  const table = t(evil, evil);
  const html = file(only([{ table, kind: 'added', key: { [evil]: evil }, before: null, after: { [evil]: evil } }], {
    checked: [{ table, rowsBefore: 0, rowsAfter: 1 }], notChecked: [{ table: t(`${evil}2`), code: 'locked', reason: evil }], views: [t(`${evil}3`)],
    findings: [{ rule: 'same-row-added-twice', table, changes: [0], message: evil }],
  }), `${evil}.${evil}`);
  assert.doesNotMatch(html, /<script|<img|\0/);
  assert.equal(html.match(/<\/style>/g)!.length, 1);
  assert.equal(html.match(/<bdi>/g)!.length, html.match(/<\/bdi>/g)!.length);
  assert.ok(html.includes('&#60;script&#62;'), 'the names should be there, as text');
});

test('every declared link between the changed tables is named', () => {
  const link = (from: string, column: string, to: string) => ({ from: t(from), fromColumns: [column], to: t(to), toColumns: ['id'] });
  const html = plain(file(only(['orders', 'lines', 'prices'].map((name) => added(name, { id: '1' })), {
    links: [link('lines', 'order_id', 'orders'), link('prices', 'order_id', 'orders'), link('prices', 'line_id', 'lines'), link('orders', 'parent_id', 'orders'), link('lines', 'gift_id', 'orders'), link('lines', 'x', 'unchanged')],
  })));
  assert.match(html, /prices \+ 1 row added refers to (?:orders and lines|lines and orders)/);
  assert.match(html, /lines \+ 1 row added refers to orders \(2 links\)/);
  assert.match(html, /orders \+ 1 row added refers to orders ; 2 other tables here refer to it/);
});
