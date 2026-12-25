// The contract for the Postgres reader.
import { test } from 'node:test';
import { load, productComparer, runIn, type Open } from './harness.ts';
import { plainCompare } from './plain-compare.ts';
import { freshPostgres, NO_SERVER, SERVER } from './postgres-db.ts';
import { postgresSuite } from './suites.ts';

const reader = await load<Open>('readers/postgres/index.ts', 'openPostgres');
const comparers = new Map([['the test comparer', plainCompare], ...await productComparer()]);
const skip = 'missing' in reader ? reader.missing : !SERVER && NO_SERVER;

for (const c of postgresSuite) test(`Postgres reader: ${c.name}`, { skip }, (test) => runIn(test, freshPostgres, c, (reader as { value: Open }).value, comparers));
