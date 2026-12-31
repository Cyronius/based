# SQLite

**Status:** complete.

## Problem

based could not open SQLite files.

## Change

- A new engine `sqlite` in the registry, with its adapter, dialect, prompts, and keyword list.
- Driver: `bun:sqlite`, not `libsql`. In tests, `libsql` ignored its `readonly` option and wrote to the
  file, crashed on invalid text, and cut text at a NUL character.
- `bun:sqlite` has no interrupt and blocks its thread, so it runs in child processes over IPC.
- `bun:sqlite` returns rows as objects and loses repeated column names. based runs such a query as a
  subquery, where SQLite numbers the names, and removes the numbers again.
- `ExecuteOptions.readOnly` asks the engine itself to refuse writes. The agent's `run_query` and exports
  set it. Engines without such a mode ignore it.
- A "file" field now opens a file dialog; before, it opened a folder dialog.
- Routes without a `schema` parameter use the engine's default schema, not `dbo`.
- CSV import sends 64-bit integers as text, because a JS number changed their last digits.

## Spec impact

- **New:** `BASED-SQLITE-ENGINE`, `BASED-SQLITE-PROCESS`, `BASED-SQLITE-VALUES`, `BASED-SQLITE-EDIT`,
  `BASED-SQLITE-SCRIPT`.
- **Modified:** `BASED-SNOWFLAKE-DML` (the identifier guard on SQLite).

## Not included

- File association for `.db` and `.sqlite`.
- Encrypted files (SQLCipher).
- Attached databases in the explorer. `ATTACH` works in a query tab.
