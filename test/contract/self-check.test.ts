// Tests the contract itself: a right reader passes every case, and every wrong reader is caught.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { limited } from './deadline.ts';
import { CASE_LIMIT, limits, OlderServer, runCase, type Case, type Db, type Open } from './harness.ts';
import { plainCompare } from './plain-compare.ts';
import { freshPostgres, NO_SERVER, SERVER } from './postgres-db.ts';
import { openSimplePostgres } from './simple-postgres.ts';
import { openSimpleSqlite } from './simple-sqlite.ts';
import { freshSqlite } from './sqlite-db.ts';
import { sqliteBusyCases } from './sqlite-cases.ts';
import { postgresSuite, sqliteJournalSuite, sqliteSuite } from './suites.ts';
import { wrongPostgres, wrongPostgresAnswers, wrongReaders, wrongSqlite, wrongSqliteAnswers, type Wrong } from './wrong-readers.ts';

// The simple readers are fast, so a hanging one is noticed sooner here.
limits.read = 6_000;
const comparers = new Map([['the test comparer', plainCompare]]);

function selfCheck<D extends Db>(label: string, skip: string | false, fresh: () => Promise<D>, suite: Case<D>[], open: Open, wrong: Wrong[]): void {
  for (const c of suite) test(`${label}: a right reader passes: ${c.name}`, { skip }, (t) => limited(c.name, CASE_LIMIT, () => runCase(fresh, c, open, comparers)).catch((e: unknown) => { if (e instanceof OlderServer) t.skip(e.message); else throw e; }));

  for (const w of wrong) {
    test(`${label}: caught: a reader that ${w.does}`, { skip }, (t) => limited(w.does, 2 * CASE_LIMIT, async () => {
      for (const [name, message] of Object.entries(w.caughtBy)) {
        const c = suite.find((x) => x.name === name);
        assert.ok(c, `there is no case called "${name}"`);
        const failure = await runCase(fresh, c, w.wrap?.(open) ?? open, w.compare ? new Map([['a wrong comparison', w.compare]]) : comparers).then(() => undefined, (error: Error) => error);
        if (failure instanceof OlderServer) { t.skip(failure.message); continue; }
        assert.ok(failure, `"${name}" did not notice it`);
        assert.match(failure.message, message, `"${name}" failed for another reason`);
      }
    }));
  }

  test(`${label}: every case catches at least one wrong reader`, () => {
    const useful = new Set(wrong.flatMap((w) => Object.keys(w.caughtBy)));
    assert.deepEqual(suite.map((c) => c.name).filter((name) => !useful.has(name)), []);
  });
}

selfCheck('Postgres', !SERVER && NO_SERVER, freshPostgres, postgresSuite, openSimplePostgres, [
  ...wrongReaders, ...wrongPostgresAnswers,
  ...wrongPostgres.map(({ faults, ...w }): Wrong => ({ ...w, wrap: () => (database) => openSimplePostgres(database, faults) })),
]);

const inside = wrongSqlite.map(({ faults, ...w }): Wrong => ({ ...w, wrap: () => (database) => openSimpleSqlite(database, faults) }));
const invents = wrongReaders.find((w) => w.does === 'invents a row at each reading')!;
const JOURNAL_ONLY = inside.filter((w) => Object.keys(w.caughtBy).every((name) => sqliteBusyCases.some((c) => c.name === name)));
selfCheck('SQLite', false, freshSqlite('WAL'), sqliteSuite, openSimpleSqlite, [...wrongReaders, ...wrongSqliteAnswers, ...inside.filter((w) => !JOURNAL_ONLY.includes(w))]);
selfCheck('SQLite, older journal', false, freshSqlite('DELETE'), sqliteJournalSuite, openSimpleSqlite, [
  { ...invents, caughtBy: Object.fromEntries(Object.entries(invents.caughtBy).filter(([name]) => sqliteJournalSuite.some((c) => c.name === name))) }, ...inside.filter((w) => ['holds a transaction open', 'leaves a mark in the database'].includes(w.does)), ...JOURNAL_ONLY,
]);
