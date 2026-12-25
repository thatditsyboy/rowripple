/**
 * Random databases and changes, checked against a record that the test keeps by itself.
 *
 * `npm test` plays a few fixed stories. For more, set ROWRIPPLE_GENERATED_RUNS to a number.
 * ROWRIPPLE_GENERATED_SEED chooses the first seed, so a failure can be repeated.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { limited } from '../contract/deadline.ts';
import { load, productComparer, runCase, within, type Comparer, type Db, type Open } from '../contract/harness.ts';
import { plainCompare } from '../contract/plain-compare.ts';
import { freshPostgres, NO_SERVER, SERVER } from '../contract/postgres-db.ts';
import { openSimpleSqlite } from '../contract/simple-sqlite.ts';
import { freshSqlite } from '../contract/sqlite-db.ts';
import { shrink } from './shrink.ts';
import { play, storyFrom, type Story } from './story.ts';

const RUNS = Number(process.env['ROWRIPPLE_GENERATED_RUNS'] ?? 0);
const FIRST = Number(process.env['ROWRIPPLE_GENERATED_SEED'] ?? 1);

/** Milliseconds. Most stories take less than one second. */
const STORY_LIMIT = 30_000;
const SHRINK_LIMIT = 60_000;

interface Setup { fresh: () => Promise<Db>; open: Open; comparers: Map<string, Comparer> }
const tell = ({ fresh, open, comparers }: Setup, story: Story, log: string[]): Promise<void> =>
  within(STORY_LIMIT, 'this story', runCase(fresh, { name: 'story', run: (trial) => play(story, trial, log) }, open, comparers));

const repeat = (seed: number): string => `ROWRIPPLE_GENERATED_SEED=${seed} ROWRIPPLE_GENERATED_RUNS=1`;

/** Plays the story of a seed. If it fails, says so with the shortest story that fails in the same way. */
async function playSeed(setup: Setup, seed: number): Promise<void> {
  const failure = (story: Story, log: string[] = []): Promise<Error | undefined> => tell(setup, story, log).then(() => undefined, (error: Error) => error);
  const heading = (error: Error | undefined): string | undefined => error?.message.split('\n')[0];
  const story = storyFrom(seed);
  const told: string[] = [];
  const first = await failure(story, told);
  if (!first) return;
  // Every shorter version of a story that hangs would hang as well.
  if (/took longer than/.test(first.message)) assert.fail(`seed ${seed} hangs. Repeat it with ${repeat(seed)}\n\nThe last steps (connection: SQL):\n${told.slice(-5).join('\n')}\n\n${first.message}`);
  const end = Date.now() + SHRINK_LIMIT;
  const short = await shrink(story, async (s) => Date.now() < end && heading(await failure(s)) === heading(first), 150);
  const log: string[] = [];
  const last = await failure(short, log) ?? first;
  assert.fail(`seed ${seed} fails. Repeat it with ${repeat(seed)}\n\nShortest story (connection: SQL):\n${log.join('\n')}\n\n${last.message}`);
}

const comparers = new Map(await productComparer());
const postgres = await load<Open>('readers/postgres/index.ts', 'openPostgres');
const sqlite = await load<Open>('readers/sqlite/index.ts', 'openSqlite');
const noComparer = comparers.size === 0 && 'src/core/compare.ts does not exist yet';

for (const [label, found, fresh, usual, skip] of [
  ['Postgres', postgres, freshPostgres, 20, !SERVER && NO_SERVER],
  ['SQLite, WAL journal', sqlite, freshSqlite('WAL'), 60, false],
  ['SQLite, older journal', sqlite, freshSqlite('DELETE'), 20, false],
] as const) {
  const runs = RUNS || usual;
  test(`${label}: ${runs} random stories from seed ${FIRST} match the record`, { skip: ('missing' in found && found.missing) || noComparer || skip }, async () => {
    // Each story has its own limit, so a long run may take as long as it needs.
    for (let seed = FIRST; seed < FIRST + runs; seed++) await limited(`${label}, seed ${seed}`, STORY_LIMIT * 2 + SHRINK_LIMIT * 2, () => playSeed({ fresh, open: (found as { value: Open }).value, comparers }, seed));
  });
}

// ---- The test of the test ----

const simple = (compare: Comparer): Setup => ({ fresh: freshSqlite('WAL'), open: openSimpleSqlite, comparers: new Map([['a comparer', compare]]) });

test('the same seed always tells the same story', async () => {
  const [one, two]: [string[], string[]] = [[], []];
  await tell(simple(plainCompare), storyFrom(7), one);
  await tell(simple(plainCompare), storyFrom(7), two);
  assert.ok(one.length > 15);
  assert.deepEqual(one, two);
});

test('a mistake is found, and its story is made short', async () => {
  const forgetsRemoved: Comparer = (before, after) => { const r = plainCompare(before, after); return { ...r, changes: r.changes.filter((c) => c.kind !== 'removed') }; };
  const find = async (): Promise<string> => {
    for (let seed = 1; seed <= 20; seed++) {
      const message = await playSeed(simple(forgetsRemoved), seed).then(() => '', (error: Error) => error.message);
      if (message) return message;
    }
    return assert.fail('20 stories did not notice that removed rows are missing');
  };
  const message = await find();
  assert.match(message, /ROWRIPPLE_GENERATED_SEED=\d+/);
  assert.ok(message.split('\n').filter((l) => /^\d: /.test(l)).length <= 8, `the story is still long:\n${message}`);
  assert.equal(await find(), message, 'the same seed gave another story');
});
