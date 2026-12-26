// Cleaning up after a test, in the one order that works everywhere: first the programs, then their files.
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';

const programs = new WeakMap<TestContext, ChildProcess[]>();

/** Ends `child` with the test. Folders from `folderFor` are removed only after that. */
export function endsWith<C extends ChildProcess>(t: TestContext, child: C): C {
  const known = programs.get(t);
  if (known) known.push(child);
  else { programs.set(t, [child]); t.after(() => endAll(t)); }
  return child;
}

async function endAll(t: TestContext): Promise<void> {
  await Promise.all((programs.get(t) ?? []).map((child) => new Promise<void>((resolve) => {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
    child.once('exit', () => resolve());
    child.kill('SIGKILL');
  })));
}

/**
 * A folder for one test. Windows refuses to remove a file that a program still has open, so the programs
 * end first. If it still can't be removed, something in this process holds it, and that is a real fault.
 */
export function folderFor(t: TestContext): string {
  const folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'rowripple-test-')));
  t.after(async () => {
    await endAll(t);
    // A virus scanner may look at a new file for a moment.
    rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return folder;
}
