import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Reader, Reading, Value } from '../core/result.ts';
import { startSession } from './index.ts';

/** A made-up database: a list of ids that the test changes between readings. */
function fake(ids: string[]) {
  const table = { schema: null, name: 'orders' };
  const db = { ids, reads: 0, busy: 0, fail: false };
  const reader: Reader = {
    async read(): Promise<Reading> {
      assert.equal(db.busy++, 0, 'two readings ran at once');
      const rows: Value[][] = db.ids.map((id) => [id]);
      await new Promise((r) => setTimeout(r, 5));
      db.busy--;
      if (db.fail) throw new Error('connection lost');
      return { database: 'sqlite', at: ++db.reads, tables: [{ table, columns: ['id'], key: ['id'], rows }], notChecked: [], links: [], views: [], notes: [] };
    },
    async close() {},
  };
  return { db, reader };
}
const added = (r: { changes: readonly { key: unknown }[] } | null) => r?.changes.map((c) => c.key);

test('the starting point stays until the next action', async () => {
  const { db, reader } = fake(['1']);
  const s = await startSession(reader);
  assert.deepEqual(s.state(), { startedAt: 1, tablesRead: 1, tablesNotChecked: 0, result: null, previous: null });
  db.ids = ['1', '2']; await s.checkNow();
  db.ids = ['1', '2', '3']; await s.checkNow();
  assert.deepEqual(added(s.state().result), [{ id: '2' }, { id: '3' }]);
});

test('the closing reading is the next starting point: nothing falls in between', async () => {
  const { db, reader } = fake([]);
  const s = await startSession(reader);
  db.ids = ['1']; await s.checkNow();
  db.ids = ['1', 'late']; await s.startNext();
  assert.equal(db.reads, 3);
  assert.deepEqual([added(s.state().previous), s.state().result, s.state().startedAt], [[{ id: '1' }, { id: 'late' }], null, 3]);
  await s.checkNow();
  assert.deepEqual(added(s.state().result), []);
});

test('a failed reading changes nothing, and the next one works', async () => {
  const { db, reader } = fake([]);
  const s = await startSession(reader);
  db.ids = ['1']; await s.checkNow();
  const before = s.state();
  db.fail = true;
  await assert.rejects(s.checkNow(), /connection lost/);
  await assert.rejects(s.startNext(), /connection lost/);
  assert.deepEqual(s.state(), before);
  db.fail = false; await s.startNext();
  assert.deepEqual(added(s.state().previous), [{ id: '1' }]);
});

test('steps asked for together run one after the other', async () => {
  const { reader } = fake([]);
  const s = await startSession(reader);
  await Promise.all([s.checkNow(), s.startNext(), s.checkNow()]);
  assert.equal(s.state().startedAt, 3);
  assert.equal(s.state().result!.to, 4);
});

test('a reader that loses a table is caught instead of believed', async () => {
  const twice = { table: { schema: null, name: 'x' }, code: 'failed', reason: ' ' } as const;
  const s = await startSession({ close: async () => {}, read: async () => ({ database: 'sqlite', at: 1, tables: [], notChecked: [twice], links: [], views: [], notes: [] }) });
  await assert.rejects(s.checkNow(), /mistake in its own result.*no reason is given/);
});
