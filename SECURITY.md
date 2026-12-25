# Security

## Report a problem

Please don't open a public issue. On GitHub, open the Security tab of this repository and choose "Report a vulnerability". Only the maintainer sees it. Give the steps to repeat the problem and the output of `npx rowripple --version`. Use made-up data.

Only the latest version gets fixes.

## What we count as a security problem

- RowRipple writes to the database it watches.
- It connects to a database on another computer. A tunnel looks local, so that case is a known limit.
- Another website, or another user of the computer, can read or control the live page.
- Text from a database runs as code on the page, in a report or in the terminal.
- A saved report holds a value from a column that nobody ticked.
- A password appears in a message, a file or a report.

## How it is built to prevent that

- Postgres is read in read-only transactions. SQLite files are opened read-only.
- Only addresses of this computer are accepted.
- The live page listens on 127.0.0.1 only. Its address holds a random secret, and requests from other websites are refused.
- Reports are made from a copy of the result that has no hidden values in it.

## What you should know

- The live page, the terminal output and `--json` show real values.
- A saved report shows table and column names. They can be private too.
- What you type after `--db` stays in your shell's history, and other users of the computer can see it in the list of running programs. Leave `--db` out, wait until RowRipple asks for the address, and paste it there.
- `npx` uses files from the folder you are in, so that folder can replace RowRipple. For an app you don't trust, start it in an empty folder and paste the address there.
