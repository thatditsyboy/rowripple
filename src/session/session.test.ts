import assert from 'node:assert/strict';
import { afterEach } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { NoRoom, tableId, type Reader, type Reading, type ReadOptions, type TableRef, type Value } from '../core/result.ts';
import { ActionLog, newRows, trusted } from './action.ts';
import { startSession, TIMING, type Session } from './index.ts';
import { tablesCalled } from './named.ts';
import { test } from '../../test/time-limit.ts';

/** The real times, 20 times faster. */
const FAST: typeof TIMING = { look: 5, idleAfter: 3000, idleLook: 50, retry: 30, crowdedRetry: 200, quietWatch: 150, quiet: 50, patience: 250, timer: 100, longestRest: 500, quickReading: 100 };
const open: Session[] = [];
afterEach(() => { for (const s of open.splice(0)) s.close(); });
const table = (name: string): TableRef => ({ schema: null, name });

/** A made-up database. Tests change its rows and say when the signal moves. */
function fake(options: { signal?: boolean; takes?: number } = {}) {
  const db = {
    tables: { orders: ['1'], jobs: [] } as Record<string, string[]>, keyed: true, takes: options.takes ?? 1,
    reads: 0, refused: 0, busy: 0, looks: 0, slow: [] as string[], down: false, crowded: false, tries: 0, spoil: false, moves: 0, signals: 0, readAt: [] as number[], asked: [] as ReadOptions[],
    save(name: string, ...ids: string[]) { db.tables[name] = [...db.tables[name]!, ...ids]; db.moves++; },
  };
  const read = async (asked: ReadOptions = {}): Promise<Reading> => {
    assert.equal(db.busy++, 0, 'two readings ran at once');
    if (db.crowded) { db.busy--; db.refused++; throw new NoRoom('no room'); }
    db.reads++; db.readAt.push(performance.now()); db.asked.push(asked);
    const muted = new Set((asked.muted ?? []).map(tableId));
    const patient = new Set((asked.noTimeLimit ?? []).map(tableId));
    const isSlow = (t: TableRef): boolean => db.slow.includes(t.name) && !patient.has(tableId(t));
    const all = Object.entries(db.tables).map(([name, ids]) => ({ table: table(name), columns: ['id'], key: db.keyed ? ['id'] : [], rows: ids.map((id): Value[] => [id]) }));
    const at = Date.now();
    await sleep(db.takes);
    db.busy--;
    if (db.down) throw new Error('The database is down.');
    // Not checked, but without a reason: our own check must refuse this.
    if (db.spoil) return { database: 'sqlite', at, tables: [], links: [], views: [], notes: [], notChecked: [{ table: table('orders'), code: 'muted', reason: ' ' }] };
    return {
      database: 'sqlite', at, tables: all.filter((t) => !muted.has(tableId(t.table)) && !isSlow(t.table)), links: [], views: [], notes: [],
      notChecked: all.flatMap((t): Reading['notChecked'] => (muted.has(tableId(t.table)) ? [{ table: t.table, code: 'muted', reason: 'you chose to stop checking it' }]
        : isSlow(t.table) ? [{ table: t.table, code: 'too-slow', reason: 'too slow' }] : [])),
    };
  };
  const reader: Reader = { read, async close() {} };
  if (options.signal !== false) {
    reader.openSignal = async () => {
      db.tries++;
      if (db.down) throw new Error('down');
      if (db.crowded) throw new NoRoom();
      db.signals++;
      return { async look() { db.looks++; if (db.down) throw new Error('down'); if (db.crowded) throw new NoRoom(); return String(db.moves); }, async close() { db.signals--; } };
    };
  }
  return { db, reader };
}
function begin(reader: Reader): Session { const s = startSession(reader, FAST); open.push(s); return s; }
const ids = (s: Session, which: 'action' | 'previous' = 'action') => s.state()[which]?.result.changes.map((c) => Object.values(c.after ?? c.before)[0]);
async function until(what: string, done: () => boolean, limit = 3000): Promise<void> {
  for (const end = performance.now() + limit; performance.now() < end; await sleep(2)) if (done()) return;
  assert.fail(`never happened: ${what}`);
}

test('ready after a quiet watch; a save then shows by itself, after a quiet moment', async () => {
  const { db, reader } = fake();
  const began = performance.now();
  const s = begin(reader);
  assert.deepEqual([s.state().phase, s.state().start], ['getting-ready', null]);
  await s.ready;
  assert.ok(performance.now() - began >= FAST.quietWatch);
  assert.deepEqual([s.state().phase, s.state().watching, s.state().action, db.reads], ['ready', 'signal', null, 1]);
  await sleep(200);
  assert.deepEqual([db.reads, s.state().action], [1, null], 'read without any activity');
  const saved = performance.now();
  db.save('orders', '2');
  await until('the row', () => s.state().action !== null);
  assert.deepEqual([ids(s), s.state().action!.later, s.state().action!.background, db.reads], [['2'], [null], [false], 2]);
  assert.ok(db.readAt[1]! - saved >= FAST.quiet);
  await sleep(300);
  assert.equal(db.reads, 2, 'read again without new activity');
});

test('activity that never stops is read after a while, and never without a pause', async () => {
  const { db, reader } = fake({ takes: 100 });
  const s = begin(reader);
  const noise = setInterval(() => { db.moves++; }, 5);
  try {
    await s.ready;
    db.reads = 0; db.readAt = [];
    db.save('orders', '2');
    await until('the row', () => ids(s)?.length === 1);
    await sleep(2000);
    // A reading takes 100 here, so it is followed by a rest of 400.
    assert.ok(db.reads >= 3 && db.reads <= 6, `${db.reads} readings`);
    // Only the reading that found the row is followed by a short rest.
    const gaps = db.readAt.slice(1).map((at, i) => at - db.readAt[i]!);
    assert.ok(gaps.filter((gap) => gap < 490).length <= 1 && Math.min(...gaps) >= 190, `between readings: ${gaps.join(', ')}`);
  } finally { clearInterval(noise); }
});

/** Changes `jobs` again and again, as a program does that runs by itself. */
function beat(db: ReturnType<typeof fake>['db'], every = 20): () => void {
  const timer = setInterval(() => db.save('jobs', `j${db.moves}`), every);
  return () => clearInterval(timer);
}
const labels = (s: Session, which: 'action' | 'previous' = 'action') => {
  const action = s.state()[which];
  return Object.fromEntries(action?.result.changes.map((c, i) => [c.table.name, action.background[i]]) ?? []);
};

test('somebody who keeps clicking does not wait for a rest, and even a long rest ends', async () => {
  const { db, reader } = fake({ takes: 100 });
  const s = begin(reader);
  await s.ready;
  const wait = async (id: string): Promise<number> => { const t = performance.now(); db.save('orders', id); await until(id, () => ids(s)?.includes(id) === true); return performance.now() - t; };
  // Quiet moment 50, reading 100, and at most a rest of 100 in between. The long rest would add 400.
  for (const id of ['2', '3', '4']) { const ms = await wait(id); assert.ok(ms < 400, `${id}: ${ms}`); }
  db.takes = 300; db.moves++;
  const { reads } = db;
  await until('a slow reading without news', () => db.reads > reads && db.busy === 0);
  db.takes = 1;
  const ms = await wait('5');
  assert.ok(ms > 300 && ms < 900, `${ms}`); // without a longest rest it would be 1200
});

test('the first click after a long first reading does not wait for a rest', async () => {
  const { db, reader } = fake({ takes: 450 });
  const s = begin(reader);
  await s.ready;
  db.takes = 1;
  const saved = performance.now();
  db.save('orders', '2');
  await until('the row', () => ids(s)?.length === 1);
  assert.ok(performance.now() - saved < 200, `${performance.now() - saved}`);
});

test('a table that keeps changing is background, and its early rows are not in the result', async () => {
  const { db, reader } = fake();
  const s = begin(reader);
  const quiet = beat(db);
  await s.ready;
  const early = db.tables['jobs']!.length;
  db.save('orders', '2');
  await until('both tables', () => Object.keys(labels(s)).length === 2);
  assert.deepEqual(labels(s), { orders: false, jobs: true });
  assert.ok(early > 2 && !ids(s)!.includes(db.tables['jobs']![0]), 'rows from before the start are listed');
  const { newsAt, later } = s.state().action!;
  const { reads } = db;
  await until('more readings', () => db.reads > reads + 1);
  quiet();
  assert.deepEqual([s.state().action!.newsAt, later.every((l) => l === null)], [newsAt, true], 'background noise is not news');
});

test('one early click does not hide a table', async () => {
  for (const moment of [30, 110]) {
    const { db, reader } = fake();
    const s = begin(reader);
    await sleep(moment); db.save('orders', 'early');
    await s.ready;
    db.save('orders', '2');
    await until('the row', () => ids(s)?.length === 1);
    assert.deepEqual([ids(s), labels(s)], [['2'], { orders: false }], `clicked after ${moment}`);
  }
});

test('the background is judged again for each action', async () => {
  const { db, reader } = fake();
  const s = begin(reader);
  let quiet = beat(db);
  await s.ready;
  const { reads } = db;
  await until('two readings', () => db.reads >= reads + 2);
  await s.startNext();
  await until('it changed again', () => ids(s)!?.length > 0);
  assert.deepEqual(labels(s), { jobs: true }, 'it kept changing, so it stays');
  quiet();
  await s.startNext();
  db.save('jobs', 'last beat');
  await until('it changed once', () => ids(s)?.includes('last beat') === true);
  await s.startNext();
  db.save('jobs', 'one click');
  await until('the row', () => ids(s)?.includes('one click') === true);
  assert.deepEqual(labels(s), { jobs: false }, 'it changed only once in the action before, so its next change is worth showing');
  await s.startNext();
  quiet = beat(db);
  const now = db.reads;
  await until('two readings', () => db.reads >= now + 2);
  await s.startNext();
  await until('it changed again', () => ids(s)!?.length > 0);
  quiet();
  assert.deepEqual(labels(s), { jobs: true }, 'it keeps changing again');
});

test('a background table that changes for the first time in an action is told once', async () => {
  const { db, reader } = fake();
  const s = begin(reader);
  const quiet = beat(db);
  await s.ready;
  await until('news', () => s.state().action !== null);
  const { newsAt } = s.state().action!;
  assert.notEqual(newsAt, null);
  const { reads } = db;
  await until('more readings', () => db.reads > reads + 1);
  quiet();
  assert.equal(s.state().action!.newsAt, newsAt);
});

test('treatAsNormal brings back what was already seen, now and in later actions', async () => {
  const { db, reader } = fake();
  const s = begin(reader);
  const quiet = beat(db);
  await s.ready;
  const jobs = tableId(table('jobs'));
  const { reads: first } = db;
  await until('two readings', () => db.reads >= first + 2);
  await s.startNext();
  await until('jobs again', () => labels(s)['jobs'] === true);
  quiet();
  await s.checkNow();
  const { reads } = db;
  const before = ids(s);
  await sleep(5);
  assert.equal(await s.treatAsNormal('["x","y"]'), false);
  assert.equal(await s.treatAsNormal(jobs), true);
  assert.equal(db.reads, reads, 'needs no reading');
  assert.deepEqual([ids(s), labels(s), labels(s, 'previous')], [before, { jobs: false }, { jobs: false }]);
  const { reads: now } = db;
  const again = beat(db);
  await until('two readings', () => db.reads >= now + 2);
  await s.startNext();
  await until('jobs once more', () => ids(s)!?.length > 0);
  again();
  assert.deepEqual(labels(s), { jobs: false });
});

test('a result that fails our own check is not shown, nor the old one in its place', async () => {
  const { db, reader } = fake();
  const s = begin(reader);
  await s.ready;
  await s.checkNow();
  db.spoil = true; db.save('orders', '2');
  await until('the error', () => s.state().error !== null);
  assert.match(s.state().error!, /^RowRipple found a mistake in its own result, so it is not shown: .*Please report this\.$/);
  assert.equal(s.state().action, null);
  await s.startNext();
  assert.deepEqual([s.state().previous, s.state().action, s.state().error], [null, null, null], 'the new action is not to blame');
  assert.match(s.state().previousError!, /mistake in its own result/);
  db.spoil = false;
  await s.startNext(); // from the spoiled starting point
  await s.startNext();
  assert.deepEqual([s.state().previousError, ids(s, 'previous')], [null, []]);
  await s.checkNow();
  assert.deepEqual([ids(s), s.state().error], [[], null]);
});

test('two readings that can not be compared are explained too', async () => {
  const { reader } = fake();
  let other = false;
  const s = begin({ ...reader, read: async (o) => ({ ...await reader.read(o), ...(other ? { database: 'postgres' as const } : {}) }) });
  await s.ready;
  other = true;
  await s.checkNow();
  assert.deepEqual([s.state().action, s.state().error], [null, 'RowRipple could not compare the two readings, so there is no result to show. Please report this.']);
});

test('late rows join the result, marked with how much later they came', async () => {
  const { db, reader } = fake();
  db.keyed = false;
  const s = begin(reader);
  await s.ready;
  db.save('orders', '2', 'same');
  await until('the first rows', () => ids(s)?.length === 2);
  const first = s.state().action!.newsAt!;
  await sleep(300); db.save('orders', 'same');
  await until('the late row', () => ids(s)?.length === 3);
  const { later, newsAt } = s.state().action!;
  assert.deepEqual([ids(s), later.slice(0, 2)], [['2', 'same', 'same'], [null, null]]);
  assert.ok(later[2]! >= 300 && later[2]! < 1000, String(later[2]));
  assert.equal(newsAt, first + later[2]!);
  db.moves++;
  await until('another reading', () => s.state().action!.result.to > newsAt!);
  assert.deepEqual([s.state().action!.later, s.state().action!.newsAt], [later, newsAt], 'an unchanged result is not news');
});

test('a row that was there and changes again is news, but not late', async () => {
  const table = { schema: null, name: 'orders' };
  const at = (time: number, rows: Value[][], key = ['id']): Reading => ({ database: 'sqlite', at: time, tables: [{ table, columns: ['id', 'status'], key, rows }], notChecked: [], links: [], views: [], notes: [] });
  const log = new ActionLog(at(0, [['1', 'old']]), () => false);
  log.add(at(1000, [['1', 'old'], ['2', 'new']]), false);
  const paid = log.add(at(5000, [['1', 'seen'], ['2', 'paid']]), false);
  assert.deepEqual([paid.result.changes.map((c) => c.after!['id']), paid.later, paid.newsAt], [['1', '2'], [4000, null], 5000]);
  log.add(at(6000, [['1', 'seen']]), false);
  assert.deepEqual(log.add(at(7000, [['1', 'seen'], ['2', 'back']]), false).later, [4000, null], 'gone and back is still the same row');
  const [first, settled] = [trusted(at(0, []), at(1, [['2', 'new']])), trusted(at(0, []), at(2, [['2', 'paid'], ['3', 'x']]))];
  assert.deepEqual(newRows(first, settled), [1], 'the same rule for "run --settle"');
  // Without a key there is no telling: other contents are another row, and equal rows are counted.
  const loose = new ActionLog(at(0, [], []), () => false);
  loose.add(at(1000, [['2', 'new']], []), false);
  assert.deepEqual(loose.add(at(3000, [['2', 'new'], ['2', 'new'], ['3', 'x']], []), false).later, [null, 2000, 2000]);
});

test('a save during a reading is not forgotten', async () => {
  const { db, reader } = fake({ takes: 60 });
  const s = begin(reader);
  await s.ready;
  db.save('orders', '2');
  await until('the reading', () => db.busy === 1);
  db.save('orders', '3'); // the reading has already copied its rows
  await until('both rows', () => ids(s)?.length === 2);
});

test('the closing reading is the next starting point: nothing falls in between', async () => {
  const { db, reader } = fake();
  const s = begin(reader);
  await s.ready;
  db.save('orders', '2'); await s.checkNow();
  const { reads } = db;
  db.tables['orders']!.push('late'); await s.startNext();
  assert.equal(db.reads, reads + 1, 'one reading must both close and open');
  assert.deepEqual([ids(s, 'previous'), s.state().action], [['2', 'late'], null]);
  await s.checkNow();
  assert.deepEqual(ids(s), []);
  assert.notEqual(s.state().action!.newsAt, null, 'an answer to "Check now" is news even if nothing changed');
});

test('steps asked for together run one after the other', async () => {
  const { reader } = fake({ takes: 20 });
  const s = begin(reader);
  await Promise.all([s.checkNow(), s.startNext(), s.checkNow()]); // the made-up database fails if two overlap
  assert.deepEqual([ids(s), ids(s, 'previous')], [[], []]);
});

test('a change that is undone leaves the result, and that is news', async () => {
  const { db, reader } = fake();
  const s = begin(reader);
  await s.ready;
  db.save('orders', '2');
  await until('the row', () => ids(s)?.length === 1);
  const { newsAt } = s.state().action!;
  db.tables['orders'] = ['1']; db.moves++;
  await until('the row to leave', () => ids(s)?.length === 0);
  assert.ok(s.state().action!.newsAt! > newsAt!);
});

test('work that is rolled back, or done elsewhere, gives a true result: no changes', async () => {
  const { db, reader } = fake();
  const s = begin(reader);
  await s.ready;
  db.moves++;
  await until('a reading', () => s.state().action !== null);
  assert.deepEqual([ids(s), s.state().action!.newsAt], [[], null]);
});

test('without a connection to spare it leaves, tries seldom, does not read, and comes back', async () => {
  const { db, reader } = fake();
  const s = begin(reader);
  await s.ready;
  db.crowded = true;
  await until('crowded', () => s.state().watching === 'crowded');
  assert.equal(db.signals, 0, 'it kept its connection');
  db.save('orders', '2');
  const [tries, reads] = [db.tries, db.reads];
  await sleep(500);
  assert.ok(db.tries - tries >= 1 && db.tries - tries <= 3, `${db.tries - tries} tries`);
  assert.equal(db.reads, reads, 'it read by itself');
  await assert.rejects(s.checkNow(), NoRoom);
  assert.deepEqual([db.reads, db.refused, s.state().action, s.state().watching, s.state().reading, s.state().error], [reads, 1, null, 'crowded', false, null]);
  db.crowded = false;
  await until('the row saved meanwhile', () => ids(s)?.length === 1);
  db.save('orders', '3');
  await until('both rows', () => ids(s)?.length === 2);
  assert.equal(s.state().watching, 'signal');
});

test('an app that takes the last connection while it gets ready does not end it; before the first reading it does', async () => {
  const { db, reader } = fake();
  const s = begin(reader);
  await until('the first reading', () => db.reads === 1 && db.busy === 0);
  db.crowded = true;
  db.save('orders', '2');
  await s.ready;
  assert.equal(s.state().error, null);
  db.crowded = false;
  await until('the row', () => ids(s)?.length === 1);
  const full = fake();
  full.db.crowded = true;
  await assert.rejects(begin(full.reader).ready, NoRoom);
  const short = fake();
  short.db.crowded = true;
  const patient = begin(short.reader);
  await until('two refusals', () => short.db.refused === 2);
  short.db.crowded = false;
  await patient.ready;
  // Told to use the last connection: one reading is enough to start with.
  const told = fake();
  told.reader.openSignal = async () => { throw new NoRoom('no room'); };
  await begin(told.reader).ready;
  assert.equal(told.db.reads, 1);
});

test('a save while getting ready is said, until the next action', async () => {
  const { db, reader } = fake();
  const s = begin(reader);
  await until('the first reading', () => db.reads === 1 && db.busy === 0);
  await sleep(20);
  db.save('orders', '2');
  await s.ready;
  assert.equal(s.state().isEarly, true);
  await s.startNext();
  assert.equal(s.state().isEarly, false);
  const quiet = begin(fake().reader);
  await quiet.ready;
  assert.equal(quiet.state().isEarly, false);
});

test('a table that may not be read is tried again only when asked', async () => {
  const { db, reader } = fake();
  const { read } = reader;
  reader.read = async (options) => {
    const reading = await read(options);
    const isMuted = (options?.muted ?? []).some((t) => t.name === 'jobs');
    return { ...reading, tables: reading.tables.filter((t) => t.table.name !== 'jobs'), notChecked: [{ table: table('jobs'), code: isMuted ? 'muted' : 'hidden-rows', reason: 'rows may be hidden' }] };
  };
  const s = begin(reader);
  await s.ready;
  db.save('orders', '2');
  await until('the row', () => ids(s)?.length === 1);
  assert.deepEqual(db.asked.at(-1)!.muted!.map((t) => t.name), ['jobs']);
  assert.equal(s.state().action!.result.notChecked[0]!.reason, 'rows may be hidden');
  await s.checkNow();
  assert.deepEqual(db.asked.at(-1)!.muted, []);
  await s.startNext();
  assert.deepEqual(db.asked.at(-1)!.muted, []);
});

test('looks that are far apart are not taken for quiet', async () => {
  const { db, reader } = fake();
  // As with few free connections: a look now and then, and activity that never stops.
  reader.openSignal = async () => ({ pace: 70, look: async () => String(++db.looks), async close() {} });
  const s = begin(reader);
  await s.ready;
  const before = db.reads;
  await sleep(1500);
  assert.ok(db.reads - before >= 2 && db.reads - before <= 7, `${db.reads - before} readings`);
});

test('a refused reading does not end the watching if the signal never failed', async () => {
  const { db, reader } = fake();
  const s = begin(reader);
  await s.ready;
  let refuse = true;
  const { read } = reader;
  reader.read = async (options) => { if (refuse) throw new NoRoom('no room'); return read(options); };
  await assert.rejects(s.checkNow(), NoRoom);
  refuse = false;
  db.save('orders', '2');
  await until('the row', () => ids(s)?.length === 1);
  assert.equal(s.state().watching, 'signal');
});

test('a row first seen after nobody looked is not called late', async () => {
  const { db, reader } = fake();
  const s = begin(reader);
  await s.ready;
  db.save('orders', '2');
  await until('the first row', () => ids(s)?.length === 1);
  db.crowded = true;
  await until('crowded', () => s.state().watching === 'crowded');
  db.save('orders', '3');
  await sleep(100);
  db.crowded = false;
  await until('both rows', () => ids(s)?.length === 2);
  assert.deepEqual(s.state().action!.later, [null, null]);
  await sleep(100);
  db.save('orders', '4');
  await until('three rows', () => ids(s)?.length === 3);
  assert.ok(s.state().action!.later[2]! >= 100);
});

test('a reading in between does not end the gap, and a lost connection is a gap too', async () => {
  for (const gap of ['crowded', 'lost'] as const) {
    const { db, reader } = fake();
    const signal = reader.openSignal!;
    let isGone = false;
    // Only the signal is gone. Readings go on, as with --use-last-connection.
    const fail = (): void => { if (isGone) throw gap === 'crowded' ? new NoRoom('no room') : new Error('gone'); };
    reader.openSignal = async () => { fail(); const s = await signal(); return { ...s, look: async () => { fail(); return s.look(); } }; };
    const s = begin(reader);
    await s.ready;
    isGone = true;
    await until(gap, () => s.state().watching === gap);
    db.save('orders', '2');
    await s.checkNow();
    db.save('orders', '3');
    await sleep(60);
    isGone = false;
    await until('both rows', () => ids(s)?.length === 2);
    assert.deepEqual(s.state().action!.later, [null, null], gap);
  }
});

test('without room, a new action or a muted table that did not work is said', async () => {
  const { db, reader } = fake();
  const s = begin(reader);
  await s.ready;
  db.save('orders', '2');
  await until('the row', () => ids(s)?.length === 1);
  db.crowded = true;
  await assert.rejects(s.startNext(), NoRoom);
  assert.match(s.state().error!, /new action did not start/);
  assert.deepEqual([ids(s), s.state().previous], [['2'], null]);
  await assert.rejects(s.mute(tableId(table('orders')), true), NoRoom);
  assert.match(s.state().error!, /counts from the next reading on/);
  db.crowded = false;
  await until('watching', () => s.state().watching === 'signal' && s.state().error === null);
});

test('a lost signal is said, and what was saved meanwhile shows once it is back', async () => {
  const { db, reader } = fake();
  const s = begin(reader);
  await s.ready;
  db.moves++; // noticed or not, it must wait until the database is back
  await sleep(20);
  db.down = true;
  await until('lost', () => s.state().watching === 'lost');
  await assert.rejects(s.checkNow(), /is down/);
  assert.equal(s.state().error, 'The database is down.');
  const { reads } = db;
  db.tables['orders']!.push('2'); // the signal's value is the same after the restart
  await sleep(150);
  assert.equal(db.reads, reads, 'read by itself without a signal');
  db.down = false;
  await until('the row', () => ids(s)?.length === 1);
  assert.deepEqual([s.state().watching, s.state().error, db.signals], ['signal', null, 1]);
});

test('a failed reading changes nothing and is tried again', async () => {
  const { db, reader } = fake();
  let fail = false;
  const s = begin({ ...reader, read: async (o) => { if (fail) throw new Error('Too many connections.'); return reader.read(o); } });
  await s.ready;
  await s.checkNow();
  const before = s.state().action;
  fail = true; db.save('orders', '2');
  await until('the error', () => s.state().error !== null);
  await assert.rejects(s.startNext(), /Too many/);
  assert.equal(s.state().action, before);
  fail = false;
  await until('the row', () => ids(s)?.length === 1);
  assert.equal(s.state().error, null);
});

test('a muted table is not read, and is explained', async () => {
  const { db, reader } = fake();
  const s = begin(reader);
  await s.ready;
  const jobs = tableId(table('jobs'));
  assert.equal(await s.mute('["x","y"]', true), false);
  db.save('jobs', 'j');
  assert.equal(await s.mute(jobs, true), true);
  const reasons = () => s.state().action!.result.notChecked.map((n) => [n.table.name, n.reason]);
  assert.deepEqual([ids(s), reasons(), db.asked.at(-1)!.muted], [[], [['jobs', 'you chose to stop checking it']], [table('jobs')]]);
  await s.startNext();
  await s.mute(jobs, false);
  assert.deepEqual([reasons(), s.state().muted], [[['jobs', 'you chose to stop checking it when this action started; it is checked again from the next action']], []]);
  await s.startNext(); await s.checkNow();
  assert.deepEqual(reasons(), []);
});

test('a table past a limit is tried again whenever the user asks, but not in every reading', async () => {
  const { db, reader } = fake();
  db.slow = ['jobs'];
  const s = begin(reader);
  await sleep(20); db.save('orders', 'early'); await sleep(90); db.save('orders', 'early too'); // so that it reads three times
  await s.ready;
  assert.deepEqual([db.reads, db.asked.map((o) => o.muted!.length)], [3, [0, 0, 1]], 'two tries are enough before the first click');
  const tried = () => db.asked.at(-1)!.muted!.length === 0;
  const reasons = () => s.state().action!.result.notChecked.map((n) => [n.table.name, n.code, n.reason]);
  const { reads } = db;
  db.save('orders', '2');
  await until('a reading by itself', () => db.reads > reads && db.busy === 0);
  assert.equal(tried(), false, 'it has no starting point, and each try can cost seconds');
  await until('the row', () => ids(s)?.length === 1);
  assert.deepEqual(reasons(), [['jobs', 'too-slow', 'too slow; it is tried again from the next action']]);
  await s.checkNow();
  assert.equal(tried(), true);
  for (let i = 0; i < 3; i++) { await s.startNext(); assert.equal(tried(), true, `start ${i}`); }

  db.slow = []; // the computer is calm again
  await s.checkNow();
  const now = [['jobs', 'too-slow', 'too slow (first reading only); it could be read just now, so press "Start next action" to check it from here']];
  assert.deepEqual(reasons(), now);
  await s.startNext(); await s.checkNow();
  assert.deepEqual(reasons(), []);
  db.slow = ['jobs']; await s.checkNow();
  assert.deepEqual(reasons(), [['jobs', 'too-slow', 'too slow (second reading only); press "Check now" to try again']]);
});

test('a table that was slow only once is checked again from the next action', async () => {
  const { db, reader } = fake();
  db.slow = ['jobs'];
  const s = begin(reader);
  await s.ready;
  db.slow = [];
  await s.startNext();
  db.save('jobs', 'j');
  await until('the row', () => ids(s)?.length === 1);
  assert.deepEqual(s.state().action!.result.notChecked, []);
});

test('the user can ask for a slow table by name; a wrong name is refused', async () => {
  const { db, reader } = fake();
  db.slow = ['jobs'];
  const s = startSession(reader, FAST, ['jobs']); open.push(s);
  await s.ready;
  db.save('jobs', 'j');
  await until('the row', () => ids(s)?.length === 1);
  const wrong = startSession(fake().reader, FAST, ['jobs', 'Jobs']); open.push(wrong);
  await assert.rejects(wrong.ready, /^Error: There is no table called "Jobs"\. Check the spelling/);
});

test('a typed name can mean a schema, a dot in a name, or the usual schema', () => {
  assert.deepEqual(tablesCalled('orders'), [{ schema: null, name: 'orders' }, { schema: 'public', name: 'orders' }]);
  assert.deepEqual(tablesCalled('a😀.b.c').slice(1), [{ schema: 'public', name: 'a😀.b.c' }, { schema: 'a😀', name: 'b.c' }, { schema: 'a😀.b', name: 'c' }]);
});

test('without a signal it reads on a timer; only several slow readings in a row stop that', async () => {
  const { db, reader } = fake({ signal: false });
  const s = begin(reader);
  await s.ready;
  assert.equal(s.state().watching, 'timer');
  db.takes = 150; await s.checkNow(); // slow, once
  const { reads: soFar } = db;
  await sleep(60);
  assert.equal(db.reads, soFar, 'read again without the rest that a slow reading asks for');
  db.takes = 1;
  db.save('orders', '2');
  await until('the row', () => ids(s)?.length === 1);
  assert.equal(s.state().watching, 'timer');
  db.takes = 150;
  await until('giving up', () => s.state().watching === 'off', 10_000);
  const { reads } = db;
  await sleep(1000);
  assert.equal(db.reads, reads);
  db.takes = 1; await s.checkNow();
  assert.equal(s.state().watching, 'timer', 'one quick reading is enough to go on');
});

test('it looks less often when nothing happens, and often again after a save', async () => {
  const { db, reader } = fake();
  const s = startSession(reader, { ...FAST, idleAfter: 300, idleLook: 100 }); open.push(s);
  await s.ready;
  await sleep(400);
  const idle = db.looks; await sleep(500);
  assert.ok(db.looks - idle <= 6, `${db.looks - idle} looks while idle`);
  db.save('orders', '2');
  await until('the row', () => ids(s)?.length === 1);
  const busy = db.looks; await sleep(100);
  assert.ok(db.looks - busy >= 5, `${db.looks - busy} looks after a save`);
});

test('a first reading that fails ends the session; closing stops everything', async () => {
  const broken = fake();
  const s = begin({ ...broken.reader, read: async () => { throw new Error('No.'); } });
  await assert.rejects(s.ready, /No\./);
  s.close();
  await until('the signal closed', () => broken.db.signals === 0);

  const { db, reader } = fake();
  const other = begin(reader);
  await other.ready;
  other.close();
  await until('the signal closed', () => db.signals === 0);
  const { reads } = db;
  db.save('orders', '2');
  await sleep(150);
  assert.equal(db.reads, reads);
});
