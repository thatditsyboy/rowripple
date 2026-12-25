import assert from 'node:assert/strict';
import { afterEach } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { tableId, type Reader, type Reading, type ReadOptions, type TableRef, type Value } from '../core/result.ts';
import { startSession, TIMING, type Session } from './index.ts';
import { test } from '../../test/time-limit.ts';

/** The real times, 20 times faster. */
const FAST: typeof TIMING = { look: 5, retry: 30, quietWatch: 150, quiet: 50, patience: 250, timer: 100, quickReading: 100 };
const open: Session[] = [];
afterEach(() => { for (const s of open.splice(0)) s.close(); });
const table = (name: string): TableRef => ({ schema: null, name });

/** A made-up database. Tests change its rows and say when the signal moves. */
function fake(options: { signal?: boolean; takes?: number } = {}) {
  const db = {
    tables: { orders: ['1'], jobs: [] } as Record<string, string[]>, keyed: true, takes: options.takes ?? 1,
    reads: 0, busy: 0, down: false, moves: 0, signals: 0, readAt: [] as number[], asked: [] as ReadOptions[],
    save(name: string, ...ids: string[]) { db.tables[name] = [...db.tables[name]!, ...ids]; db.moves++; },
  };
  const read = async (asked: ReadOptions = {}): Promise<Reading> => {
    assert.equal(db.busy++, 0, 'two readings ran at once');
    db.reads++; db.readAt.push(performance.now()); db.asked.push(asked);
    const muted = new Set((asked.muted ?? []).map(tableId));
    const all = Object.entries(db.tables).map(([name, ids]) => ({ table: table(name), columns: ['id'], key: db.keyed ? ['id'] : [], rows: ids.map((id): Value[] => [id]) }));
    const at = Date.now();
    await sleep(db.takes);
    db.busy--;
    if (db.down) throw new Error('The database is down.');
    return {
      database: 'sqlite', at, tables: all.filter((t) => !muted.has(tableId(t.table))), links: [], views: [], notes: [],
      notChecked: all.filter((t) => muted.has(tableId(t.table))).map((t) => ({ table: t.table, code: 'muted', reason: 'muted by you' })),
    };
  };
  const reader: Reader = { read, async close() {} };
  if (options.signal !== false) {
    reader.openSignal = async () => {
      if (db.down) throw new Error('down');
      db.signals++;
      return { async look() { if (db.down) throw new Error('down'); return String(db.moves); }, async close() { db.signals--; } };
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
    for (const [i, at] of db.readAt.slice(1).entries()) assert.ok(at - db.readAt[i]! >= 490, `${at - db.readAt[i]!} between two readings`);
  } finally { clearInterval(noise); }
});

test('tables that change during the quiet watch are background, and their early rows are not in the result', async () => {
  const { db, reader } = fake();
  const s = begin(reader);
  await sleep(50); db.save('jobs', 'early');
  await s.ready;
  db.save('jobs', 'j'); db.save('orders', '2');
  await until('both rows', () => ids(s)?.length === 2);
  assert.deepEqual([ids(s), s.state().action!.background], [['2', 'j'], [false, true]]);
  const { newsAt } = s.state().action!;
  await sleep(20); db.save('jobs', 'k');
  await until('the next job', () => ids(s)?.length === 3);
  assert.deepEqual([s.state().action!.newsAt, s.state().action!.later], [newsAt, [null, null, null]], 'background noise is not news');
  await s.startNext();
  db.save('jobs', 'l');
  await until('the job after that', () => ids(s)?.length === 1);
  assert.deepEqual(s.state().action!.background, [true], 'the next action forgot the background');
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
  assert.deepEqual([ids(s), reasons(), db.asked.at(-1)!.muted], [[], [['jobs', 'muted by you']], [table('jobs')]]);
  await s.startNext();
  await s.mute(jobs, false);
  assert.deepEqual([reasons(), s.state().muted], [[['jobs', 'muted by you when this action started; it is checked again from the next action']], []]);
  await s.startNext(); await s.checkNow();
  assert.deepEqual(reasons(), []);
});

test('without a signal, a quick database is read on a timer and a slow one only when asked', async () => {
  const quick = fake({ signal: false });
  const s = begin(quick.reader);
  await s.ready;
  assert.equal(s.state().watching, 'timer');
  quick.db.save('orders', '2');
  await until('the row', () => ids(s)?.length === 1);

  const slow = fake({ signal: false, takes: 150 });
  const other = begin(slow.reader);
  await other.ready;
  const { reads } = slow.db;
  slow.db.save('orders', '2');
  await sleep(900);
  assert.deepEqual([other.state().watching, slow.db.reads, other.state().action], ['off', reads, null]);
  await other.checkNow();
  assert.deepEqual(ids(other), ['2']);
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

test('a reader that loses a table is caught instead of believed', async () => {
  const twice = { table: table('x'), code: 'failed', reason: ' ' } as const;
  const s = begin({ close: async () => {}, read: async () => ({ database: 'sqlite', at: 1, tables: [], notChecked: [twice], links: [], views: [], notes: [] }) });
  await assert.rejects(s.ready, /mistake in its own result.*no reason is given/);
});
