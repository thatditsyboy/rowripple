import dns from 'node:dns/promises';
import type { Database } from '../../core/result.ts';
import { LOOPBACK, printable, readAddress } from './address.ts';
import type { Env } from './env-file.ts';
import { FILES, PLACES, repositoryAround } from './files.ts';
import { search, type Found } from './search.ts';
import { terminal, type Terminal } from './terminal.ts';

/** What to do after the search. */
export type Next =
  | { readonly kind: 'stop'; readonly message: string }
  | { readonly kind: 'confirm'; readonly question: string; /** What Enter alone means. */ readonly enterIsYes: boolean }
  | { readonly kind: 'choose' | 'type'; readonly question: string };

const useDb = (isRun: boolean): string => `npx rowripple ${isRun ? 'run ' : ''}--db postgres://USER@localhost:5432/NAME${isRun ? ' -- npm test' : ''}`;

const PASTE = 'Paste the address of the local database, such as\npostgres://USER:PASSWORD@localhost:5432/NAME (it stays hidden), or press Enter to stop: ';

/** A choice of one key, on one screen. */
const MOST_CHOICES = 9;

export function decide({ candidates, copies, refused, unclear }: Found, interactive: boolean, folder: string, isRun = false): Next {
  const [first] = candidates;
  const whole = first ? undefined : repositoryAround(folder);
  const shown = candidates.slice(0, MOST_CHOICES);
  const lines = (sentences: readonly string[]): string => sentences.slice(0, MOST_CHOICES).map((sentence) => `${sentence}\n`).join('');
  const notes = lines(first ? refused : [...refused, ...unclear]);
  const nothing = refused.length > 0 && !first ? notes : `${notes}No complete database address found in ${printable(folder)}. ${whole ? `It is part of ${printable(whole)}. If the address is kept there, go there and try again.` : "If that is not the app's folder, go there and try again."}\nRowRipple looked in DATABASE_URL and in ${FILES.join(', ')} (${PLACES}).\n`;
  if (!interactive) {
    const list = shown.map((c) => `Found in ${c.source}: ${c.label}.\n`).join('');
    return { kind: 'stop', message: `${first ? notes + list : nothing}RowRipple can't ask here, because there is no terminal. ${isSure(candidates, refused) ? 'To read the one it found, add --yes.' : ''}${isSure(candidates, refused) ? ' To name another' : 'Say which database to read'}: ${useDb(isRun)}\n` };
  }
  if (!first) return { kind: 'type', question: `${nothing}To see RowRipple on a small demo shop instead: npx rowripple demo\n${PASTE}` };
  const hidden = leftOut(copies);
  if (candidates.length === 1) {
    const found = `${notes}${hidden}Found in ${first.source}: ${first.label}.`;
    return first.doubt === undefined ? { kind: 'confirm', question: `${found} Read this database? [Y/n] `, enterIsYes: true }
      : { kind: 'confirm', question: `${found}\n${first.doubt}\nRead this database anyway? [y/N] `, enterIsYes: false };
  }
  const list = shown.map((c, i) => `  ${i + 1}. ${c.label} (${c.source})\n${c.doubt === undefined ? '' : `     ${c.doubt}\n`}`).join('');
  const more = candidates.length > shown.length ? `  ${candidates.length - shown.length} more are not shown. Use --db for those.\n` : '';
  return { kind: 'choose', question: `${notes}${hidden}Found ${candidates.length} databases:\n${list}${more}Which one should RowRipple read? [1-${shown.length}, Enter for none] ` };
}

const leftOut = (copies: number): string => (copies > 0 ? `Not offered: ${copies} test, shadow or replica ${copies === 1 ? 'database' : 'databases'}. Use --db for those.\n` : '');

/** Exactly one, nothing speaks against it, and no address that can't be used came before it. */
const isSure = (candidates: Found['candidates'], refused: Found['refused']): boolean => candidates.length === 1 && refused.length === 0 && candidates[0]!.doubt === undefined;

export interface Options {
  /** The value of --db. */
  readonly db?: string | undefined;
  /** Take the database it finds without asking, if there is only one and no doubt about it. */
  readonly yes?: boolean | undefined;
  /** For the advice in messages. */
  readonly isRun?: boolean;
  readonly folder?: string; readonly env?: Env; readonly terminal?: Terminal;
  readonly localhost?: () => Promise<readonly string[]>;
}

/** The database the user agreed to, or null. Then the reason is already on the screen. */
export async function chooseDatabase(options: Options = {}): Promise<Database | null> {
  const screen = options.terminal ?? terminal;
  // Before the search, which takes a moment: nothing typed from now on may be shown.
  if (options.db === undefined && screen.interactive) screen.takeKeyboard();
  try { return await choose(options, screen); } finally { screen.releaseKeyboard(); }
}

async function choose(options: Options, screen: Terminal): Promise<Database | null> {
  const { db, folder = process.cwd(), env = process.env } = options;
  const localhost = await (options.localhost ?? localhostAddresses)();
  const use = (text: string, where: string): Database | null => {
    const read = readAddress(text, where, folder, env, localhost, true);
    screen.write('refused' in read ? `${read.refused}\n` : `Using ${read.label}.\n`);
    return 'refused' in read ? null : read.database;
  };
  if (db !== undefined) return use(db, 'The address after --db');

  const found = search(folder, env, localhost);
  if (options.yes && isSure(found.candidates, found.refused)) {
    const [only] = found.candidates;
    screen.write(`${leftOut(found.copies)}Using ${only!.label} (found in ${only!.source}).\n`);
    return only!.database;
  }
  const next = decide(found, screen.interactive, folder, options.isRun);
  if (next.kind === 'stop') { screen.write(next.message); return null; }
  const ask = async (question: string, hidden: boolean): Promise<string | undefined> => (await screen.ask(question, hidden))?.trim();
  if (next.kind !== 'type') {
    const answer = await ask(next.question, false);
    const chosen = next.kind === 'confirm' && answer !== undefined && (/^y(?:es)?$/i.test(answer) || (answer === '' && next.enterIsYes)) ? found.candidates[0]
      : next.kind === 'choose' && /^[1-9]$/.test(answer ?? '') ? found.candidates[Number(answer) - 1] : undefined;
    if (chosen) return chosen.database;
    if (answer === undefined) return stopped(screen);
  }
  // Also after a "no": the help promises that somebody who waits can paste an address here.
  const address = await ask(next.kind === 'type' ? next.question : PASTE, true);
  return address ? use(address, 'That address') : stopped(screen);
}

function stopped(screen: Terminal): null {
  screen.write('Stopped. Nothing was read.\n');
  return null;
}

/** In this computer's own order, so that RowRipple reaches the same server as the app. */
async function localhostAddresses(): Promise<readonly string[]> {
  try { return (await dns.lookup('localhost', { all: true })).map((a) => a.address); } catch { return LOOPBACK; }
}
