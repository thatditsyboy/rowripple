# Contributing

The most useful thing you can send is a case where RowRipple shows a wrong row or misses one. For anything larger than a small fix, please open an issue first.

## Run it from the code

You need Node 22.18 or newer in version 22, or Node 24 or newer. The published tool also runs on 22.16, but the tests don't.

```sh
npm ci
node src/cli/main.ts demo
npm run check
npm test
```

There is no build step while you work: Node runs the TypeScript files directly. `npm pack` builds the package.

### Tests with Postgres

Without a server, `npm test` skips the tests that need Postgres and says why. To run them, start a throwaway Postgres 17 that listens on 127.0.0.1 only. Use a superuser with a password, and make the server ask for it: with `trust` logins, two tests fail. The password must not be a common word, because one test searches for it in the saved files.

```sh
ROWRIPPLE_TEST_PG=postgres://tester:Pw-4417@127.0.0.1:5499/postgres npm test
```

**Never point this at a server you care about.** The tests create and drop databases and users.

Two more switches:

- `ROWRIPPLE_TEST_HEAVY=1` adds tests that move gigabytes and need about 2 GB of memory.
- `ROWRIPPLE_GENERATED_RUNS=200` plays 200 random stories. A failure prints the seed that repeats it.

## How the code is divided

A reader turns a database into a *reading*. The comparer turns two readings into a *result*. Everything else only shows results, so the page, the terminal and the JSON can't disagree.

| Folder in `src` | What it does |
|---|---|
| `core` | the shared types, the comparison, the findings and the limits. Touches no files, network or database |
| `readers` | one folder for each database |
| `session` | decides when to read while you click |
| `privacy` | hides values before a report is saved |
| `outputs` | terminal, JSON, HTML report, text for pull requests |
| `page` | the live page and the save screen |
| `demo` | the demo shop |
| `cli` | commands, messages, finding the database |

`test/borders` checks which folder may import which. The HTML and pull request reports may import only `privacy`, so they never receive a hidden value. If that test stops you, the code probably belongs somewhere else.

Start reading at `src/core/result.ts`. Its types and comments are the agreement between the parts.

## Add a database

1. Add its kind to `Database` and to the other types in `src/core/result.ts` that name the databases.
2. Write `src/readers/<name>/index.ts` with a function that returns a `Reader`. The rules stand above that type. The main ones: never write, take one consistent view, and name every table that can't be read.
3. In `test/contract`, add a file that makes an empty test database, like `sqlite-db.ts`. Then run `sharedCases` against your reader, and add cases for what is special about your database.
4. Teach `src/cli/find-db` to read its addresses. They must be on this computer.
5. Open it in `src/cli/watch.ts` and `src/cli/run.ts`.

A new driver is a new dependency, so ask first.

## Before you send a change

- `npm run check` and `npm test` pass.
- A test fails without your change.
- An error message says in plain words what happened and what to do next. It never holds a password or a row's contents.
- If you change `src/core/limits.ts`, change the README too. A test compares them.

## What we say no to

- **Writing to the database**, and that includes undo.
- **Remote databases**, even as an option.
- **Telemetry, accounts and a cloud service.**
- **Saying who or what caused a change.** Two readings can't show that.
- **Leaving out a table without naming it.**
- **Showing values in a saved report by default.**
