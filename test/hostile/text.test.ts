// Names and values that try to become markup, a script, a protocol line or a terminal command, on every surface.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type { Database, Result } from '../../src/core/result.ts';
import { resultText } from '../../src/outputs/terminal/index.ts';
import type { Db } from '../contract/harness.ts';
import { freshPostgres, NO_SERVER, SERVER } from '../contract/postgres-db.ts';
import { freshSqlite } from '../contract/sqlite-db.ts';
import { test } from '../time-limit.ts';
import { parse, type Markup } from './markup.ts';
import { literal, PAYLOADS, quoted } from './payloads.ts';
import { rowripple, watching } from './product.ts';

/** A name with a payload in it that the database accepts: not too long, and different from the others. */
const NAMES = PAYLOADS.map((p) => p.replaceAll('\0', ''));

/** Every place a name or value can reach: changed, created, dropped, unreadable and keyless tables, views, links, findings and notes. */
const setup = (db: Db): string => [
  ...NAMES.map((n) => `CREATE TABLE ${quoted(n)} (id integer PRIMARY KEY, ${quoted(`${n}.`)} text, extra text); INSERT INTO ${quoted(n)} VALUES (1, ${literal(n)}, 'x')`),
  ...NAMES.map((n) => `CREATE VIEW ${quoted(`v${n}`)} AS SELECT 1 AS one`),
  `CREATE TABLE ${quoted(`gone${NAMES[0]}`)} (id integer)`,
  `CREATE TABLE ${quoted(`emails${NAMES[1]}`)} (id integer PRIMARY KEY, ${quoted(`${NAMES[1]}`)} text)`,
  `CREATE TABLE ${quoted(`loose${NAMES[2]}`)} (a text); INSERT INTO ${quoted(`loose${NAMES[2]}`)} VALUES ('old')`,
  `CREATE TABLE ${quoted(`child${NAMES[4]}`)} (id integer PRIMARY KEY, up integer REFERENCES ${quoted(NAMES[0]!)} (id))`,
  db.kind === 'postgres'
    ? `CREATE SCHEMA ${quoted(NAMES[1]!)}; CREATE TABLE ${quoted(NAMES[1]!)}.${quoted(NAMES[0]!)} (id integer PRIMARY KEY); CREATE DOMAIN ${quoted(`d${NAMES[0]}`)} AS text;
      CREATE FOREIGN DATA WRAPPER far; CREATE SERVER far FOREIGN DATA WRAPPER far; CREATE FOREIGN TABLE ${quoted(`far${NAMES[1]}`)} (id integer) SERVER far`
    : `CREATE VIRTUAL TABLE ${quoted(`far${NAMES[1]}`)} USING fts5(body, content='')`,
].join(';\n');
const action = (db: Db): string => [
  ...NAMES.map((n) => `UPDATE ${quoted(n)} SET ${quoted(`${n}.`)} = ${literal(`${n}!`)}; INSERT INTO ${quoted(n)} VALUES (2, ${literal(n)}, NULL)`),
  `DROP TABLE ${quoted(`gone${NAMES[0]}`)}; CREATE TABLE ${quoted(`new${NAMES[0]}`)} (id integer)`,
  `INSERT INTO ${quoted(`emails${NAMES[1]}`)} VALUES (1, 'same text'), (2, 'same text')`,
  `UPDATE ${quoted(`loose${NAMES[2]}`)} SET a = ${literal(NAMES[2]!)}`, `INSERT INTO ${quoted(`child${NAMES[4]}`)} VALUES (1, 1)`,
  `ALTER TABLE ${quoted(NAMES[3]!)} ADD COLUMN ${quoted(`more${NAMES[3]}`)} text`,
  ...(db.kind === 'postgres' ? [`INSERT INTO ${quoted(NAMES[1]!)}.${quoted(NAMES[0]!)} VALUES (1)`, `ALTER TABLE ${quoted(NAMES[2]!)} ALTER extra TYPE ${quoted(`d${NAMES[0]}`)}`] : []),
].join(';\n');

const TAGS = new Set(('html head meta title style body main div p b strong i em bdi span wbr h1 h2 h3 h4 ul li dl dt dd table thead tbody tr th td a form input button label fieldset legend section header details summary '
  + 'del ins code sub br iframe textarea script').split(' '));
const ATTRIBUTES = new Set(('lang charset name content http-equiv class id role href target rel method action type value aria-label title open data-key data-place scope colspan checked hidden sandbox src readonly rows formaction alt').split(' '));

function assertHarmless(html: string, where: string, policy: string | null): Markup {
  const page = parse(html);
  assert.equal(page.comments, 0, `${where}: a comment was opened`);
  for (const { name, attributes } of page.tags) {
    assert.ok(TAGS.has(name), `${where}: <${name}> is not ours`);
    for (const [attribute, value] of attributes) {
      assert.ok(ATTRIBUTES.has(attribute), `${where}: <${name} ${attribute}> is not ours`);
      if (attribute === 'href') assert.match(value, /^(#[\w-]+|save|save-previous|\.\/)$/, `${where}: a link leads elsewhere`);
      if (attribute === 'src') assert.match(value, /^preview-[\w-]+$/, `${where}: something is loaded from elsewhere`);
      if (attribute === 'action' || attribute === 'formaction') assert.match(value, /^(check|next|mute|unmute|normal|save|file)$/);
    }
  }
  for (const script of page.scripts) assert.ok(policy?.includes(createHash('sha256').update(script).digest('base64')), `${where}: a script that is not ours`);
  assert.ok(!page.tags.some((t) => t.name === 'script') || page.scripts.length === 1, `${where}: more than one script`);
  assert.doesNotMatch(html, /[\0-\x08\x0b\x0c\x0e-\x1f]/, `${where}: control characters`);
  return page;
}

/** Control characters have no picture, so the page shows a sign instead. */
const seen = (text: string): string => text.replace(/[\0-\x08\x0b-\x1f\x7f]/g, '\uFFFD');
const plainText = (s: string): string => s.replace(/\s+/g, ' ');

for (const [label, fresh, skip] of [['Postgres', freshPostgres, !SERVER && NO_SERVER], ['SQLite', freshSqlite('WAL'), false]] as const) {
  test(`${label}: hostile names and values stay text on the live page, in its events and in saved files`, { skip }, async () => {
    const db: Db = await fresh();
    try {
      await db.run(setup(db));
      await watching(db.database, async (w) => {
        await db.run(action(db));
        await w.press('check');
        const policyOf = async (place: string): Promise<string | null> => (await fetch(w.address + place)).headers.get('content-security-policy');
        const pagePolicy = await policyOf('');

        const page = assertHarmless(await w.page(), 'live page', pagePolicy);
        for (const n of NAMES) assert.ok(plainText(page.text).includes(plainText(seen(n))), `the live page does not show ${JSON.stringify(n)} as it is`);

        const events = await w.events();
        // One message, whatever line breaks the names hold.
        assert.match(events, /^data: [^\r\n]*\n\n$/);
        for (const [part, html] of Object.entries(JSON.parse(events.slice(6)) as Record<string, string>)) assertHarmless(html, `event ${part}`, pagePolicy);

        // The same names once more as muted, background and previous tables.
        const ids = [...parse(await w.page()).tags].flatMap((t) => (t.name === 'input' && t.attributes.get('name') === 'table' ? t.attributes.get('value')! : []));
        assert.ok(ids.length >= NAMES.length);
        await w.press('mute', { table: ids[0]! });
        await w.press('next');
        assertHarmless(await w.page(), 'live page afterwards', pagePolicy);
        await w.press('unmute', { table: ids[0]! });

        await db.run(NAMES.map((n) => `UPDATE ${quoted(n)} SET ${quoted(`${n}.`)} = 'again'`).join(';'));
        await db.run(`INSERT INTO ${quoted(`emails${NAMES[1]}`)} VALUES (3, 'same text'), (4, 'same text'); UPDATE ${quoted(`loose${NAMES[2]}`)} SET a = 'other'`);
        await w.press('check');
        const screen = await w.saveScreen();
        assertHarmless(screen.html, 'save screen', await policyOf('save'));
        for (const ticks of [[], screen.columns.map((c) => c.tick)]) {
          const saved = await screen.save(ticks);
          assert.equal(saved.file, saved.preview, 'the file is not what the preview showed');
          assertHarmless(saved.screen, 'save screen with ticks', await policyOf('save'));
          const report = assertHarmless(saved.file, 'saved file', null);
          assertHarmless(saved.copy, 'copied text', null);
          assertHarmless(saved.copyFrame, 'frame of the copied text', null);
          // The fixed sentences hold table names too.
          assert.match(report.text, /Look here: emails"><img src=x onerror=boom\(\)> got 2 rows/);
          assert.match(report.text, /Rows of loose'><svg onload=boom\(\)> could not be matched by a key/);
          assert.doesNotMatch(saved.copy.replaceAll(/<code>[^]*?<\/code>/g, ''), /[@#]\w|\]\(|~~/, 'something outside <code> could mention or link');
          assert.match(saved.headers.get('content-disposition')!, /^attachment; filename="rowripple-report-[\d-]+\.html"$/);
        }
      });
    } finally { await db.close(); }
  });

  test(`${label}: hostile names and values can't steer a terminal, and the JSON holds them unchanged`, { skip }, async () => {
    const db: Db = await fresh();
    const folder = mkdtempSync(path.join(os.tmpdir(), 'rowripple-hostile-'));
    try {
      await db.run(setup(db));
      const file = path.join(folder, 'result.json');
      const { command, args } = change(db.database, action(db));
      const ended = await rowripple(['run', '--db', addressOf(db.database), '--json', file, '--', command, ...args]);
      assert.equal(ended.code, 0, ended.err);
      assertPlain(ended.err);
      assertPlain(ended.out);
      const json = readFileSync(file, 'utf8');
      assert.doesNotMatch(json, /(?!\n)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u, 'the JSON holds invisible characters');
      const result = JSON.parse(json) as Result;
      for (const n of NAMES) {
        const row = result.changes.find((c) => c.table.name === n && c.table.schema !== NAMES[1] && c.kind === 'added');
        assert.ok(row, `the JSON has no added row of ${JSON.stringify(n)}`);
        assert.equal(row.after![`${n}.`], n);
      }
      // The terminal cuts long lists, so each table is also written alone.
      for (const n of NAMES) assertPlain(resultText({ ...result, changes: result.changes.filter((c) => c.table.name === n), findings: [] }, { colour: false }));
      assertPlain(resultText({ ...result, changes: result.changes.filter((c) => c.table.name.startsWith('emails')), findings: result.findings.map((f) => ({ ...f, changes: [0, 1] })) }, { colour: false }));
    } finally { await db.close(); rmSync(folder, { recursive: true }); }
  });
}

function assertPlain(text: string): void {
  assert.doesNotMatch(text, /[\0-\x09\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/, 'a character could move the cursor, change colours or turn the text around');
  assert.doesNotMatch(text, /^(9 rows changed|Note: safe|event:|data:)/m, 'a value forged a line of its own');
}

const addressOf = (database: Database): string => (database.kind === 'sqlite' ? database.file
  : `postgres://${encodeURIComponent(database.user)}:${encodeURIComponent(database.password()!)}@${database.hosts[0]}:${database.port}/${database.database}`);

/** A command that runs SQL, as an app would. */
function change(database: Database, sql: string): { command: string; args: string[] } {
  const code = database.kind === 'sqlite' ? 'new (require("node:sqlite").DatabaseSync)(process.argv[1]).exec(process.argv[2])'
    : `const pg = require(${JSON.stringify(path.resolve(import.meta.dirname, '../../node_modules/pg'))}); const c = new pg.Client(process.argv[1]); c.connect().then(() => c.query(process.argv[2])).then(() => c.end())`;
  return { command: process.execPath, args: ['--no-warnings', '-e', code, addressOf(database), sql] };
}

test('an error that names a hostile table does not steer the terminal', async () => {
  // The last guard against a wrong result names tables as the database does. It ends `run` with that message.
  const run = pathToFileURL(path.resolve(import.meta.dirname, '../../src/cli/run.ts')).href;
  const code = `const { run } = await import(process.argv[1]);
    const read = async () => { throw new Error('RowRipple found a mistake in its own result: ' + process.argv[2] + ' is missing.'); };
    await run(['--', process.execPath, '--version'], { choose: async () => ({ kind: 'sqlite', file: '/none' }), open: async () => ({ read, close: async () => {} }) });`;
  for (const payload of PAYLOADS) {
    const { stderr } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', code, run, payload]);
    assertPlain(stderr);
  }
});
