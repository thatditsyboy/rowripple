// The live flow on a real Postgres server: does the signal notice every save, and does the result stay true?
import assert from 'node:assert/strict';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import type { PostgresDatabase } from '../core/result.ts';
import { run as runCommand } from '../cli/run.ts';
import { openPostgres } from '../readers/postgres/index.ts';
import { startSession, TIMING, type Session } from './index.ts';
import { test } from '../../test/time-limit.ts';

const SERVER = process.env['ROWRIPPLE_TEST_PG'];
const skip = SERVER ? false : 'set ROWRIPPLE_TEST_PG to the address of a throwaway Postgres server';
/** The real times, 5 times faster. */
const FAST: typeof TIMING = { ...TIMING, look: 20, retry: 200, quietWatch: 600, quiet: 200, patience: 1000 };

interface Trial { name: string; admin: pg.Client; app: pg.Client; session: Session; reads(): number; connect(database?: string): Promise<pg.Client>; target: PostgresDatabase }

function live(title: string, setup: string, run: (t: Trial) => Promise<void>, prepare?: (t: { app: pg.Client }) => () => void, port?: (real: number) => Promise<number>): void {
  test(title, { skip }, async () => {
    const url = new URL(SERVER!);
    const name = `rowripple_live_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
    const clients: pg.Client[] = [];
    const connect = async (database = name): Promise<pg.Client> => {
      const client = new pg.Client(Object.assign(new URL(url), { pathname: `/${database}` }).href);
      client.on('error', () => {});
      clients.push(client);
      await client.connect();
      return client;
    };
    const admin = await connect(url.pathname.slice(1));
    await admin.query(`CREATE DATABASE ${name}`);
    const app = await connect();
    await app.query(setup);
    const real = Number(url.port || 5432);
    const target: PostgresDatabase = { kind: 'postgres', hosts: [url.hostname], port: await port?.(real) ?? real, user: decodeURIComponent(url.username), database: name, password: () => decodeURIComponent(url.password), ssl: false };
    const reader = await openPostgres(target);
    let reads = 0;
    const session = startSession({ ...reader, read: (o) => { reads++; return reader.read(o); } }, FAST);
    const done = prepare?.({ app });
    try {
      await session.ready;
      await run({ name, admin, app, session, reads: () => reads, connect, target });
    } finally {
      done?.();
      session.close();
      await reader.close();
      for (const c of clients.slice(1)) await c.end().catch(() => {});
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end();
    }
  });
}
const rows = (s: Session): string[] => s.state().action?.result.changes.map((c) => `${c.table.name} ${c.kind} ${Object.values(c.after ?? c.before).join()}`) ?? [];
async function until(what: string, done: () => boolean, limit = 8000): Promise<void> {
  for (const end = performance.now() + limit; performance.now() < end; await sleep(10)) if (done()) return;
  assert.fail(`never happened: ${what}`);
}
const shows = (s: Session, ...want: string[]): Promise<void> => until(`${want.join(' | ')}`, () => rows(s).sort().join('\n') === want.sort().join('\n')).catch((e: Error) => assert.fail(`${e.message}\nshown: ${rows(s).join(' | ')}`));

const T = 'CREATE TABLE t(id int PRIMARY KEY, v text); INSERT INTO t VALUES (1, \'a\'), (2, \'b\')';

live('every kind of save is noticed without a click', T, async ({ app, session }) => {
  const kinds: [string, string[]][] = [
    ["INSERT INTO t VALUES (3, 'c')", ['t added 3,c']], ["UPDATE t SET v = 'x' WHERE id = 1", ['t changed 1,x']], ['DELETE FROM t WHERE id = 2', ['t removed 2,b']],
    ["BEGIN; INSERT INTO t VALUES (4, 'd'); SAVEPOINT s; INSERT INTO t VALUES (5, 'e'); ROLLBACK TO s; COMMIT", ['t added 4,d']],
    ['TRUNCATE t', ['t removed 1,x', 't removed 3,c', 't removed 4,d']], ["COPY t FROM PROGRAM 'echo 7,z' (FORMAT csv)", ['t added 7,z']],
    ['CREATE TABLE n(id int); INSERT INTO n VALUES (1)', ['n added 1']], ['DROP TABLE n', ['n removed 1']],
  ];
  for (const [sql, want] of kinds) { await app.query(sql); await shows(session, ...want); await session.startNext(); }
});

live('a slow transaction shows only when it is committed', T, async ({ app, session, connect }) => {
  const other = await connect();
  await app.query("BEGIN; INSERT INTO t VALUES (3, 'slow')");
  await other.query("INSERT INTO t VALUES (4, 'quick')");
  await shows(session, 't added 4,quick');
  await sleep(500);
  await app.query('COMMIT');
  await shows(session, 't added 3,slow', 't added 4,quick');
  const { result, later } = session.state().action!;
  const lateness = Object.fromEntries(result.changes.map((c, i) => [c.after!['v'], later[i]]));
  assert.ok(lateness['quick'] === null && lateness['slow']! > 400, JSON.stringify(lateness));
});

live('a rollback gives no false result', T, async ({ app, session }) => {
  await app.query("BEGIN; INSERT INTO t VALUES (3, 'no'); ROLLBACK");
  await until('a reading', () => session.state().action !== null);
  assert.deepEqual([rows(session), session.state().action!.newsAt], [[], null]);
});

live('a table that changes by itself is background; the click is not', `${T}; CREATE TABLE beat(n int); INSERT INTO beat VALUES (0)`, async ({ app, session }) => {
  await app.query("INSERT INTO t VALUES (3, 'click')");
  await until('the click', () => rows(session).includes('t added 3,click'));
  const { result, background } = session.state().action!;
  assert.deepEqual(result.changes.map((c, i) => [c.table.name, background[i]]), [['beat', true], ['beat', true], ['t', false]]);
}, ({ app }) => { const timer = setInterval(() => { app.query('UPDATE beat SET n = n + 1').catch(() => {}); }, 100); return () => clearInterval(timer); });

live('a busy neighbour database costs a few readings, never a false row, and hides nothing', T, async ({ app, session, admin, reads }) => {
  await admin.query('CREATE TABLE IF NOT EXISTS rowripple_neighbour(n int)');
  let on = true;
  const neighbour = (async () => { while (on) { await admin.query('INSERT INTO rowripple_neighbour VALUES (1)'); await sleep(5); } })();
  try {
    await sleep(500);
    const before = reads();
    await sleep(4000);
    const extra = reads() - before;
    assert.ok(extra >= 2 && extra <= 5, `${extra} readings in 4 seconds`);
    assert.deepEqual(rows(session), []);
    await app.query("INSERT INTO t VALUES (3, 'c')");
    await shows(session, 't added 3,c');
  } finally { on = false; await neighbour; await admin.query('DROP TABLE rowripple_neighbour'); }
});

live('the app can drop and recreate its database while RowRipple watches', T, async ({ app, session, admin, name, connect }) => {
  await app.end();
  await admin.query(`DROP DATABASE ${name}`); // without FORCE it fails if anybody stays connected
  await until('lost', () => session.state().watching === 'lost');
  await admin.query(`CREATE DATABASE ${name}`);
  await (await connect()).query("CREATE TABLE t(id int PRIMARY KEY, v text); INSERT INTO t VALUES (1, 'new'), (2, 'b')");
  await until('watching again', () => session.state().watching === 'signal');
  await shows(session, 't changed 1,new');
});

/** Makes every answer with rows of a table slow, so that a reading lasts longer than Postgres waits for us. */
async function withSlowRows(run: () => Promise<void>): Promise<void> {
  const proto = pg.Client.prototype as unknown as { query(this: unknown, ...a: unknown[]): Promise<unknown> };
  const real = proto.query;
  proto.query = async function (...args) {
    if ((args[0] as { text?: string }).text?.includes('FETCH')) await sleep(1000);
    return real.apply(this, args);
  };
  try { await run(); } finally { proto.query = real; }
}
/** Resolves once rows are really being read, however slow the computer is. */
async function whileFetching(admin: pg.Client, name: string): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    if ((await admin.query("SELECT FROM pg_stat_activity WHERE datname = $1 AND state = 'idle in transaction' AND application_name = 'rowripple'", [name])).rowCount! > 0) return;
    await sleep(20);
  }
  assert.fail('no rows were read');
}
const LARGE = 'CREATE TABLE t(id int PRIMARY KEY); INSERT INTO t SELECT generate_series(1, 60000)';

live('the app can recreate its database in the middle of a long reading', LARGE, async ({ app, session, admin, name, connect }) => {
  await app.end();
  await withSlowRows(async () => {
    const asked = assert.rejects(session.checkNow(), /The app wanted to replace or copy this database/);
    await whileFetching(admin, name);
    await admin.query(`DROP DATABASE ${name}`);
    await asked;
    assert.match(session.state().error!, /RowRipple stopped reading and left/);
  });
  await admin.query(`CREATE DATABASE ${name}`);
  await (await connect()).query('CREATE TABLE t(id int PRIMARY KEY); INSERT INTO t SELECT generate_series(2, 60000)');
  await shows(session, 't removed 1');
  assert.equal(session.state().error, null);
});

live('"run" leaves too when the app wants its database', LARGE, async ({ app, session, admin, name, target }) => {
  session.close();
  await app.end();
  let said = '';
  const write = process.stderr.write;
  await withSlowRows(async () => {
    process.stderr.write = ((text: string) => { said += text; return true; }) as typeof write;
    try {
      const running = runCommand(['--', 'true'], { choose: async () => target, open: async () => openPostgres(target) });
      await whileFetching(admin, name);
      await admin.query(`DROP DATABASE ${name}`);
      assert.equal(await running, 70);
    } finally { process.stderr.write = write; }
  });
  assert.match(said, /RowRipple stopped reading and left\..* The command was not started\./);
});

live('the app can copy its database while RowRipple watches', T, async ({ app, session, admin, name }) => {
  await app.end();
  await admin.query(`CREATE DATABASE ${name}_copy TEMPLATE ${name}`);
  await admin.query(`DROP DATABASE ${name}_copy`);
  await until('watching again', () => session.state().watching === 'signal');
});

/** Stands between RowRipple and the server, to cut the line as a restart does. */
const gate = { sockets: new Set<net.Socket>(), open: true, server: undefined as net.Server | undefined };
live('a restart is said, and what was saved meanwhile shows afterwards', T, async ({ app, session }) => {
  gate.open = false;
  for (const s of gate.sockets) s.destroy();
  await until('lost', () => session.state().watching === 'lost');
  await assert.rejects(session.checkNow(), /could not be opened|No database answers/);
  await app.query("INSERT INTO t VALUES (3, 'meanwhile')");
  await sleep(500);
  assert.equal(session.state().action, null);
  gate.open = true;
  await shows(session, 't added 3,meanwhile');
  assert.deepEqual([session.state().watching, session.state().error], ['signal', null]);
}, () => () => gate.server!.close(), async (real) => {
  gate.server = net.createServer((near) => {
    if (!gate.open) { near.destroy(); return; }
    const far = net.connect(real, new URL(SERVER!).hostname);
    for (const s of [near, far]) { gate.sockets.add(s); s.on('error', () => {}).on('close', () => { near.destroy(); far.destroy(); gate.sockets.delete(s); }); }
    near.pipe(far).pipe(near);
  }).listen(0, '127.0.0.1');
  await new Promise((r) => gate.server!.once('listening', r));
  return (gate.server.address() as net.AddressInfo).port;
});

live('a server that stops answering counts as lost', T, async ({ app, admin, name, session }) => {
  // The watching connection is held inside a lock it needs for its courtesy check.
  await app.query('BEGIN; LOCK TABLE pg_catalog.pg_locks IN ACCESS EXCLUSIVE MODE');
  try { await until('lost', () => session.state().watching === 'lost', 6000); } finally { await app.query('ROLLBACK'); }
  await until('watching again', () => session.state().watching === 'signal');
  const { rows: [left] } = await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND application_name = 'rowripple'", [name]);
  assert.equal(left.n, 1, 'a dead connection was left behind');
});

live('the watching connection only looks', T, async ({ admin, name, session }) => {
  const ask = async () => (await admin.query("SELECT state, query, backend_xid, backend_xmin FROM pg_stat_activity WHERE datname = $1 AND application_name = 'rowripple'", [name])).rows[0];
  // Right after a reading, its last query is still the one that is remembered.
  let me = await ask();
  for (let i = 0; i < 50 && (me?.state !== 'idle' || /COMMIT$/.test(me.query)); i++) { await sleep(50); me = await ask(); }
  assert.deepEqual([me.state, me.backend_xid, me.backend_xmin], ['idle', null, null]);
  assert.match(me.query, /pg_current_snapshot|pg_locks/);
  session.close();
  await sleep(300);
  assert.equal((await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND application_name = 'rowripple'", [name])).rowCount, 0);
});
