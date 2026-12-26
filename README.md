<h1>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/thatditsyboy/rowripple/main/docs/images/banner-dark.svg">
  <img src="https://raw.githubusercontent.com/thatditsyboy/rowripple/main/docs/images/banner-light.svg" alt="RowRipple. Click in an app. See which rows changed in its database.">
</picture>
</h1>

**Click in an app. See which rows changed in its database.** For Postgres and SQLite, on your own computer.

[![npm version](https://img.shields.io/npm/v/rowripple?color=0b6b45)](https://www.npmjs.com/package/rowripple) [![MIT licence](https://img.shields.io/badge/licence-MIT-0b6b45)](LICENSE) ![Postgres 13 to 18, and SQLite](https://img.shields.io/badge/Postgres_13_to_18-SQLite-0b6b45)

## See it in 13 seconds

<picture>
  <source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/thatditsyboy/rowripple/main/docs/images/demo-dark.png">
  <source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/thatditsyboy/rowripple/main/docs/images/demo-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/thatditsyboy/rowripple/main/docs/images/demo-dark.gif">
  <img src="https://raw.githubusercontent.com/thatditsyboy/rowripple/main/docs/images/demo-light.gif" alt="A demo shop. One click on Place order. RowRipple then shows: 5 rows changed in 4 tables. Look here: emails got 2 rows that differ only in id.">
</picture>

The shop said all was well. RowRipple shows that the one order **queued the same email twice**. Try it yourself, without a database of your own:

```sh
npx rowripple demo
```

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/thatditsyboy/rowripple/main/docs/images/how-dark.svg">
  <img src="https://raw.githubusercontent.com/thatditsyboy/rowripple/main/docs/images/how-light.svg" alt="1. RowRipple reads your database. 2. You click in your app. 3. It reads again and shows only the rows that are different.">
</picture>

- **Nothing to add to your app.** No plugin, no code, no trigger.
- **It only reads.** RowRipple never writes to your database.
- **It says what it skipped.** Every table is checked, or named as not checked.
- **It stays on your computer.** No account and no telemetry.

## How to use it

You need [Node](https://nodejs.org) 22.16 or newer in version 22, or Node 24 or newer, and an app that uses Postgres or SQLite on your computer.

### 1. Start RowRipple

Start your app as usual. Then, in its folder:

```sh
npx rowripple
```

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/thatditsyboy/rowripple/main/docs/images/step-1-dark.png">
  <img src="https://raw.githubusercontent.com/thatditsyboy/rowripple/main/docs/images/step-1-light.png" width="800" alt="The terminal. RowRipple found the database shop in .env and asks: Read this database? The answer is yes.">
</picture>

It looks for the database address in `DATABASE_URL` and your `.env` files, and asks before it reads. **For a SQLite file**, name it:

```sh
npx rowripple --db ./app.db
```

### 2. Wait for "Ready", then click in your app

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/thatditsyboy/rowripple/main/docs/images/step-2-dark.png">
  <img src="https://raw.githubusercontent.com/thatditsyboy/rowripple/main/docs/images/step-2-light.png" width="800" alt="The RowRipple page in the browser. It says: Ready. Click something in your app.">
</picture>

A page opens in your browser. When it says "Ready", do one thing in your app: press a button, send a form, place an order.

### 3. Read the result

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/thatditsyboy/rowripple/main/docs/images/step-3-dark.png">
  <img src="https://raw.githubusercontent.com/thatditsyboy/rowripple/main/docs/images/step-3-light.png" width="800" alt="The result: 2 rows changed in 2 tables. One order was added, and the quantity in stock went from 12 to 11. Numbers 1 to 4 mark the parts explained below.">
</picture>

1. **How much changed.** RowRipple compared a reading from before your click with one from after it.
2. **Which tables**, and whether rows were added, changed or removed.
3. **Every changed row**, with the old value and the new one. Open a row to see all its columns.
4. **Press "Start next action" before the next click.** Otherwise the clicks are counted together.

A table that saves something all the time, such as a log? Press "Ignore this table". To stop RowRipple, press Ctrl+C in the terminal.

## See what a command changes

```sh
npx rowripple run --db ./app.db -- npm test
```

```text
2 rows changed in 1 table.

orders: 1 added, 1 changed
  ~ changed id=1  status: new -> paid
  + added   id=2  customer_id=1  total_cents=2400  status=new
```

Your command's exit code is kept. For rows that are saved late, add `--settle 3` to read again after 3 seconds.

## Use it from Claude Code, Codex and other AI tools

RowRipple comes with a [skill](skills/rowripple/SKILL.md): instructions that teach an AI coding tool when and how to use it. Add it to your project:

```sh
npx skills add thatditsyboy/rowripple
```

Then ask in your own words, for example: "Which rows does placing an order change? Does it save anything twice?"

- **It asks first.** The skill tells the AI tool to name the database and wait for your yes.
- **The AI tool sees real values** from the rows that changed, so use a development database.
- **By hand:** copy the folder `skills/rowripple` to `.claude/skills/` for Claude Code, or to `.agents/skills/` for Codex. The installer above is [a separate open-source tool](https://github.com/vercel-labs/skills) with its own anonymous usage statistics. `DISABLE_TELEMETRY=1` turns them off.

In a script, write the result as [JSON](docs/json.md):

```sh
npx rowripple run --yes --json changes.json -- npm test
```

`--yes` takes the database that RowRipple finds, if there is only one. Don't put a password after `--db`: other users of the computer can see it while RowRipple runs.

## Share a report

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/thatditsyboy/rowripple/main/docs/images/step-4-dark.png">
  <img src="https://raw.githubusercontent.com/thatditsyboy/rowripple/main/docs/images/step-4-light.png" width="800" alt="The page Save a report. On the left, a tick box for each column. On the right, a preview in which all values are hidden.">
</picture>

"Save report" makes one HTML file. Every value is hidden until you tick its column. Table and column names stay visible, so read the preview first. The person you send it to sees something like this, here for the order in the demo:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/thatditsyboy/rowripple/main/docs/images/report-dark.png">
  <img src="https://raw.githubusercontent.com/thatditsyboy/rowripple/main/docs/images/report-light.png" width="800" alt="A saved report of the demo order, with all values hidden.">
</picture>

## What it can't see

<!-- These sentences come from src/core/limits.ts. A test compares them. -->
- A row added and removed between the two readings can't be seen.
- Another program writing at the same time shows up too. We can't tell who made a change.
- Files, queues, caches and other databases are not compared.
- Very large tables may not be checked. They are always named.

<details>
<summary>More limits</summary>

- "Look here" appears when RowRipple notices that rows added to one table are the same except for an id the app made up and times from this action. It doesn't notice every double: it stays silent about log tables, unusual ids, three or more rows that arrive at regular intervals, most large imports and tables that also lost rows, so look at the rows too.
- The automatic tests pass on a Mac, on Linux and on Windows, and with Postgres 13 to 18. With real apps, RowRipple was tried only on a Mac with Postgres 17. Give it the address of Postgres itself, not of a connection pooler such as PgBouncer: if the pooler has few connections, your app may have to wait while RowRipple reads.
- A column that is added or dropped between the readings is not compared, and a note names it. A renamed table shows as all its old rows removed and all its new rows added. If a table is replaced by one with the same columns, their rows are compared one by one, without a note. Only if no column is the same are all rows shown as removed and added.
- A row that was changed twice shows as one change, from its first value to its last. In a table without a primary key, an edited row shows as one removed and one added.
- Only rows are compared. Counters (sequences), indexes, triggers, other structure and Postgres large objects are not.
- RowRipple uses one connection to Postgres. If it is the last free one, RowRipple leaves it to your app and does not read. With --use-last-connection it takes that one for as long as a reading lasts, and your app may be refused a connection meanwhile. With fewer than 25 free, it connects only for moments, about once a second, and while it reads. A reading gives way when the connections run out, but one of a slow table can take up to 5 seconds to notice, or longer with --table. An app that needs every connection at just such a moment can still be refused one. RowRipple reads every table at the start, and again whenever something is saved on that Postgres server, also by other programs or in other databases. In between it asks up to ten times a second whether anything was saved. All this appears in the query log of your Postgres, if you keep one. If your Postgres runs a trigger at every login and that trigger writes rows, those rows can be listed too. A note says so.
- Postgres money values are always shown like $12.34, whatever currency your database uses.
- An app can attach a second SQLite file to its first one. RowRipple sees only the file you name, and can't notice the other.
- While RowRipple copies a SQLite file, an app that never waits for locks can now and then get "database is locked". RowRipple steps aside when a Postgres migration needs a table, but the migration can wait a moment. CREATE INDEX CONCURRENTLY waits for the end of a reading. If you pause RowRipple with Ctrl+Z, it gives up its reading first. If it freezes in another way in the middle of a reading, a migration may have to wait until you end it.
- RowRipple keeps what it reads in memory. A database with several hundred megabytes can need 1 to 1.5 GB. A very unusual SQLite file can keep RowRipple so busy that Ctrl+C does nothing. Close the terminal window then.

</details>

## Other ways to do this

| | Good for | Compared with RowRipple |
|---|---|---|
| **Query logs** | Seeing each statement as it runs | RowRipple shows only which rows ended up different |
| **A script from an AI agent** | One app | It may be all you need |
| **[driftjs](https://github.com/pritam-ago/driftjs)** | Comparing snapshots of Postgres's `public` schema | It can restore old rows. RowRipple can't |
| **[diffium-db](https://github.com/kubeden/diffium-db)** | Watching rows and structure in Postgres | Works in the terminal |
| **[tabletrace](https://github.com/monorka/tabletrace-cli)** | Watching Postgres tables you pick | Works in the terminal or a [desktop app](https://github.com/monorka/tabletrace-oss) |
| **[dbwatch](https://github.com/kanchingyg/dbwatch)** | Comparing a SQLite or local D1 file around a command | It can undo, and has an MCP server |

Pick RowRipple to click in the app and read the result in a browser, or to send a report with values hidden. It names every table it didn't check.

## Privacy

- No telemetry, no account. RowRipple sends your data nowhere. Only `npx` contacts npm, to download it: 15 small packages, no install scripts.
- Every reading of Postgres runs in a transaction that Postgres itself keeps read-only. SQLite files are opened read-only.
- Addresses on other computers are refused, but a tunnel looks local. Through one, RowRipple would read that whole database, even production.
- The live page shows real values. It opens only on your computer, and only with the secret address that RowRipple prints. The address stays in your browser's history and stops working when RowRipple stops.
- `npx` uses files from the folder you are in. For an app you don't trust, start RowRipple in an empty folder and paste the address there.

## What it was tested with

| | System | Postgres | Node |
|---|---|---|---|
| Automatic tests | Mac with Apple silicon | 17 | 24 |
| | Linux (Ubuntu) | 13 to 18 | 24, and 22 with Postgres 17 |
| | Windows Server 2025 | one version | 24 |
| Real apps: Rails, Django, Next.js with Prisma, Knex | Mac | 17 | 24 |

All automatic tests also cover SQLite files. Not tried: Docker itself, Windows 10 and 11, Macs with Intel chips. Needs Node 22.16 or newer in version 22, or Node 24 or newer.

## Something wrong?

[Open an issue](https://github.com/thatditsyboy/rowripple/issues) with your database, its version and what you expected. Leave out private data. [Security problems](SECURITY.md) go elsewhere.

[Contributing](CONTRIBUTING.md) · [Changes](CHANGELOG.md) · [MIT licence](LICENSE)
