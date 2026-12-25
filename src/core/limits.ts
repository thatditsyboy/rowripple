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
  { title: 'Tested only here', text: 'RowRipple has been tested only on a Mac and with Postgres 17. Windows, Linux, other versions of Postgres and connection poolers such as PgBouncer are untested. Give it the address of Postgres itself, not of a pooler.' },
  { title: 'Tables that change themselves', text: 'A column that is added or dropped between the readings is not compared. A table that is renamed or replaced shows as all its old rows removed and all its new rows added. A note names both.' },
  { title: 'Tables without a primary key', text: 'In a table without a primary key, an edited row shows as one removed and one added.' },
  { title: 'Structure', text: 'Only rows are compared. Counters (sequences), indexes, triggers, other structure and Postgres large objects are not.' },
  { title: 'Login triggers', text: 'RowRipple logs in for each reading. If your Postgres runs a trigger at every login and that trigger writes rows, those rows can be listed too. A note says so.' },
  { title: 'Money', text: 'Postgres money values are always shown like $12.34, whatever currency your database uses.' },
  { title: 'Attached SQLite files', text: "An app can attach a second SQLite file to its first one. RowRipple sees only the file you name, and can't notice the other." },
  { title: 'SQLite apps that never wait', text: 'While RowRipple copies a SQLite file, an app that never waits for locks can now and then get "database is locked".' },
  { title: 'Memory', text: 'RowRipple keeps what it reads in memory. A database with several hundred megabytes of text can need about 1 GB.' },
  { title: 'Unusual SQLite files', text: 'A very unusual SQLite file can keep RowRipple so busy that Ctrl+C does nothing. Close the terminal window then.' },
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
