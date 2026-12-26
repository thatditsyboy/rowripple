import path from 'node:path';
import type { Database } from '../core/result.ts';
import { startPage, type Page } from '../page/index.ts';
import { openPostgres } from '../readers/postgres/index.ts';
import { openSqlite } from '../readers/sqlite/index.ts';
import { startSession, TIMING } from '../session/index.ts';
import { openBrowser } from './browser.ts';
import { printable } from './find-db/address.ts';
import { letGoWhenPaused, whenStopped } from './stop.ts';

/**
 * Runs until Ctrl+C. Fails with one plain sentence if the database can't be opened or read.
 * `patientWith` names tables that may take as long as they need. `mayTakeLast`: also use the last free connection.
 */
export async function watch(database: Database, patientWith: readonly string[] = [], mayTakeLast = false): Promise<void> {
  const reader = database.kind === 'postgres' ? await openPostgres(database, undefined, mayTakeLast) : await openSqlite(database);
  const stopped = whenStopped();
  const noPause = letGoWhenPaused(() => reader.letGo?.());
  const session = startSession(reader, TIMING, patientWith);
  let page: Page | undefined;
  let forgetFile = (): void => {};
  try {
    page = await startPage(session, printable(database.kind === 'postgres' ? database.database : path.basename(database.file)));
    process.stdout.write(`Getting ready. Don't click in your app yet.\nIf no browser opens, open this address yourself: ${page.address}\n`);
    forgetFile = openBrowser(page.address);
    if (await Promise.race([session.ready, stopped]) === 'stopped') return;
    process.stdout.write('Ready. Click something in your app. Before each new click, press "Start next action" on the page.\nTo stop, save your report first, then press Ctrl+C here.\n');
    await stopped;
    process.stdout.write('Stopped. The page no longer works.\n');
  } finally {
    noPause();
    forgetFile();
    session.ready.catch(() => {}); // stopping makes an unfinished first reading fail
    session.close();
    await page?.close();
    await reader.close();
  }
}
