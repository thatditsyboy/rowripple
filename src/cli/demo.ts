import type { Reader } from '../core/result.ts';
import { createShop } from '../demo/index.ts';
import { startPage, type Page } from '../page/index.ts';
import { sqlite } from '../readers/sqlite/driver.ts';
import { openSqlite } from '../readers/sqlite/index.ts';
import { startSession, type Session } from '../session/index.ts';
import { openBrowser } from './browser.ts';

/** Runs a small shop with RowRipple watching it, until Ctrl+C. Nothing stays behind. */
export async function demo(): Promise<void> {
  const stopped = new Promise<'stopped'>((resolve) => {
    // Once: a second Ctrl+C ends the program at once, should closing ever hang.
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, () => resolve('stopped'));
  });
  const shop = createShop(sqlite());
  let reader: Reader | undefined;
  let session: Session | undefined;
  let page: Page | undefined;
  let forgetFile = (): void => {};
  try {
    process.stdout.write('Starting a small demo shop, with RowRipple watching its database. This takes a few seconds.\n');
    reader = await openSqlite({ kind: 'sqlite', file: shop.file });
    session = startSession(reader);
    page = await startPage(session);
    // The shop opens only now: an order before the starting point is fixed would not show.
    if (await Promise.race([session.ready, stopped]) === 'stopped') return;
    const address = await shop.open(page.address);
    page.linkTo('the demo shop', address);
    process.stdout.write(`Ready. Place the order in the shop, then see what it changed.\n  Shop:      ${address}\n  RowRipple: ${page.address}\nIf no browser opens, open the shop's address yourself. Press Ctrl+C here to stop.\nThe shop and its data are then removed.\n`);
    forgetFile = openBrowser(address);
    await stopped;
  } finally {
    forgetFile();
    session?.ready.catch(() => {}); // stopping makes an unfinished first reading fail
    session?.close();
    await page?.close();
    await reader?.close();
    await shop.close();
  }
}
