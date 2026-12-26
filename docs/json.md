# The JSON format

`npx rowripple run --json <file> -- <command>` writes the whole result to a file. With `--json -` it goes to standard output, and what the command prints there goes to standard error.

**The JSON holds real values from your database.**

**No file means no result.** Before it does anything else, RowRipple deletes an older result with that name. So keep a copy if you want to compare it with the next one. It writes the new one only at the end, so there is no file if the command wasn't found (exit code 127) or couldn't start (126), if RowRipple itself failed (70), or if RowRipple was stopped before the end. Look for the file, not at the exit code: your command can end with the same codes.

A file with that name that isn't a RowRipple result stays until a new result replaces it.

## Example

A command added one order. The `customers` table did not change.

```json
{
  "format": 1,
  "database": "sqlite",
  "from": 1767225600000,
  "to": 1767225600350,
  "checked": [
    { "table": { "schema": null, "name": "customers" }, "rowsBefore": 1, "rowsAfter": 1 },
    { "table": { "schema": null, "name": "orders" }, "rowsBefore": 1, "rowsAfter": 2 }
  ],
  "notChecked": [],
  "views": [],
  "changes": [
    {
      "table": { "schema": null, "name": "orders" },
      "kind": "added",
      "key": { "id": "2" },
      "before": null,
      "after": { "id": "2", "customer_id": "1", "total_cents": "2400", "status": "new" }
    }
  ],
  "links": [
    {
      "from": { "schema": null, "name": "orders" },
      "fromColumns": ["customer_id"],
      "to": { "schema": null, "name": "customers" },
      "toColumns": ["id"]
    }
  ],
  "findings": [],
  "notes": [],
  "run": { "exitCode": 0, "settleSeconds": 0, "late": [] }
}
```

## Fields

| Field | Meaning |
|---|---|
| `format` | `1`. It goes up when an older program would misread the file. New fields may appear without that, so ignore fields you don't know |
| `database` | `"postgres"` or `"sqlite"` |
| `from`, `to` | when the two readings were taken, in milliseconds since 1970 |
| `checked` | the tables that were compared, with their number of rows before and after |
| `notChecked` | the tables that were not compared. Nothing is known about changes in them |
| `views` | the views. They are not compared |
| `changes` | the rows that are different |
| `links` | the foreign keys that the database declares |
| `findings` | things worth a look, such as the same row added twice. They may be intended |
| `notes` | sentences for a person |
| `run` | how the command ended |

A table is always `{ "schema", "name" }`. In SQLite, `schema` is `null`.

### An entry in `changes`

| Field | Meaning |
|---|---|
| `kind` | `"added"`, `"removed"` or `"changed"` |
| `key` | the primary key, or `null` if the table has none |
| `before` | the row before. `null` for an added row |
| `after` | the row after. `null` for a removed row |
| `changedColumns` | the names of the columns that differ. Only for `"changed"` |

Values are always text, also numbers and dates. In SQLite, bytes are written as `X'00FF'`, and text that could be mistaken for a number or for bytes gets quotes: `'42'`. A missing value (NULL) is `null`. Without a primary key, an edited row is listed as one removed and one added row.

### An entry in `notChecked`

| Field | Meaning |
|---|---|
| `code` | the reason for a program: `hidden-rows`, `locked`, `no-permission`, `too-large`, `too-slow`, `muted`, `other-database`, `unsupported` or `failed` |
| `reason` | the reason for a person |

### An entry in `findings`

| Field | Meaning |
|---|---|
| `rule` | `"same-row-added-twice"` |
| `changes` | positions in the `changes` list, counted from 0 |
| `message` | one sentence for a person |

### `run`

| Field | Meaning |
|---|---|
| `exitCode` | the exit code of the command |
| `settleSeconds` | the wait given with `--settle`, or 0 |
| `late` | positions in `changes` of the rows first seen after that wait. A row that was already there and only changed again is not among them |

## Check it in a script

An empty `changes` list is not enough to say that nothing changed. Look at `notChecked` too.
