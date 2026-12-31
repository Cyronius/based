# Copy tables between connections

**Status:** complete.

## Problem

To move a table to another database, a user had to export a file and import it by hand, after making the table
with the right types.

## Change

- `transfer/columnTypes.ts` maps types between engines and writes each value for its target column.
- `transfer/transfer.ts` plans and runs the copy. It reads with the reader of the full export, makes the table
  with the table designer's SQL, and writes with the exporter's INSERT writer.
- The rows wait in memory, or in a temporary file, until the read is complete. Without this, a slow target would
  fill the memory, and a copy inside one SQLite file would lock itself.
- `/api/session/transfer/plan` and `/api/session/transfer/run`. Each opens the target and closes it again.
- A dialog for the choices, and the status bar entry of the full export for the progress.

## Spec impact

- **New:** `BASED-TRANSFER`, `BASED-TRANSFER-TYPES`, `BASED-TRANSFER-PLAN`, `BASED-TRANSFER-UI`.
- **Modified:** none.

## Not included

- Snowflake, LanceDB, and FAISS as targets.
- Defaults, other indexes, foreign keys, rules, and triggers of a new table.
- A copy of a query result.
- Bulk load commands. The copy uses INSERT statements with 100 rows each.
