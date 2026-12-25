// The contract for the SQLite reader.
import { test } from 'node:test';
import { limited } from './deadline.ts';
import { CASE_LIMIT, load, productComparer, runIn, type Open } from './harness.ts';
import { plainCompare } from './plain-compare.ts';
import { freshSqlite } from './sqlite-db.ts';
import { sqliteJournalSuite, sqliteSuite } from './suites.ts';

const reader = await load<Open>('readers/sqlite/index.ts', 'openSqlite');
const comparers = new Map([['the test comparer', plainCompare], ...await productComparer()]);
const skip = 'missing' in reader && reader.missing;

for (const [mode, suite] of [['WAL', sqliteSuite], ['DELETE', sqliteJournalSuite]] as const) {
  for (const c of suite) test(`SQLite reader, ${mode} journal: ${c.name}`, { skip }, (test) => limited(c.name, CASE_LIMIT, () => runIn(test, freshSqlite(mode), c, (reader as { value: Open }).value, comparers)));
}
