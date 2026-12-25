/**
 * Time limits for tests, so that a hang is a failure and not a run that never ends.
 *
 * A timer in this program is not enough: it never fires while code runs in a circle, and a test that
 * has failed can leave a connection behind that keeps the program alive. So a second thread watches,
 * and ends the whole program if it is late. The runner then reports the file as failed.
 */
import { after } from 'node:test';
import { Worker } from 'node:worker_threads';
import { within } from './harness.ts';

/** Extra milliseconds to clean up after a test that took too long, and to leave after the last one. */
const GRACE = 20_000;

const WATCH = `const { parentPort } = require('node:worker_threads');
  let timer;
  parentPort.on('message', ({ name, limit }) => {
    clearTimeout(timer);
    if (name !== null) timer = setTimeout(() => {
      require('node:fs').writeSync(2, 'STOPPED, this test never ended: ' + name + '\\n');
      process.kill(process.pid, 'SIGKILL');
    }, limit);
  });`;

const watcher = new Worker(WATCH, { eval: true });
watcher.unref();
const expect = (name: string | null, limit = 0): void => { watcher.postMessage({ name, limit }); };
after(() => { expect('leaving after the last test', GRACE); });

/** Runs one test at a time. It fails after `limit` milliseconds; if it can't even fail, the program ends. */
export async function limited(name: string, limit: number, work: () => Promise<void>): Promise<void> {
  expect(name, limit + GRACE);
  try { await within(limit, 'this test', work()); } finally { expect(null); }
}
