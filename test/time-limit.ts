// A drop-in for `test` from node:test, for tests that use servers, sockets or timers. A test that hangs fails.
import { after, test as plain, type TestContext, type TestOptions } from 'node:test';

const LIMIT = 60_000;

/** A failed test can leave a connection open, which would keep the process alive for ever. */
after(() => { setTimeout(() => process.exit(1), 10_000).unref(); });

export function test(name: string, options: TestOptions, run: (t: TestContext) => Promise<void> | void): void;
export function test(name: string, run: (t: TestContext) => Promise<void> | void): void;
export function test(name: string, ...rest: [TestOptions, (t: TestContext) => Promise<void> | void] | [(t: TestContext) => Promise<void> | void]): void {
  const [options, run] = rest.length === 2 ? rest : [{}, rest[0]];
  void plain(name, { timeout: LIMIT, ...options }, run);
}
