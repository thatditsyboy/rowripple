/** The cases for each database. A reader passes the contract when it passes all of its suite. */
import type { Case } from './harness.ts';
import { postgresCases } from './postgres-cases.ts';
import { postgresRareCases } from './postgres-rare-cases.ts';
import type { PgDb } from './postgres-db.ts';
import { sharedCases } from './shared-cases.ts';
import { sqliteBusyCases, sqliteCases, sqliteLetsGo } from './sqlite-cases.ts';
import type { SqliteDb } from './sqlite-db.ts';

export const postgresSuite: Case<PgDb>[] = [...sharedCases, ...postgresCases, ...postgresRareCases];
export const sqliteSuite: Case<SqliteDb>[] = [...sharedCases, ...sqliteCases, sqliteLetsGo];
/** SQLite's older journal mode locks differently, so the cases about writers run there as well. */
export const sqliteJournalSuite: Case<SqliteDb>[] = [
  ...sharedCases.filter((c) => /two programs|left open|nothing is written|rolled back/.test(c.name)), ...sqliteBusyCases, sqliteLetsGo,
];
