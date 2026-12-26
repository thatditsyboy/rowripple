import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { shopResult, t } from '../../../test/fixtures/shop.ts';
import { prepareSave } from '../../privacy/index.ts';
import { saveScreens, type Answer, type SaveScreens } from './index.ts';

const field = (html: string, name: string): string => new RegExp(`name="${name}" value="([\\w-]+)"`).exec(html)![1]!;
const box = (html: string, table: string, column: string): string => {
  const own = html.split('<details').find((part) => part.includes(`<bdi>${table}</bdi></span>`))!;
  return new RegExp(`value="(\\d+)"[^>]*><span><span class="name"><bdi>${column}</bdi>`).exec(own)![1]!;
};
const form = (screen: Answer, ...columns: string[]): URLSearchParams =>
  new URLSearchParams([['screen', field(screen.body, 'screen')], ['preview', field(screen.body, 'preview')], ...columns.map((c): [string, string] => ['column', c])]);
const framed = (screens: SaveScreens, screen: Answer): string => screens.preview(field(screen.body, 'preview')).body;

test('everything starts hidden, and says so', () => {
  const screens = saveScreens();
  const screen = screens.open(prepareSave(shopResult), 'A <remark>.');
  assert.doesNotMatch(screen.body, / checked|order_confirmed|49\.00/);
  assert.match(screen.body, /Every value is hidden until you tick its column\.[^]*A &#60;remark&#62;\.[^]*All values are hidden\.<\/strong> This is exactly the file/);
  assert.match(screen.body, /This file shows table and column names, which rows changed, and every value in the columns you tick, so read the preview before you send it\./);
  assert.doesNotMatch(screen.body, /safe to share/i);
  assert.match(framed(screens, screen), /All values are hidden/);
});

test('what is saved is byte for byte what was previewed', () => {
  const screens = saveScreens();
  const first = screens.open(prepareSave(shopResult), null);
  const ticks = [box(first.body, 'emails', 'template'), box(first.body, 'stock', 'quantity')];
  const second = screens.update(form(first, ...ticks));
  assert.equal(second.body.match(/ checked>/g)!.length, 2);
  assert.match(second.body, /Values are shown from 2 columns\./);
  const saved = screens.file(form(second, ...ticks));
  assert.equal(saved.body, framed(screens, second));
  assert.match(saved.body, /order_confirmed[^]*<bdi>12<\/bdi> → <bdi>11<\/bdi>/);
  assert.match(saved.headers['content-disposition']!, /^attachment; filename="rowripple-report-\d{4}-\d\d-\d\d-\d\d-\d\d\.html"$/);
});

test('nothing is saved if the ticks are not those of the preview', () => {
  const screens = saveScreens();
  const first = screens.open(prepareSave(shopResult), null);
  const template = box(first.body, 'emails', 'template');
  const total = box(first.body, 'orders', 'total');
  const wrong: ((now: Answer) => URLSearchParams)[] = [
    (now) => form(now), // unticked in a hurry: the preview still shows the values
    (now) => form(now, template, total),
    (now) => form(now, total),
    (now) => { const old = form(now, template); old.set('preview', field(first.body, 'preview')); return old; },
  ];
  for (const make of wrong) {
    const answer = screens.file(make(screens.update(form(first, template))));
    assert.equal(answer.headers['content-disposition'], undefined);
    assert.match(answer.body, /Nothing was saved yet/);
  }
  assert.equal(screens.preview(field(first.body, 'preview')).status, 404, 'an old preview can no longer be read');
  for (const answer of [screens.update(new URLSearchParams('screen=x')), screens.file(new URLSearchParams())]) assert.equal(answer.status, 404);
});

test('ticking a linked column warns on the screen, and the file does not hold the warning', () => {
  const screens = saveScreens();
  const first = screens.open(prepareSave(shopResult), null);
  assert.match(first.body, /<bdi>order_id<\/bdi><\/span> <span class="dim">linked/);
  const second = screens.update(form(first, box(first.body, 'emails', 'order_id')));
  assert.match(second.body, /class="box warn"><bdi>The columns you ticked can also give away hidden values in orders\.id/);
  assert.doesNotMatch(framed(screens, second), /give away/);
});

const copied = (screen: Answer): string => /<textarea[^>]*>([^]*?)<\/textarea>/.exec(screen.body)![1]!.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
const copyFrameOf = (screens: SaveScreens, screen: Answer): Answer => screens.preview(`copy-${field(screen.body, 'preview')}`);

test('what is copied is exactly what its frame shows, for the same ticks', () => {
  const screens = saveScreens();
  const first = screens.open(prepareSave(shopResult), null);
  assert.doesNotMatch(copied(first), /order&#x|confirmed|49/);
  const second = screens.update(form(first, box(first.body, 'emails', 'template')));
  assert.match(copied(second), /order_confirmed/);
  // Unescaped, the browser would turn the codes back into characters, and those would be copied.
  assert.match(second.body, /<textarea[^>]*>&#60;h3&#62;[^<]*emails&#38;#x2e;template[^<]*<\/textarea>/);
  const frame = copyFrameOf(screens, second);
  assert.equal(/<body>([^]*)<\/body>/.exec(frame.body)![1], copied(second));
  assert.equal(copyFrameOf(screens, first).status, 404, 'an old preview can no longer be read');
  const style = createHash('sha256').update(/<style>([^]*?)<\/style>/.exec(frame.body)![1]!).digest('base64');
  assert.equal(frame.headers['content-security-policy'], `default-src 'none'; style-src 'sha256-${style}'; base-uri 'none'; form-action 'none'; sandbox; frame-ancestors 'self'`);
});

test('the copy and the file have the same headline, words and warnings', () => {
  const words = (html: string): string => html.replace(/<style>[^]*?<\/style>|<[^>]*>/g, ' ').replace(/&#x(\w+);/g, (_, n) => String.fromCharCode(parseInt(n, 16))).replace(/\s+/g, ' ');
  const edit = [{ table: t('jobs'), kind: 'removed', key: null, before: { x: 'a' }, after: null }, { table: t('jobs'), kind: 'added', key: null, before: null, after: { x: 'b' } }] as const;
  const result = { ...shopResult, changes: [...shopResult.changes, ...edit] };
  for (const background of [[], ['emails'], ['emails', 'orders', 'stock', 'jobs']]) {
    const draft = prepareSave(result, background.map((name) => t(name)));
    const { report } = draft.preview([]);
    const screens = saveScreens();
    const screen = screens.open(draft, null);
    const file = words(framed(screens, screen));
    const copy = words(copied(screen));
    const said = words(/<h3>([^]*?)<\/h3>/.exec(copied(screen))![1]!);
    assert.ok(file.includes(said), said);
    for (const { message } of [...report.findings, ...report.unmatched]) {
      assert.ok(copy.replace(/ (?=[ .,])/g, '').includes(message), message);
      assert.ok(file.includes(message), message);
    }
  }
  const screens = saveScreens();
  const first = screens.open(prepareSave(shopResult), null);
  assert.doesNotMatch(copied(screens.update(form(first, box(first.body, 'emails', 'order_id')))), /give away/);
});

test('tables that were already changing come last in the list, with the place they have in the file', () => {
  const screens = saveScreens();
  const screen = screens.open(prepareSave(shopResult, [t('orders')]), null);
  const places = [...screen.body.matchAll(/data-place="(t\d)"[^>]*><summary><span class="name"><bdi>(\w+)/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(places, [['t1', 'emails'], ['t2', 'stock'], ['t3', 'orders']]);
  for (const [place, table] of places) assert.match(framed(screens, screen), new RegExp(`id="${place}"><header><h3><span class="name"><bdi>${table}<`));
});

test('large results start folded, except the first table and those with a finding', () => {
  const wide = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`c${i}`, 'x']));
  const result = { ...shopResult, changes: [...shopResult.changes, ...['z1', 'z2'].map((name) => ({ table: t(name), kind: 'added', key: null, before: null, after: wide }) as const)] };
  const { body } = saveScreens().open(prepareSave(result), null);
  const open = [...body.matchAll(/<details([^>]*)><summary><span class="name"><bdi>([^<]*)/g)].filter((m) => m[1]!.includes(' open')).map((m) => m[2]);
  assert.deepEqual(open, ['orders', 'emails']);
});

test('strict headers name only our own styles and script', () => {
  const screens = saveScreens();
  const screen = screens.open(prepareSave(shopResult), null);
  const sha = (html: string, tag: string): string => createHash('sha256').update(new RegExp(`<${tag}>([^]*?)</${tag}>`).exec(html)![1]!).digest('base64');
  assert.equal(screen.headers['content-security-policy'], `default-src 'none'; style-src 'sha256-${sha(screen.body, 'style')}'; script-src 'sha256-${sha(screen.body, 'script')}'; connect-src 'self'; frame-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`);
  assert.match(screen.body, /<iframe [^>]*sandbox>/);
  const report = `default-src 'none'; style-src 'sha256-${sha(framed(screens, screen), 'style')}'; base-uri 'none'; form-action 'none'; sandbox; frame-ancestors`;
  assert.equal(screens.preview(field(screen.body, 'preview')).headers['content-security-policy'], `${report} 'self'`);
  assert.equal(screens.file(form(screen)).headers['content-security-policy'], `${report} 'none'`);
});

test('real names on the screen never become markup, and only a few screens stay open', () => {
  const evil = '</bdi></style><script>alert(1)</script>"\'\0';
  const screens = saveScreens();
  const draft = prepareSave({ ...shopResult, findings: [], links: [], changes: [{ table: t(evil, evil), kind: 'added', key: null, before: null, after: { [evil]: '1' } }] });
  const first = screens.open(draft, evil);
  assert.equal(first.body.match(/<script/g)!.length, 1);
  assert.equal(first.body.match(/<\/textarea/g)!.length, 1);
  assert.doesNotMatch(first.body, /\0/);
  for (let i = 0; i < 4; i++) screens.open(draft, null);
  assert.equal(screens.update(form(first)).status, 404);
});
