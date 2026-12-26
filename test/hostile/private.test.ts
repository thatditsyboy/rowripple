// Private values must not be in anything that leaves this computer, in any form, unless their column was ticked.
import assert from 'node:assert/strict';
import type { Database } from '../../src/core/result.ts';
import type { Db } from '../contract/harness.ts';
import { freshPostgres, NO_SERVER, SERVER, type PgDb } from '../contract/postgres-db.ts';
import { freshSqlite } from '../contract/sqlite-db.ts';
import { test } from '../time-limit.ts';
import { decoded } from './markup.ts';
import { watching } from './product.ts';

/** What a person planted, by column. Each text appears nowhere else. */
interface Person { readonly id: string; readonly email: string; readonly phone: string; readonly born: string; readonly salary: string; readonly profile: string; readonly token: string; readonly note: string }
const ANN: Person = { id: '7314159', email: 'ann.secret@private.example', phone: '+44 20 7946 0958', born: '1987-03-14', salary: '91234.56', profile: '{"diagnosis": "asthma-x91"}', token: 'sk_live_Zq8vT2mK', note: 'call Bob <after> 5 & "bring" cash' };
const BEN: Person = { id: '12', email: 'b@q.example', phone: '1', born: '2001-12-31', salary: '3.10', profile: '{"diagnosis": "a much longer text about something else entirely, on purpose"}', token: 'x', note: 'y' };
const COLUMNS = ['id', 'email', 'phone', 'born', 'salary', 'profile', 'token', 'note'] as const;

const sql = (v: string): string => `'${v.replaceAll("'", "''")}'`;
const setup = (p: Person): string => `CREATE TABLE people (id integer PRIMARY KEY, email text, phone text, born date, salary numeric(12, 2), profile text, token text, note text);
  CREATE TABLE audit (what text); INSERT INTO audit VALUES (${sql(p.email)}); CREATE TABLE sessions (id integer PRIMARY KEY, person integer REFERENCES people (id), token text);
  CREATE TABLE ledger (id integer PRIMARY KEY, amount numeric(12, 2)); INSERT INTO ledger VALUES (1, 5)`;
const action = (p: Person): string => `INSERT INTO people VALUES (${COLUMNS.map((c) => sql(p[c])).join(', ')}); UPDATE audit SET what = ${sql(p.token)};
  INSERT INTO sessions VALUES (1, ${p.id}, ${sql(p.token)}); UPDATE ledger SET amount = ${p.salary}; ALTER TABLE audit ADD COLUMN extra text`;

/** The value itself and the ways it could hide in a file. */
const forms = (v: string): string[] => [v, encodeURIComponent(v), Buffer.from(v).toString('base64').replace(/=+$/, ''), Buffer.from(v).toString('hex'), JSON.stringify(v).slice(1, -1)];
const shows = (text: string, v: string): boolean => { const all = `${text}\n${decoded(text)}`; return forms(v).some((f) => f.length > 3 && all.includes(f)); };

for (const [label, fresh, skip] of [['Postgres', freshPostgres, !SERVER && NO_SERVER], ['SQLite', freshSqlite('WAL'), false]] as const) {
  const saved = async (p: Person, use: (screen: Awaited<ReturnType<Parameters<Parameters<typeof watching>[1]>[0]['saveScreen']>>, login: Database) => Promise<void>): Promise<void> => {
    const db: Db = await fresh();
    try {
      await db.run(setup(p));
      // Its own login, whose name and password are part of no other word.
      const login = 'user' in db ? (await (db as PgDb).user('hidden_login', 'SUPERUSER')).database : db.database;
      await watching(login, async (w) => {
        await db.run(action(p));
        await w.press('check');
        await use(await w.saveScreen(), login);
      });
    } finally { await db.close(); }
  };

  test(`${label}: nothing private is in the file, the copy or the save screen, and one tick shows one column`, { skip }, async () => {
    await saved(ANN, async (screen, database) => {
      const none = await screen.save([]);
      for (const text of [screen.html, none.screen, none.file, none.copy, none.copyFrame]) {
        for (const c of COLUMNS) assert.ok(!shows(text, ANN[c]), `${c} is shown although nothing was ticked`);
        for (const name of database.kind === 'postgres' ? [database.database, database.user, database.password()!, `:${database.port}`] : [database.file]) assert.ok(!text.includes(name), 'the address of the database is in a file');
      }
      for (const { name: ticked, tick } of screen.columns) {
        const one = await screen.save([tick]);
        for (const text of [one.file, one.copy]) {
          for (const c of COLUMNS) {
            // The same secret stands in other tables under another name.
            const allowed = c === ticked || (ticked === 'person' && c === 'id') || (ticked === 'what' && ['token', 'email'].includes(c)) || (ticked === 'amount' && c === 'salary');
            assert.ok(allowed || !shows(text, ANN[c]), `ticking ${ticked} also shows ${c}`);
          }
        }
      }
      const all = await screen.save(screen.columns.map((c) => c.tick));
      for (const c of COLUMNS) assert.ok(shows(all.file, ANN[c]), `${c} was ticked, but is not in the file, so this test proves nothing`);
    });
  });

  test(`${label}: with everything hidden, the files of two people with the same changes are the same`, { skip }, async () => {
    const files: string[][] = [];
    for (const p of [ANN, BEN]) await saved(p, async (screen) => { const { file, copy } = await screen.save([]); files.push([file, copy]); });
    assert.deepEqual(files[0], files[1], 'something in the file depends on a hidden value');
  });
}
