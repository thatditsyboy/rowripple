// The product's comparer, behind a simple reader that is known to be right.
import { test } from 'node:test';
import { limited } from './deadline.ts';
import { CASE_LIMIT, productComparer, runCase } from './harness.ts';
import { openSimpleSqlite } from './simple-sqlite.ts';
import { freshSqlite } from './sqlite-db.ts';
import { sqliteSuite } from './suites.ts';

const product = new Map(await productComparer());
const skip = product.size === 0 && 'src/core/compare.ts does not exist yet';

for (const c of sqliteSuite) test(`src/core/compare.ts: ${c.name}`, { skip }, () => limited(c.name, CASE_LIMIT, () => runCase(freshSqlite('WAL'), c, openSimpleSqlite, product)));
