#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { chooseDatabase } from './find-db/index.ts';
import { watch } from './watch.ts';

try {
  const { values } = parseArgs({ options: { db: { type: 'string' } } });
  const database = await chooseDatabase({ db: values.db });
  if (database?.kind === 'sqlite') throw new Error('RowRipple can only read Postgres so far. SQLite files come next.');
  if (database) await watch(database);
  else process.exitCode = 1;
} catch (e) {
  process.stderr.write(`${(e as Error).message}\n`);
  process.exitCode = 1;
}
