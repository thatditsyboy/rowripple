# The JSON format

`npx rowripple run --json <file> -- <command>` writes the whole result to a file. With `--json -` it goes to standard output, and what the command prints there goes to standard error.

**The JSON holds real values from your database.** If RowRipple itself fails (exit code 70), it writes no file, and an older file with that name stays as it was. So check the exit code first.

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

Values are always text, also numbers and dates. A missing value (NULL) is `null`. Without a primary key, an edited row is listed as one removed and one added row.

### An entry in `notChecked`

| Field | Meaning |
|---|---|
| `code` | the reason for a program: `hidden-rows`, `locked`, `no-permission`, `too-large`, `too-slow`, `muted`, `other-database`, `unsupported` or `failed` |
| `reason` | the reason for a person |
| `roughRows` | about how many rows the table has, if that is known |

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
| `late` | positions in `changes` of what was seen only after that wait |

## Check it in a script

An empty `changes` list is not enough to say that nothing changed. Look at `notChecked` too.
