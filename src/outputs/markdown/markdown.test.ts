import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shopResult, t } from '../../../test/fixtures/shop.ts';
import type { Change, Result, Value } from '../../core/result.ts';
import { prepareSave, type SavedResult } from '../../privacy/index.ts';
import { LARGEST_COPY, pullRequestText, sizeOf } from './index.ts';

const copy = (result: Result, shown: readonly string[] | 'all' = [], background: readonly string[] = []): string => {
  const draft = prepareSave(result, background.map((name) => t(name)));
  const { report } = draft.preview(draft.columns.filter((c) => shown === 'all' || shown.includes(`${c.table.name}.${c.column}`)));
  return pullRequestText(report, [...new Set(report.rows.map((r) => JSON.stringify([r.table.schema, r.table.name])))]);
};
const only = (changes: Change[], part: Partial<Result> = {}): Result => ({ ...shopResult, changes, findings: [], links: [], ...part });
const added = (table: string, after: Record<string, Value>): Change => ({ table: t(table), kind: 'added', key: { id: after['id'] ?? null }, before: null, after });
const edited = (before: Value, after: Value): Change => ({ table: t('a'), kind: 'changed', key: { id: '1' }, before: { id: '1', x: before }, after: { id: '1', x: after }, changedColumns: ['x'] });
/** What a person reads. */
const plain = (text: string): string => text.replace(/<br>|&#xa;/g, '/').replace(/<wbr>/g, '').replace(/<[^>]*>/g, ' ').replace(/&#x([\da-f]+);/g, (_, n: string) => String.fromCharCode(parseInt(n, 16))).replace(/\s+/g, ' ').trim();

/** GitHub looks for mentions, links and Markdown in all text that is not inside <code>. */
function assertHarmless(text: string): void {
  assert.doesNotMatch(text, /\n\s*\n|\r/, 'a blank line would end the HTML block, and Markdown would be read after it');
  for (const line of text.trimEnd().split('\n')) assert.match(line, /^<\/?(h3|h4|p|table|tr|ul|li|details)>/, 'every line has to start an HTML block by itself');
  // Inside: letters, digits, spaces, "_", characters beyond ASCII, our own codes and a harmless tag.
  const outside = text.replace(/<code>(?:[\w\t \x80-\u{10ffff}]|&#x(?:[\da-f]{2}|a);|<wbr>)*<\/code>/gu, 'NAME');
  assert.doesNotMatch(outside, /<\/?code/, 'something ended the code early');
  assert.match(outside, /^(?:[\w\s,.:;'()+~-]|<\/?(?:h3|h4|p|table|tr|th|td|ul|li|details|summary|strong|em|sub|br)>)*$/);
  assert.doesNotMatch(text, /@|#\d|GH-\d|:\/\/|www\.|&#x(40|23);(?!<wbr>)/i);
}

const SECRETS = { name: 'Zoe Quagmire', mail: 'zoe.q@corp.example', amount: '83517.29', born: '1987-03-14', json: '{"token":"sk_live_Zx81"}', id: '77120934', old: 'Wolverhampton', note: 'quoted Grizzlebeck' };
const planted: Result = {
  ...shopResult, from: 1_766_640_123_456, to: 1_766_640_129_876,
  changes: [
    { table: t('people'), kind: 'added', key: { id: SECRETS.id }, before: null, after: { id: SECRETS.id, name: SECRETS.name, mail: SECRETS.mail, amount: SECRETS.amount, born: SECRETS.born, extra: SECRETS.json, nothing: null } },
    { table: t('people'), kind: 'changed', key: { id: '5' }, before: { id: '5', city: SECRETS.old, plan: 'free' }, after: { id: '5', city: 'Leeds on Sea', plan: 'gold' }, changedColumns: ['city', 'plan'] },
  ],
  checked: [{ table: t('people'), rowsBefore: 48_213, rowsAfter: 48_214 }, { table: t(`orders_${SECRETS.mail}`), rowsBefore: 1, rowsAfter: 1 }],
  notChecked: [{ table: t(`jobs_${SECRETS.mail}`), code: 'failed', reason: SECRETS.note, roughRows: 91_357 }], notes: [SECRETS.note], findings: [], links: [],
};
/** Also in parts and in simple disguises. The text is searched as written and as read. */
function traces(text: string, secret: string): string[] {
  const words = secret.split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 4);
  const forms = [secret, ...words, [...secret].reverse().join(''), Buffer.from(secret).toString('base64').replace(/=+$/, ''), Buffer.from(secret).toString('hex')];
  return forms.filter((x) => `${text}\n${plain(text)}`.toLowerCase().includes(x.toLowerCase()));
}

test('with everything hidden, no planted secret is in the text', () => {
  const text = copy(planted);
  for (const secret of [...Object.values(SECRETS), 'Leeds on Sea', 'gold', '48213', '48,213', '91357', '91,357', String(planted.from), String(planted.to), '2025-12-25']) assert.deepEqual(traces(text, secret), [], secret);
  assert.match(plain(text), /All values are hidden\..*people \+ 1 row added\/~ 1 row changed city , plan /);
  assert.ok(traces(copy(planted, ['people.name']), SECRETS.name).length > 0, 'the search itself must be able to find something');
});

test('a ticked column shows its values side by side, and nothing else', () => {
  const text = copy(planted, ['people.city']);
  assert.match(plain(text), /Values are shown from people\.city \. All others are hidden\./);
  assert.match(plain(text), /Row Column Before After people row 1 city Wolverhampton Leeds on Sea 1 table could/);
  for (const [name, secret] of Object.entries(SECRETS)) if (name !== 'old') assert.deepEqual(traces(text, secret), [], secret);
});

test('it says what was touched, what to look at, what was not checked, and its limits', () => {
  const read = plain(copy(shopResult));
  assert.match(read, /^4 rows changed in 3 tables during one action All values are hidden\. Look here: emails got 2 rows that match in everything except their key and times\. This may be intended\. Table What happened/);
  assert.match(read, /emails \+ 2 rows added orders \+ 1 row added stock ~ 1 row changed quantity /);
  assert.match(read, /1 table could not be compared\. Whether anything changed there is not known\. payouts : Some rows may be hidden from the database user\./);
  assert.match(read, /Limits: a row added and removed again.*were not compared\. Made with RowRipple, a tool that shows which database rows an action changes\.$/);
  assert.doesNotMatch(read, /safe to share|caused by|nothing else|extra notes/i);
  assert.match(plain(copy({ ...shopResult, notes: ['x'], notChecked: [] })), /Every table was checked\. Limits.*extra notes, which are left out/);
  assert.match(plain(copy(only([]))), /^No rows changed in the tables that were checked 1 table could/);
});

test('if nothing could be checked, the headline says so and why', () => {
  const text = copy(only([], { checked: [] }));
  assert.match(plain(text), /^Nothing could be checked This report can't say whether anything changed\. The reason: Some rows may be hidden from the database user\. 1 table could/);
  assert.doesNotMatch(plain(text), /No rows changed/);
  assert.match(plain(copy(only([], { checked: [], notChecked: [] }))), /^The database had no tables to check Limits/);
  assertHarmless(text);
});

test('rows that arrived later are marked, without a time', () => {
  const draft = prepareSave(shopResult, [], [false, true, false, false]);
  const { report } = draft.preview(draft.columns.filter((c) => c.column === 'quantity'));
  const text = pullRequestText(report, ['orders', 'emails', 'stock'].map((name) => JSON.stringify(['public', name])));
  assert.match(plain(text), /1 row arrived later than the first changes\. It may belong to the action/);
  assert.match(plain(text), /stock ~ 1 row changed\/ 1 arrived later quantity/);
  assert.match(plain(text), /stock row 1 arrived later quantity 12 11/);
  assert.equal(text.match(/arrived later/g)!.length, 3);
  assertHarmless(text);
});

test('tables that were already changing stand apart', () => {
  const [above, below] = plain(copy(shopResult, ['emails.template'], ['emails'])).split(' Already changing before the action ') as [string, string];
  assert.match(above, /^2 rows changed in 2 tables during one action Not counted here: 2 rows in 1 table that was already changing before the action\./);
  assert.doesNotMatch(above, /Look here|order_confirmed/);
  assert.match(below, /^Look here: emails got 2 rows.*order_confirmed/);
  assert.match(plain(copy(shopResult, [], ['emails', 'orders', 'stock'])), /^4 rows changed, only in 3 tables that were already changing before the action All/);
});

test('missing, absent, hidden and empty values are told apart', () => {
  const values = (change: Change): string => /After (?:a row 1 )?x (.*?) 1 table/.exec(plain(copy(only([change]), ['a.x'])))![1]!;
  assert.equal(values(edited(null, 'v')), 'empty v');
  assert.equal(values(edited('', 'v')), 'text without characters v');
  assert.equal(values(edited('a\nb', 'NULL')), 'a/b NULL');
  assert.match(copy(only([added('a', { id: '1', x: 'v' })]), ['a.x']), /<td><code>x<\/code><\/td><td><\/td><td><code>v<\/code><\/td>/);
});

const HOSTILE = [
  '@octocat', 'x @octocat/team y', '#12', 'GH-12', 'octocat/hello#12', 'octocat@a5c3785ed8d6a35868bc169f07e40e889087fd2e', 'fixes #12', 'https://evil.example/x', 'www.evil.example', 'me@evil.example', 'mailto:me@evil.example',
  '![x](https://evil.example/x.png)', '[x](https://evil.example)', '<img src=https://evil.example/x.png>', '<a href="https://evil.example">x</a>', '</code></td></table>@octocat', '`@octocat`', '``` \n@octocat', '| a | b |', 'a\\|b', '\\', '&#64;octocat', '&commat;octocat', '&lt;img&gt;',
  '\n\n@octocat\n\n# head', '\r\r@octocat', '\r\n\r\n- [ ] @octocat', '\u2028\u2028@octocat', '\x85@octocat', '\0@octocat', '\u202e@octocat', '\ud800@octocat', ':tada:', '$$x$$', '<!-- @octocat -->', '---', '***bold***', '    @octocat', '\t', ' ', '[^1]: x', '</details>', '~~x~~', '<script>alert(1)</script>',
];
test('hostile names and values can not mention, link, load or break anything', () => {
  for (const evil of HOSTILE) {
    const table = t(evil, evil);
    const change: Change = { table, kind: 'added', key: { [evil]: evil }, before: null, after: { [evil]: evil } };
    const lost: Change = { table, kind: 'removed', key: null, before: { [evil]: evil }, after: null };
    const result = only([change, change, lost, { table, kind: 'changed', key: null, before: { [evil]: '1' }, after: { [evil]: evil }, changedColumns: [evil] }].map((c) => ({ ...c }) as Change), {
      checked: [{ table, rowsBefore: 0, rowsAfter: 1 }], notChecked: Array.from({ length: 7 }, (_, i) => ({ table: t(`${evil}${i}`), code: 'locked', reason: evil }) as const), views: [t(`${evil}v`)],
      findings: [{ rule: 'same-row-added-twice', table, changes: [0, 1], message: evil }], notes: [evil],
    });
    for (const background of [[], [table]]) {
      const draft = prepareSave(result, background);
      const { report } = draft.preview(draft.columns);
      assertHarmless(pullRequestText(report, [JSON.stringify([report.rows[0]!.table.schema, report.rows[0]!.table.name])]));
    }
  }
  assertHarmless(copy(shopResult, 'all'));
  assert.match(plain(copy(only([edited('@octocat #12 | <b>', 'v')]), ['a.x'])), /@octocat #12 \| <b> v/, 'the value itself must still be readable');
});

test('a long result is folded, and what is left out is counted', () => {
  const changes = Array.from({ length: 5000 }, (_, i) => added('a', { id: `${i}`, x: 'v' }));
  const text = copy(only(changes), ['a.x']);
  const listed = text.match(/<code>v<\/code>/g)!.length;
  const left = /([\d,]+) more values left out of this copy/.exec(text)![1]!.replace(',', '');
  assert.equal(listed + Number(left), 5000);
  const [, open, folded] = /^([^]*?)<details><summary>Show ([\d,]+) more values<\/summary>/.exec(text)!;
  assert.equal(open!.match(/<code>v<\/code>/g)!.length, 10);
  assert.equal(Number(folded), listed - 10);
  assert.equal(text.match(/<details>/g)!.length, text.match(/<\/details>/g)!.length);
  assert.doesNotMatch(copy(shopResult, 'all'), /<details>|left out of/);
  assert.match(plain(copy(only([edited('y'.repeat(900), 'v')]), ['a.x'])), /y{300} \(600 more characters\) v/);
});

test('the worst result still fits into a comment', () => {
  // Every character takes the most room, and there is too much of everything.
  const long = (i: number): string => `${'@'.repeat(150)}${i}`;
  const wide = (i: number, value: string): Record<string, Value> => Object.fromEntries(Array.from({ length: 30 }, (_, c) => [`${'!'.repeat(150)}${i} ${c}`, value]));
  const tables = Array.from({ length: 60 }, (_, i) => t(`${'!'.repeat(150)}${i}`, '!'.repeat(150)));
  const changes = tables.flatMap((table, i): Change[] => [
    { table, kind: 'changed', key: null, before: wide(i, long(1)), after: wide(i, long(2)), changedColumns: Object.keys(wide(i, '')) },
    ...[0, 1].map((): Change => ({ table, kind: 'added', key: null, before: null, after: wide(i, '#'.repeat(999)) })), { table, kind: 'removed', key: null, before: wide(i, '\u{1f514}'.repeat(999)), after: null },
  ]);
  const result = only(changes, {
    checked: tables.map((table) => ({ table, rowsBefore: 1, rowsAfter: 2 })), notChecked: Array.from({ length: 900 }, (_, i) => ({ table: t(`${'!'.repeat(150)}x${i}`), code: 'locked', reason: 'x' })),
    findings: tables.map((table, i) => ({ rule: 'same-row-added-twice', table, changes: [i * 4 + 1, i * 4 + 2], message: '' })), notes: ['x'],
  });
  const draft = prepareSave(result, tables.slice(30));
  const { report } = draft.preview(draft.columns);
  const text = pullRequestText(report, [...new Set(report.rows.map((r) => JSON.stringify([r.table.schema, r.table.name])))]);
  assert.ok(sizeOf(text) > LARGEST_COPY / 2 && sizeOf(text) <= LARGEST_COPY, `${sizeOf(text)}`);
  assertHarmless(text);
  for (const what of [/more findings? left out/, /more tables? left out/, /more values left out/, /more tables, left out/, /The same is true for \d+ more tables/, /and \d[\d,]* more columns/, /more characters/]) assert.match(text, what);
});

test('only the very object that the save screen made is accepted', () => {
  const { report } = prepareSave(shopResult).preview([]);
  assert.throws(() => pullRequestText({ ...report }, []), /did not come from the save screen/);
  assert.throws(() => pullRequestText(shopResult as unknown as SavedResult, []), /did not come from the save screen/);
});
