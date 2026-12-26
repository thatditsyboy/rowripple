import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mock, test } from 'node:test';
import { shopResult, t } from '../../test/fixtures/shop.ts';
import { FORMAT, problems, tableId, type Change, type NotCheckedCode, type Result, type Row, type Value } from '../core/result.ts';
import { assertSaved, prepareSave, tableName, type ColumnChoice, type SavedResult, type SavedRow, type SavedTable } from './index.ts';
import { looksLikeData, seemsToHold } from './names.ts';

const save = (result: Result, ticked: readonly ColumnChoice[] = []): SavedResult => prepareSave(result).preview(ticked).report;
const rowsOf = (saved: SavedResult, table: string): SavedRow[] => saved.rows.filter((r) => r.table.name === table);
const id = (c: ColumnChoice): string => JSON.stringify([tableId(c.table), c.column]);

/** Fails if the text holds a secret as written, in part, reversed, encoded or hashed. */
function assertAbsent(saved: SavedResult, secrets: Iterable<string>, where = ''): void {
  const text = JSON.stringify(saved).toLowerCase();
  for (const secret of secrets) {
    const forms = [
      secret, JSON.stringify(secret).slice(1, -1), secret.slice(0, 6), secret.slice(-6), [...secret].reverse().join(''),
      ...(['base64', 'base64url', 'hex'] as const).map((e) => Buffer.from(secret).toString(e)),
      ...['md5', 'sha1', 'sha256'].map((h) => createHash(h).update(secret).digest('hex').slice(0, 8)),
    ];
    for (const form of forms) assert.ok(!text.includes(form.toLowerCase()), `${where}"${secret}" leaked as "${form}"`);
  }
}

// These lines are checked by `npm run check`, which fails if one of them stops being an error.
export function theCompilerRefuses(result: Result, accept: (saved: SavedResult) => void): void {
  // @ts-expect-error a full Result is not a SavedResult
  accept(result);
  // @ts-expect-error nor is one with the right fields added
  accept({ ...result, rows: [], notesLeftOut: false });
  // @ts-expect-error nor is an object that only looks right
  accept({ format: 1, database: 'postgres', checked: [], notChecked: [], views: [], rows: [], links: [], findings: [], unmatched: [], notesLeftOut: false });
  // @ts-expect-error a full change is not a saved row
  const row: SavedRow | undefined = result.changes[0];
  // @ts-expect-error a saved result has no full changes to reach for
  void save(result).changes;
  accept(save(result));
  void row;
}

const SECRETS = {
  key: 'cust_9fK2xQ', email: 'jane.roe@example.test', session: 'sess-7Yh2LmPq0', phone: '+44 7700 900123', address: '12 Harrow Lane, Leeds',
  salary: '83250.75', born: '1987-03-14', json: '{"card":"4111-1111","tags":["vip"]}', bytes: '\\xdeadbeef42', flag: 'f', html: '<b>"Roe"</b>\n',
};
const person = { ...SECRETS, nickname: null };

test('planted secrets of every kind stay out, wherever they occur', () => {
  const error = `duplicate key: (${SECRETS.email}) already exists`;
  const moved: Row = { ...person, address: '9 Mill Road, York', nickname: 'Janey-Roe' };
  const result: Result = {
    ...shopResult, from: 1_766_640_123_456, to: 1_766_640_987_654,
    checked: [{ table: t('people'), rowsBefore: 731_902, rowsAfter: 731_904 }, { table: t('mail_jane.roe@example.test'), rowsBefore: 1, rowsAfter: 1 }],
    notChecked: [
      { table: t('big'), code: 'too-large', reason: error },
      { table: t('calls', 'tenant_07700900123'), code: 'failed', reason: `cannot read ${SECRETS.session}` },
    ],
    views: [t('by_phone_07700900123')],
    changes: [
      { table: t('people'), kind: 'changed', key: { key: SECRETS.key }, before: person, after: moved, changedColumns: ['address', 'nickname'] },
      { table: t('people'), kind: 'added', key: { key: 'cust_AAAAAA' }, before: null, after: { ...person, key: 'cust_AAAAAA' } },
      { table: t('people'), kind: 'added', key: { key: 'cust_BBBBBB' }, before: null, after: { ...person, key: 'cust_BBBBBB' } },
      { table: t('people'), kind: 'removed', key: null, before: { 'balance of roe@example.test': '5512.10' }, after: null },
    ],
    links: [{ from: t('people'), fromColumns: ['balance of roe@example.test'], to: t('people'), toColumns: ['key'] }],
    findings: [{ rule: 'same-row-added-twice', table: t('people'), changes: [1, 2], message: `${SECRETS.email} was added twice` }],
    notes: [error],
  };
  const { flag, ...searchable } = SECRETS;
  const more = ['9 Mill Road, York', 'Janey-Roe', 'cust_AAAAAA', 'cust_BBBBBB', '5512.10', '07700900123', 'roe@example.test',
    'already exists', '731902', '731904', '88776655', '1766640123456', '1766640987654', new Date(result.from).toISOString()];
  const saved = save(result);
  assertAbsent(saved, [...Object.values(searchable), ...more]);
  // A value as short as "f" can't be searched for, so its cell is looked at.
  assert.ok(flag && saved.rows.flatMap((r) => r.columns).filter((c) => c.column === 'flag').every((c) => c.after.state === 'set'));
  assert.equal(saved.notesLeftOut, true);
  assert.deepEqual(saved.links[0]!.fromColumns, ['[hidden column 1]']);
});

test('names, kinds, missing or set, reasons and findings are kept', () => {
  const saved = save(shopResult);
  assert.deepEqual(saved.rows.map((r) => [r.label, r.kind]), [['emails row 1', 'added'], ['emails row 2', 'added'], ['orders row 1', 'added'], ['stock row 1', 'changed']]);
  assert.deepEqual(rowsOf(saved, 'stock')[0]!.columns, [
    { column: 'product_id', changed: false, before: { state: 'set' }, after: { state: 'set' } },
    { column: 'quantity', changed: true, before: { state: 'set' }, after: { state: 'set' } },
  ]);
  assert.deepEqual(saved.checked.map((x) => x.name), ['emails', 'orders', 'products', 'stock']);
  assert.deepEqual(saved.notChecked.map((x) => [x.table.name, x.reason]), [['payouts', 'Some rows may be hidden from the database user.']]);
  assert.deepEqual(saved.findings[0]!.rows, ['emails row 1', 'emails row 2']);
  assert.match(saved.findings[0]!.message, /^emails got 2 rows/);
  assert.equal(saved.links.length, 1);
  assert.equal(saved.notesLeftOut, false);
});

test('rows of tables that were already changing are marked, and nothing else is said about it', () => {
  const marks = (report: SavedResult) => report.rows.map((r) => [r.label, r.background]);
  // The second did not change this time, the third only shares a name.
  const draft = prepareSave(shopResult, [t('emails'), t('products'), t('stock', 'other')]);
  assert.deepEqual(marks(draft.preview([]).report), [['emails row 1', true], ['emails row 2', true], ['orders row 1', false], ['stock row 1', false]]);
  assert.ok(save(shopResult).rows.every((r) => !r.background));
  const unmarked = (report: SavedResult): unknown => ({ ...report, rows: report.rows.map((r) => ({ ...r, background: false })) });
  assert.deepEqual(unmarked(draft.preview([]).report), unmarked(save(shopResult)));
});

test('rows that came late are marked, whatever their new order, and nothing says how late', () => {
  const changes = Array.from({ length: 30 }, (_, i) => added('jobs', { id: `${i}` }));
  const result: Result = { ...shopResult, changes, findings: [], links: [] };
  const draft = prepareSave(result, [], changes.map((_, i) => i % 3 === 0));
  const { rows } = draft.preview([{ table: t('jobs'), column: 'id' }]).report;
  for (const { late, columns } of rows) assert.equal(late, columns[0]!.after.state === 'shown' && Number(columns[0]!.after.value) % 3 === 0);
  assert.ok(rows.every((r) => typeof r.late === 'boolean'));
  assert.ok(save(result).rows.every((r) => !r.late));
});

test('a table left out by choice is explained in the words of the button', () => {
  const [entry] = save({ ...shopResult, notChecked: [{ table: t('jobs'), code: 'muted', reason: 'x' }] }).notChecked;
  assert.equal(entry!.reason, 'The person who made this report chose to stop checking it.');
});

test('missing, empty and absent are told apart', () => {
  const change: Change = { table: t('orders'), kind: 'changed', key: null, before: { a: null, b: '' }, after: { a: '', b: null, constructor: 'x' }, changedColumns: ['a', 'b', 'constructor'] };
  const states = save({ ...shopResult, changes: [change], findings: [] }).rows[0]!.columns.map((c) => [c.before.state, c.after.state]);
  assert.deepEqual(states, [['missing', 'set'], ['set', 'missing'], ['absent', 'set']]);
});

test('ticking a column shows it in that table only', () => {
  const draft = prepareSave(shopResult);
  const shown = (ticked: ColumnChoice[]) => draft.preview(ticked).report.rows.flatMap((r) => r.columns.flatMap((c) =>
    [c.before, c.after].flatMap((cell) => (cell.state === 'shown' ? [`${r.table.name}.${c.column}=${cell.value}`] : []))));
  assert.deepEqual(shown([]), []);
  assert.deepEqual(shown([{ table: t('orders'), column: 'id' }]), ['orders.id=42']);
  assert.deepEqual(shown([{ table: t('stock'), column: 'quantity' }]), ['stock.quantity=12', 'stock.quantity=11']);
  for (const wrong of [{ table: t('orders', 'other'), column: 'id' }, { table: t('orders'), column: 'nope' }]) {
    assert.throws(() => draft.preview([wrong]), /Open the save screen again/);
  }
});

test('the save screen lists each changed column once, and labels stay put while ticking', () => {
  const draft = prepareSave(shopResult);
  assert.deepEqual(draft.columns.map((c) => `${c.table.name}.${c.column}`), [
    'emails.id', 'emails.order_id', 'emails.template', 'orders.id', 'orders.total', 'orders.status', 'stock.product_id', 'stock.quantity']);
  const emailId = [{ table: t('emails'), column: 'id' }];
  assert.deepEqual(draft.preview(emailId), draft.preview(emailId));
  assert.deepEqual(draft.preview(emailId).report.rows.map((r) => r.label), draft.preview([]).report.rows.map((r) => r.label));
});

test('labels do not follow the order of the rows, and findings follow the labels', () => {
  const keys = Array.from({ length: 30 }, (_, i) => String(100 + i));
  const result: Result = {
    ...shopResult,
    changes: keys.map((id): Change => ({ table: t('emails'), kind: 'added', key: { id }, before: null, after: { id } })),
    findings: [{ rule: 'same-row-added-twice', table: t('emails'), changes: [3, 4], message: '' }],
  };
  const order = () => {
    const saved = save(result, [{ table: t('emails'), column: 'id' }]);
    const byLabel = new Map(saved.rows.map((r) => [r.label, r.columns[0]!.after]));
    const inFinding = saved.findings[0]!.rows.map((l) => byLabel.get(l)!);
    assert.deepEqual(inFinding.map((c) => c.state === 'shown' && c.value).sort(), ['103', '104']);
    return [...byLabel.values()].map((c) => (c.state === 'shown' ? c.value : '')).join();
  };
  // 30 rows can be ordered in 10^32 ways, so a chance repeat is not a worry.
  const [first, second] = [order(), order()];
  assert.equal(new Set([first, second, keys.join(), keys.toReversed().join()]).size, 4);
});

test('tables are sorted by name, because readers may start with the smallest', () => {
  const backwards: Result = { ...shopResult, checked: shopResult.checked.toReversed(), changes: shopResult.changes.toReversed(), findings: [] };
  assert.deepEqual(save(backwards).checked, save(shopResult).checked);
  assert.deepEqual(prepareSave(backwards).columns, prepareSave(shopResult).columns);
});

test('stand-ins do not follow the sort order of the names they hide', () => {
  const views = Array.from({ length: 30 }, (_, i) => t(`user_${10_000 + i}`, `s${100 + i}`));
  const standIns = () => save({ ...shopResult, views }).views.map((v) => v.name).join();
  const inOrder = views.map((_, i) => `[hidden table ${i + 1}]`).join();
  assert.equal(new Set([standIns(), standIns(), inOrder]).size, 3);
});

test('the order of links does not follow the names they hide', () => {
  // Readers list links by real table name. The kept schema shows which link is which.
  const tables = Array.from({ length: 30 }, (_, i) => t(`user_${10_000 + i}`, `s${100 + i}`));
  const links = tables.map((from, i) => ({ from, fromColumns: [`owner_${20_000 + i}`], to: t('orders'), toColumns: ['id'] }));
  const changes = [...tables, t('orders')].map((table): Change => ({ table, kind: 'added', key: null, before: null, after: { id: '1' } }));
  const result: Result = { ...shopResult, checked: changes.map(({ table }) => ({ table, rowsBefore: 0, rowsAfter: 1 })), changes, links, findings: [] };
  const sameSchemas = tables.map((x) => ({ ...x, schema: 'public' }));
  const seen = save(result).links;
  const columnsInNameOrder = seen.toSorted((a, b) => (a.from.schema! < b.from.schema! ? -1 : 1)).map((l) => l.fromColumns[0]);
  assert.notDeepEqual(columnsInNameOrder, links.map((_, i) => `[hidden column ${i + 1}]`));

  // Only the stand-in decides the order when the schema is the same.
  const inOneSchema = save({ ...result,
    checked: result.checked.map((c, i) => ({ ...c, table: sameSchemas[i] ?? c.table })),
    changes: changes.map((c, i) => ({ ...c, table: sameSchemas[i] ?? c.table })),
    links: links.map((l, i) => ({ ...l, from: sameSchemas[i]!, fromColumns: ['id'] })) }).links.map((l) => l.from.name);
  assert.deepEqual(inOneSchema, inOneSchema.toSorted());
  assert.equal(new Set(inOneSchema).size, 30);
});

test('two tables with the same name get clear labels', () => {
  const [first] = shopResult.changes;
  const saved = save({ ...shopResult, changes: [first!, { ...first!, table: t('orders', 'old') }], findings: [] });
  assert.deepEqual(saved.rows.map((r) => r.label), ['old.orders row 1', 'public.orders row 1']);
});

test('names that look like data are recognised, and ordinary names are not', () => {
  for (const name of ['jane@example.test', 'jane＠example.test', 'user_48213', 'call +44 7700 900123', '٠١٢٣٤٥', 'log_9f8e7d6c5b4a39281706', 'x-3f2504e0-4f89-41d3-9a0c', 'n12_34_56_789', 'zz_abcdefabcdefabcd']) assert.ok(looksLikeData(name), name);
  for (const name of ['orders', '_OrderToProduct', 'Order Items', 'events_2026_12_25', 'address2', 'größe', 'feedback_decade', 'oauth2_sha256', 'n12_34_56_78', 'zz_abcdefabcdefabc']) assert.ok(!looksLikeData(name), name);
});

const added = (table: string, after: Row): Change => ({ table: t(table), kind: 'added', key: null, before: null, after });

test('a tick says which hidden columns it also gives away', () => {
  const draft = prepareSave(shopResult);
  const warning = (column: string) => draft.columns.find((c) => `${c.table.name}.${c.column}` === column)!.warning;
  assert.equal(warning('emails.order_id'), 'Ticking this column can also give away hidden values in orders.id, because the database links these columns.');
  assert.match(warning('orders.id')!, / in emails\.order_id, because/);
  assert.equal(warning('orders.total'), null);

  const [orderId, id] = [{ table: t('emails'), column: 'order_id' }, { table: t('orders'), column: 'id' }];
  assert.match(draft.preview([orderId]).warning!, /^The columns you ticked can also give away hidden values in orders\.id,/);
  assert.ok(!JSON.stringify(draft.preview([orderId]).report).includes('give away'), 'a warning names hidden columns, so it must stay out of the report');
  assert.equal(draft.preview([]).warning, null);
  assert.equal(draft.preview([orderId, id]).warning, null, 'nothing is hidden at the other end any more');
});

test('warnings follow chains of links, also through tables that did not change', () => {
  const link = (from: string, fromColumns: string[], to: string, toColumns: string[]) => ({ from: t(from), fromColumns, to: t(to), toColumns });
  const result: Result = {
    ...shopResult, findings: [],
    changes: [
      added('orders', { region: 'eu', customer: 'c1' }), added('visits', { who: 'c1', page: '/' }), added('refunds', { visitor: 'c1' }),
      { table: t('staff'), kind: 'changed', key: { id: 's1' }, before: { id: 's1', boss: 's2', customer: 'c1' }, after: { id: 's1', boss: 's3', customer: 'c1' }, changedColumns: ['boss'] },
    ],
    links: [
      link('orders', ['region', 'customer'], 'customers', ['region', 'id']), link('visits', ['who'], 'customers', ['id']),
      link('refunds', ['visitor'], 'visits', ['who']), link('staff', ['customer'], 'customers', ['id']), link('staff', ['boss'], 'staff', ['id']),
    ],
  };
  const warnings = Object.fromEntries(prepareSave(result).columns.map((c) => [`${c.table.name}.${c.column}`, c.warning?.match(/ in (.*), because/)?.[1] ?? null]));
  assert.deepEqual(warnings, {
    // customers did not change, and staff.customer is not in the report, so neither is named.
    'orders.customer': 'refunds.visitor and visits.who', 'orders.region': null,
    'refunds.visitor': 'orders.customer and visits.who', 'visits.page': null,
    'visits.who': 'orders.customer and refunds.visitor',
    'staff.boss': 'staff.id', 'staff.id': 'staff.boss',
  });
});

test('only the object made here can be saved, and nobody can change it', () => {
  const saved = save(shopResult);
  assertSaved(saved);
  const copies = [{ ...saved }, { ...saved, changes: shopResult.changes }, structuredClone(saved), JSON.parse(JSON.stringify(saved)), Object.create(saved), new Proxy(saved, {}), shopResult, null, 'x'];
  for (const copy of copies) assert.throws(() => assertSaved(copy), /Open the save screen again/);

  const assertFrozen = (value: unknown, where: string): void => {
    if (typeof value !== 'object' || value === null) return;
    assert.ok(Object.isFrozen(value), `${where} can be changed`);
    for (const [k, v] of Object.entries(value)) assertFrozen(v, `${where}.${k}`);
  };
  assertFrozen(saved, 'saved');
  assert.throws(() => Object.assign(saved, { result: shopResult }), TypeError);
  assert.ok(!Object.isFrozen(shopResult.changes), 'the live result is left alone');
});

test('an edit in a table without a key is explained', () => {
  const removed: Change = { table: t('settings'), kind: 'removed', key: null, before: { theme: 'dark' }, after: null };
  const unmatched = (changes: Change[]) => save({ ...shopResult, changes, findings: [] }).unmatched.map((u) => u.message);
  assert.deepEqual(unmatched([removed, added('settings', { theme: 'light' })]),
    ['Rows of settings could not be matched by a key, so an edited row shows as one removed and one added.']);
  assert.deepEqual(unmatched([removed, added('other', { theme: 'light' })]), []);
  assert.deepEqual(unmatched([{ ...removed, key: { theme: 'dark' } }, { ...added('settings', { theme: 'light' }), key: { theme: 'light' } }]), []);
});

test('links keep to changed tables, and hide names that look like data at both ends', () => {
  const link = { from: t('emails'), fromColumns: ['order_id'], to: t('orders'), toColumns: ['id_of_roe@example.test'] };
  const { links } = save({ ...shopResult, links: [link, { ...link, to: t('products') }, { ...link, from: t('products') }] });
  assert.deepEqual(links.map((l) => [l.from.name, l.fromColumns, l.to.name, l.toColumns]), [['emails', ['order_id'], 'orders', ['[hidden column 1]']]]);
});

test('rows go removed, changed, added, and findings follow the labels', () => {
  const [order, stock] = shopResult.changes;
  const removed: Change = { table: t('stock'), kind: 'removed', key: { product_id: '1' }, before: { product_id: '1' }, after: null };
  // Ten of each, so that the random order can't come out right by chance.
  const changes = Array.from({ length: 10 }, () => [{ ...order!, table: t('stock') }, { ...stock! }, { ...removed }]).flat();
  assert.deepEqual(save({ ...shopResult, changes, findings: [] }).rows.map((r) => r.kind), ['removed', 'changed', 'added'].flatMap((kind) => Array<string>(10).fill(kind)));

  const old = (c: Change): Change => ({ ...c, table: t('emails', 'old') });
  const emails = shopResult.changes.slice(2);
  const finding = shopResult.findings[0]!;
  const saved = save({ ...shopResult, changes: [...emails, ...emails.map(old)], findings: [{ ...finding, changes: [0, 1] }, { ...finding, table: t('emails', 'old'), changes: [2, 3] }] });
  assert.deepEqual(saved.findings.map((f) => f.message.split(' got ')[0]), ['old.emails', 'public.emails']);
});

/** A small repeatable random generator, so that a failure can be run again. */
function random(seed: number) {
  let state = seed;
  const next = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let x = Math.imul(state ^ (state >>> 15), 1 | state);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 2 ** 32;
  };
  const below = (n: number): number => Math.floor(next() * n);
  return { below, pick: <T>(from: readonly T[]): T => from[below(from.length)]! };
}
type Random = ReturnType<typeof random>;

const CODES: NotCheckedCode[] = ['hidden-rows', 'locked', 'no-permission', 'too-large', 'too-slow', 'muted', 'other-database', 'unsupported', 'failed'];

function secret(r: Random): string {
  const digits = (n: number): string => Array.from({ length: n }, () => r.below(10)).join('');
  const word = Array.from({ length: 8 + r.below(30) }, () => r.pick([...'ghjkqvwxzGHJKQVWXZ'])).join('');
  return r.pick([() => word, () => `9${digits(9)}`, () => `-${digits(8)}.${digits(3)}`, () => `19${digits(2)}-03-${digits(2)} ${digits(2)}:${digits(2)}:${digits(6)}`,
    () => JSON.stringify({ [word]: [digits(9), null] }), () => `${word}@example.test`, () => `+44 7${digits(9)}`, () => `<i>${word}</i>\n"`])();
}

function randomResult(r: Random): { result: Result; secrets: string[] } {
  const secrets: string[] = [];
  // Some values repeat, or nothing would notice two hidden values being shown as equal.
  const value = (): string => { const s = secrets.length > 0 && r.below(4) === 0 ? r.pick(secrets) : secret(r); secrets.push(s); return s; };
  const differentFrom = (old: Value): string => { const s = value(); return s === old ? differentFrom(old) : s; };
  const maybe = (): Value => (r.below(5) === 0 ? null : value());
  const tables = Array.from({ length: 1 + r.below(4) }, (_, i) => t(`table_${'abcd'[i]}`, r.pick(['public', 'sales'])));
  const changes = tables.flatMap((table): Change[] => {
    const columns = ['id', 'note', 'amount', 'made_at', 'extra'].slice(0, 2 + r.below(4));
    const keyed = r.below(4) > 0;
    const row = (): Row => Object.fromEntries(columns.map((c) => [c, c === 'id' ? value() : maybe()]));
    return Array.from({ length: r.below(6) }, (): Change => {
      const old = row();
      const key = keyed ? { id: old.id! } : null;
      const kind = r.pick(['added', 'removed', 'changed'] as const);
      if (kind === 'added') return { table, kind, key, before: null, after: old };
      if (kind === 'removed') return { table, kind, key, before: old, after: null };
      const changedColumns = columns.slice(1).filter((_, i) => i === 0 || r.below(2) === 0);
      return { table, kind, key, before: old, after: { ...old, ...Object.fromEntries(changedColumns.map((c) => [c, differentFrom(old[c]!)])) }, changedColumns };
    });
  });
  const added = changes.flatMap((c, i) => (c.kind === 'added' ? [i] : []));
  const pair = added.filter((i) => tableId(changes[i]!.table) === tableId(changes[added[0]!]!.table)).slice(0, 2);
  const result: Result = {
    format: FORMAT, database: r.pick(['postgres', 'sqlite']), from: Number(value().replace(/\D/g, '') || 1), to: 1_766_640_000_000 + r.below(1e9),
    checked: tables.map((table) => ({ table, rowsBefore: 1e6 + r.below(1e6), rowsAfter: 1e6 + r.below(1e6) })),
    notChecked: CODES.slice(r.below(9)).map((code) => ({ table: t(`skipped_${code}`), code, reason: `error near ${value()}` })),
    views: ['z_view', 'a_view', 'm_view'].slice(r.below(4)).map((name) => t(name)), changes,
    links: tables.slice(1).map((from) => ({ from, fromColumns: ['note'], to: tables[0]!, toColumns: ['id'] })),
    findings: pair.length === 2 ? [{ rule: 'same-row-added-twice', table: changes[pair[0]!]!.table, changes: pair, message: value() }] : [],
    notes: Array.from({ length: r.below(3) }, value),
  };
  for (const c of result.checked) secrets.push(String(c.rowsBefore), String(c.rowsAfter));
  secrets.push(String(result.to));
  return { result, secrets };
}

/** The names in random results are ordinary ones, so they must all come through unchanged and in order. */
function assertNothingLost(result: Result, saved: SavedResult): void {
  const names = (tables: readonly SavedTable[]): string[] => tables.map(tableName);
  assert.deepEqual(names(saved.checked), names(result.checked.map((c) => c.table)).sort());
  assert.deepEqual(names(saved.views), names(result.views).sort());
  assert.deepEqual(saved.notChecked.map((n) => `${tableName(n.table)} ${n.code}`), result.notChecked.map((n) => `${tableName(n.table)} ${n.code}`).sort());
  assert.ok(saved.notChecked.every((n) => n.reason.length > 5));
  const counts = (rows: readonly { table: SavedTable; kind: string }[]): string[] => rows.map((r) => `${tableName(r.table)} ${r.kind}`).sort();
  assert.deepEqual(counts(saved.rows), counts(result.changes));
}

const each = (count: number, check: (r: Random, seed: number) => void): void => { for (let seed = 1; seed <= count; seed++) check(random(seed), seed); };

test('500 random results: only ticked values appear, and all of them do', () => {
  let ticks = 0;
  each(500, (r, seed) => {
    const { result, secrets } = randomResult(r);
    assert.deepEqual(problems(result, []), []);
    const draft = prepareSave(result, result.checked.slice(1).map((c) => c.table));
    assertAbsent(draft.preview([]).report, secrets, `seed ${seed}: `);
    assertNothingLost(result, draft.preview([]).report);

    const ticked = draft.columns.filter(() => r.below(4) === 0);
    ticks += ticked.length;
    const isTicked = new Set(ticked.map(id));
    const visible = new Set<string>();
    for (const c of result.changes) {
      const columns = c.kind === 'changed' ? [...Object.keys(c.key ?? {}), ...c.changedColumns] : Object.keys(c.before ?? c.after!);
      for (const column of columns.filter((name) => isTicked.has(id({ table: c.table, column: name })))) {
        for (const v of [c.before?.[column], c.after?.[column]]) if (v != null) visible.add(v);
      }
    }
    const saved = draft.preview(ticked).report;
    const shown = saved.rows.flatMap((row) => row.columns.flatMap((c) => [c.before, c.after])).flatMap((c) => (c.state === 'shown' ? [c.value] : []));
    assert.deepEqual(new Set(shown), visible, `seed ${seed}`);
    // Blank the ticked values, so that a hidden value can't be excused by a visible one.
    const blanked = JSON.parse(JSON.stringify(saved, (key, v: unknown) => (key === 'value' ? '' : v))) as SavedResult;
    assertAbsent(blanked, secrets, `seed ${seed}: `);
  });
  assert.ok(ticks > 500, `only ${ticks} ticks were tried`);
});

/** The same result with every unticked value, count, time and sentence replaced. */
function withOtherSecrets(result: Result, isTicked: ReadonlySet<string>, r: Random): Result {
  const other = (row: Row | null, change: Change, twin: Map<string, string>): Row | null => row && Object.fromEntries(Object.entries(row).map(([column, v]) => {
    if (v === null || isTicked.has(id({ table: change.table, column }))) return [column, v];
    const known = `${column} ${v}`;
    if (!twin.has(known)) twin.set(known, secret(r));
    return [column, twin.get(known)!];
  }));
  return {
    ...result, from: r.below(1e9), to: r.below(1e9),
    checked: result.checked.map(({ table }) => ({ table, rowsBefore: r.below(1e9), rowsAfter: r.below(1e9) })),
    notChecked: result.notChecked.map(({ table, code }) => ({ table, code, reason: secret(r) })),
    changes: result.changes.map((c) => {
      const twin = new Map<string, string>();
      return { ...c, key: other(c.key, c, twin), before: other(c.before, c, twin), after: other(c.after, c, twin) } as Change;
    }),
    findings: result.findings.map((f) => ({ ...f, message: secret(r) })), notes: result.notes.map(() => secret(r)),
  };
}

test('300 random results: changing what is hidden changes nothing in the output', () => {
  // This catches leaks that a search can't, such as a length, a type, a sort position or two equal values.
  each(300, (r, seed) => {
    const { result } = randomResult(r);
    const ticked = prepareSave(result).columns.filter(() => r.below(4) === 0);
    const twin = withOtherSecrets(result, new Set(ticked.map(id)), r);
    const [a, b] = [result, twin].map((x) => {
      let n = 0;
      const same = mock.method(crypto, 'randomUUID', () => `${String((n++ * 7919) % 10007).padStart(8, '0')}-0-0-0-0`);
      try { return JSON.stringify(save(x, ticked)); } finally { same.mock.restore(); }
    });
    assert.equal(a, b, `seed ${seed}`);
  });
});

test('columns that seem to hold secrets or personal data are named when ticked', () => {
  for (const name of ['password', 'password_hash', 'encryptedPassword', 'session_key', 'sessionKey', 'api_token', 'apiKey', 'reset_secret', 'otp']) assert.equal(seemsToHold(name), 'secret', name);
  for (const name of ['email', 'customer_email', 'phone', 'firstName', 'last_name', 'birth_date', 'ip']) assert.equal(seemsToHold(name), 'personal', name);
  for (const name of ['id', 'status', 'name', 'total_cents', 'created_at', 'description', 'shipping', 'zip', 'passenger_count', 'compass', 'key']) assert.equal(seemsToHold(name), null, name);
  const people = { schema: 'public', name: 'people' };
  const draft = prepareSave({ format: 1, database: 'postgres', from: 1, to: 2, checked: [{ table: people, rowsBefore: 0, rowsAfter: 1 }], notChecked: [], views: [], links: [], findings: [], notes: [],
    changes: [{ table: people, kind: 'added', key: { id: '1' }, before: null, after: { id: '1', email: 'a@b.c', password: 'x' } }] });
  const tick = (...names: string[]) => draft.preview(names.map((column) => ({ table: people, column }))).warning;
  assert.equal(tick('id'), null);
  assert.match(tick('email', 'password')!, /people\.password may hold a password, a key[^]*people\.email may hold personal data\./);
});
