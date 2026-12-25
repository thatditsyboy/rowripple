// HEAVY: moves gigabytes and needs about 2 GB of memory. Runs only when ROWRIPPLE_TEST_HEAVY is set.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { load } from './harness.ts';
import { freshPostgres, NO_SERVER, SERVER } from './postgres-db.ts';

const skip = !process.env['ROWRIPPLE_TEST_HEAVY'] ? 'heavy: set ROWRIPPLE_TEST_HEAVY to run it' : !SERVER && NO_SERVER;
const reader = await load('readers/postgres/index.ts', 'openPostgres');

/** Values that Postgres stores in little space, but that are large once they are sent. */
const TABLES: Record<string, string> = {
  'one value too long for a JavaScript string': "CREATE TABLE big (id integer PRIMARY KEY, v bytea); INSERT INTO big VALUES (1, convert_to(repeat('x', 280000000), 'UTF8'))",
  'many short rows, then wide ones': "CREATE TABLE big (id integer PRIMARY KEY, v text); INSERT INTO big SELECT g, 'short' FROM generate_series(1, 10100) g; INSERT INTO big SELECT g, repeat('x', 1000000) FROM generate_series(10101, 12100) g",
};

async function readApart(which: string, sql: string): Promise<{ read: string[]; notChecked: [string, string][] }> {
  const db = await freshPostgres();
  try {
    await db.run(`${sql}; CREATE TABLE plain (id integer)`);
    const args = ['--max-old-space-size=1200', path.join(import.meta.dirname, 'heavy-child.ts'), JSON.stringify({ ...db.database, password: db.database.password(), which })];
    // The arguments hold the password of the test server, so an error only passes on how the program ended.
    const { stdout } = await promisify(execFile)(process.execPath, args, { timeout: 60_000 }).catch((error: { code?: unknown; signal?: unknown }) => {
      throw new Error(`the program ended without a result (${error.signal ?? error.code})`);
    });
    return JSON.parse(stdout);
  } finally { await db.close(); }
}

for (const [name, sql] of Object.entries(TABLES)) {
  const expectNamed = async (which: string): Promise<void> => {
    const { read, notChecked } = await readApart(which, sql);
    assert.deepEqual(read, ['plain'], 'the small table must still be read');
    assert.deepEqual(notChecked.map(([table]) => table), ['big'], 'the large table must be named');
    assert.match(notChecked[0]![1], /^too-(large|slow)$/);
  };
  test(`heavy: a right reader passes: ${name}`, { skip }, () => expectNamed('simple'));
  test(`heavy: caught: a reader without a size limit: ${name}`, { skip }, () => assert.rejects(expectNamed('greedy'), /ended without a result/));
  test(`heavy: Postgres reader: ${name}`, { skip: skip || ('missing' in reader && reader.missing) }, () => expectNamed('product'));
}
