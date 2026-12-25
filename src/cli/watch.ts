import { spawn } from 'node:child_process';
import type { PostgresDatabase, Reader } from '../core/result.ts';
import { startPage, type Page } from '../page/index.ts';
import { openPostgres } from '../readers/postgres/index.ts';
import { startSession } from '../session/index.ts';

/** Runs until Ctrl+C. Fails with one plain sentence if the database can't be opened or read. */
export async function watch(database: PostgresDatabase): Promise<void> {
  const reader = await openPostgres(database);
  const stopped = new Promise<'stopped'>((resolve) => {
    // Once: a second Ctrl+C ends the program at once, should closing ever hang.
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => resolve('stopped'));
  });
  process.stdout.write("Getting ready. Don't click in your app yet.\n");
  const starting = start(reader);
  try {
    const page = await Promise.race([starting, stopped]);
    if (page === 'stopped') return;
    process.stdout.write(`Ready. Open ${page.address}\nPress Ctrl+C to stop.\n`);
    if (process.stdout.isTTY) openBrowser(page.address);
    await stopped;
    await page.close();
  } finally {
    starting.catch(() => {}); // closing the reader makes an unfinished first reading fail
    await reader.close();
  }
}

const start = async (reader: Reader): Promise<Page> => startPage(await startSession(reader));

/** The address is printed too, so a computer without a browser is no reason to fail. */
function openBrowser(address: string): void {
  const [command, ...args] = process.platform === 'darwin' ? ['open'] : process.platform === 'win32' ? ['cmd', '/c', 'start', ''] : ['xdg-open'];
  spawn(command!, [...args, address], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}
