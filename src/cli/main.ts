#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { demo } from './demo.ts';
import { chooseDatabase } from './find-db/index.ts';
import { run } from './run.ts';
import { watch } from './watch.ts';

if (process.argv[2] === 'run') process.exitCode = await run(process.argv.slice(3));
else await main();

async function main(): Promise<void> {
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: { db: { type: 'string' } } });
    const [command, ...extra] = positionals;
    if (extra.length > 0 || (command !== undefined && command !== 'demo')) {
      throw new Error('RowRipple does not know this command. Use "npx rowripple" in the folder of your app, "npx rowripple demo", or "npx rowripple run -- <command>".');
    }
    if (command === 'demo') await demo();
    else {
      const database = await chooseDatabase({ db: values.db });
      if (database?.kind === 'sqlite') throw new Error('RowRipple can only read Postgres so far. SQLite files come next.');
      if (database) await watch(database);
      else process.exitCode = 1;
    }
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n`);
    process.exitCode = 1;
  }
}
