import { IN_HELP, LIMITS, wrapped } from '../../core/limits.ts';

/** Each of these fits one screen of 80 by 24 characters. */

export const HELP = `RowRipple: click in an app, and see which rows changed in its database.
For apps you didn't write, on a local Postgres or SQLite. Read-only.

  npx rowripple                   in the app's folder: watch its database
  npx rowripple demo              try it on a small made-up shop
  npx rowripple run -- npm test   show which rows a command changed

It reads the database before and after a click, and compares the two readings.
Press "Start next action" on the page before each new click.

  --db <address>   name it yourself: --db postgres://dev@localhost:5432/shop
  --table <name>   give this table more than 5 seconds; it must fit in memory
  More: --version, and --json, --settle, --yes and others (see run --help)

Good to know (all limits: npx rowripple limits):
${LIMITS.slice(0, IN_HELP).map(({ text }) => wrapped(text, '    ', '  - ')).join('\n')}

Passwords: others on this computer can see what follows --db. Leave --db out,
wait until RowRipple asks for the address, and only then paste it.
Apps you don't trust: npx uses files from the folder you are in, so that folder
can replace RowRipple. Start it in an empty folder and paste the address there.
`;

export const DEMO_HELP = `Usage: npx rowripple demo

Starts a small made-up shop with its own database, and RowRipple watching it.
Place the order in the shop, then follow its link to see which rows changed.

It needs no database of yours, works offline and sends nothing.
Press Ctrl+C to stop. The shop and its data are then removed.
`;

export const RUN_HELP = `Usage: npx rowripple run [options] -- <command> [arguments]
Example: npx rowripple run -- npm test

Reads the database, runs the command, reads again and shows which rows changed.
The command gets its arguments exactly as written, without a shell.
For a pipe, start a shell yourself: -- sh -c "a | b"

  --db <address>      Postgres address or SQLite file. Without it, RowRipple
                      looks for one and asks.
  --yes               take the one it finds without asking, if there is only one
  --table <name>      give this Postgres table more than 5 seconds; it must fit
                      in memory. Tables that are skipped are always named
  --json <file>       also write the whole result as JSON, with real values
  --json -            write it to standard output; what the command prints there
                      then goes to standard error
  --use-last-connection  read even if Postgres has only one connection free
  --settle <seconds>  read again after this wait, and mark what was saved late

Exit code: the one of the command.
  70   RowRipple itself failed
  126  the command could not be started
  127  the command was not found
  128 plus the number of the signal, if a signal ended the command
`;
