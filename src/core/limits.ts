/**
 * What RowRipple can't see or promise. Help, README and page take these words from here, so that they
 * never say different things. This file imports nothing.
 */
export interface Limit {
  readonly title: string;
  readonly text: string;
}

/** The most important ones come first. Help shows the first `IN_HELP`. */
export const LIMITS: readonly Limit[] = [
  { title: 'Between the two readings', text: "A row added and removed between the two readings can't be seen." },
  { title: 'Other programs', text: "Another program writing at the same time shows up too. We can't tell who made a change." },
  { title: 'Only this database', text: 'Files, queues, caches and other databases are not compared.' },
  { title: 'Large tables', text: 'Very large tables may not be checked. They are always named.' },
  { title: 'The hint "Look here"', text: `"Look here" appears when RowRipple notices that rows added to one table are the same except for an id the app made up and times from this action. It doesn't notice every double: it stays silent about log tables, unusual ids, three or more rows that arrive at regular intervals, most large imports and tables that also lost rows, so look at the rows too.` },
  { title: 'What it was tested with', text: 'The automatic tests pass on a Mac, on Linux and on Windows, and with Postgres 13 to 18. With real apps, RowRipple was tried only on a Mac with Postgres 17. Give it the address of Postgres itself, not of a connection pooler such as PgBouncer: if the pooler has few connections, your app may have to wait while RowRipple reads.' },
  { title: 'Tables that change themselves', text: 'A column that is added or dropped between the readings is not compared, and a note names it. A renamed table shows as all its old rows removed and all its new rows added. If a table is replaced by one with the same columns, their rows are compared one by one, without a note. Only if no column is the same are all rows shown as removed and added.' },
  { title: 'Tables without a primary key', text: 'A row that was changed twice shows as one change, from its first value to its last. In a table without a primary key, an edited row shows as one removed and one added.' },
  { title: 'Structure', text: 'Only rows are compared. Counters (sequences), indexes, triggers, other structure and Postgres large objects are not.' },
  { title: 'Connections and queries', text: `RowRipple uses one connection to Postgres. If it is the last free one, RowRipple leaves it to your app and does not read. With --use-last-connection it takes that one for as long as a reading lasts, and your app may be refused a connection meanwhile. With fewer than 25 free, it connects only for moments, about once a second, and while it reads. A reading gives way when the connections run out, but one of a slow table can take up to 5 seconds to notice, or longer with --table. An app that needs every connection at just such a moment can still be refused one. RowRipple reads every table at the start, and again whenever something is saved on that Postgres server, also by other programs or in other databases. In between it asks up to ten times a second whether anything was saved. All this appears in the query log of your Postgres, if you keep one. If your Postgres runs a trigger at every login and that trigger writes rows, those rows can be listed too. A note says so.` },
  { title: 'Money', text: 'Postgres money values are always shown like $12.34, whatever currency your database uses.' },
  { title: 'Attached SQLite files', text: "An app can attach a second SQLite file to its first one. RowRipple sees only the file you name, and can't notice the other." },
  { title: 'Waiting for each other', text: 'While RowRipple copies a SQLite file, an app that never waits for locks can now and then get "database is locked". RowRipple steps aside when a Postgres migration needs a table, but the migration can wait a moment. CREATE INDEX CONCURRENTLY waits for the end of a reading. If you pause RowRipple with Ctrl+Z, it gives up its reading first. If it freezes in another way in the middle of a reading, a migration may have to wait until you end it.' },
  { title: 'Memory and unusual files', text: 'RowRipple keeps what it reads in memory. A database with several hundred megabytes can need 1 to 1.5 GB. A very unusual SQLite file can keep RowRipple so busy that Ctrl+C does nothing. Close the terminal window then.' },
];
export const IN_HELP = 3;

/** For `npx rowripple limits`. */
export const limitsText = (): string => `What RowRipple can't see or promise:\n\n${LIMITS.map(({ title, text }) => `${title}\n${wrapped(text, '  ')}`).join('\n\n')}\n`;

const WIDTH = 80;

/** Breaks a sentence into lines that fit a small terminal. `first` starts the first line, `indent` the others. */
export function wrapped(text: string, indent: string, first = indent): string {
  const lines: string[] = [];
  let line = first;
  for (const word of text.split(' ')) {
    if (line.length + word.length > WIDTH && line.trim() !== '') { lines.push(line.trimEnd()); line = indent; }
    line += `${word} `;
  }
  return [...lines, line.trimEnd()].join('\n');
}
