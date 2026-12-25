import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { demo } from './demo.ts';
import { chooseDatabase } from './find-db/index.ts';
import { sentenceFor } from './messages/errors.ts';
import { DEMO_HELP, HELP } from './messages/help.ts';
import { limitsText } from '../core/limits.ts';
import { run } from './run.ts';
import { watch } from './watch.ts';

/** `watch` can do it. Switch this on once the review of the SQLite reader allows it. */
const OPENS_OWN_SQLITE_FILES: boolean = false;

/** Takes what follows "rowripple" on the command line and returns the exit code. */
export async function program(args: readonly string[]): Promise<number> {
  const [command, ...rest] = args;
  if (command === 'run') return run(rest);
  try { return await others(args); } catch (e) {
    process.stderr.write(`${sentenceFor(e)}\n`);
    return 1;
  }
}

async function others(args: readonly string[]): Promise<number> {
  const { values, positionals: [command, ...extra] } = readOptions(args);
  const say = (text: string): number => { process.stdout.write(text); return 0; };
  if (values.version) return say(`${version()}\n`);
  if (values.help) return say(command === 'demo' ? DEMO_HELP : HELP);
  if (extra.length === 0) {
    if (command === 'help') return say(HELP);
    if (command === 'limits') return say(limitsText());
    if (command === 'demo') { await demo(); return 0; }
    if (command === undefined) return live(values.db);
  }
  // The address is not repeated: it can hold a password.
  if (/:\/\/|\.(?:db|sqlite3?)$/i.test(command ?? '')) throw new Error('To name a database, write --db before it, as in: npx rowripple --db postgres://dev@localhost:5432/shop');
  throw new Error('RowRipple does not know this command. To see which rows a command changes: npx rowripple run -- npm test. For all the others: npx rowripple --help');
}

function readOptions(args: readonly string[]) {
  try {
    return parseArgs({ args: [...args], allowPositionals: true, options: { db: { type: 'string' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' } } });
  } catch {
    // Node's message can repeat an address with its password.
    throw new Error('RowRipple does not know one of these options, or a value is missing after it. For the list: npx rowripple --help');
  }
}

async function live(db: string | undefined): Promise<number> {
  const database = await chooseDatabase({ db });
  if (!database) return 1; // chooseDatabase has said why
  if (database.kind === 'sqlite' && !OPENS_OWN_SQLITE_FILES) {
    throw new Error("The live page can't open your own SQLite file yet. This already works: npx rowripple run --db ./app.db -- npm test, with your file and your command.");
  }
  await watch(database);
  return 0;
}

const version = (): string => (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;
