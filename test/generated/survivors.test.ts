/** Mistakes that were planted in the code and that no other test noticed. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Reader } from '../../src/core/result.ts';
import { followSignal } from '../../src/session/activity.ts';
import { TIMING } from '../../src/session/index.ts';
import { limited } from '../contract/deadline.ts';
import { CASE_LIMIT, load, read, runCase, sleep, type Db } from '../contract/harness.ts';
import { freshPostgres, NO_SERVER, SERVER } from '../contract/postgres-db.ts';
import { freshSqlite } from '../contract/sqlite-db.ts';

/** Both readers take their limits second, only for tests: one in bytes, the other with its time limits. */
type OpenLimited = (database: Db['database'], limits: unknown) => Promise<Reader>;
const MEMORY = 30_000;
const postgres = await load<OpenLimited>('readers/postgres/index.ts', 'openPostgres');
const sqlite = await load<OpenLimited>('readers/sqlite/index.ts', 'openSqlite');

for (const [label, found, fresh, skip, limits] of [
  ['Postgres', postgres, freshPostgres, !SERVER && NO_SERVER, { memory: MEMORY, table: 3000, reading: 10_000, locks: 2000 }],
  ['SQLite', sqlite, freshSqlite('WAL'), false, MEMORY],
] as const) {
  const name = `${label}: a table that is too large does not use up the memory meant for the next ones`;
  test(name, { skip: ('missing' in found && found.missing) || skip }, () => limited(name, CASE_LIMIT, () => runCase<Db>(fresh, { name, async run(t) {
    const rows = (n: number): string => Array.from({ length: n }, (_, i) => `(${i}, '${'x'.repeat(100)}')`).join(',');
    await t.db.run(`CREATE TABLE a_large (id integer, v text); INSERT INTO a_large VALUES ${rows(900)}; CREATE TABLE b_small (id integer, v text); INSERT INTO b_small VALUES ${rows(80)}`);
    const { tables, notChecked } = await read(await t.open());
    assert.deepEqual(notChecked.map((n) => [n.table.name, n.code]), [['a_large', 'too-large']]);
    assert.deepEqual(tables.map((x) => [x.table.name, x.rows.length]), [['b_small', 80]]);
  } }, (database) => (found as { value: OpenLimited }).value(database, limits), new Map())));
}

test('a signal that comes back counts as activity, because nobody looked in between', () => limited('signal', 10_000, async () => {
  const heard: string[] = [];
  const stop = new AbortController();
  let opened = 0;
  const open = async (): Promise<{ look(): Promise<string>; close(): Promise<void> }> => {
    const isFirst = ++opened === 1;
    let looks = 0;
    // The snapshot looks the same afterwards, so only the gap itself can tell.
    return { look: async () => { if (isFirst && ++looks > 1) throw new Error('lost'); return 'same'; }, close: async () => {} };
  };
  const pause = async (ms: number): Promise<void> => { await sleep(ms); stop.signal.throwIfAborted(); };
  await followSignal(open, { moved: () => heard.push('moved'), lost: () => heard.push('lost'), crowded: () => heard.push('crowded'), found: () => heard.push('found') }, { ...TIMING, look: 5, retry: 5 }, pause, stop.signal);
  for (let i = 0; i < 200 && !heard.includes('found'); i++) await sleep(5);
  stop.abort();
  assert.deepEqual(heard, ['lost', 'found', 'moved']);
}));
