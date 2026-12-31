# Export all rows

**Status:** complete.

## Problem

An export wrote only the rows in the grid, which stop at the row cap. Binary values and vectors were summaries. The
only formats were CSV and Excel.

## Change

- `POST /api/export/full` asks for a file, reads the source again, and sends progress as NDJSON. A closed request
  cancels the query.
- `exportData` writes each row as it arrives (`rowWriter.ts`), in place of a full copy in memory. The agent's
  `export_data` uses the same code and gets the new formats.
- `ExecuteOptions.fullValues` and the same option of `readTablePage` (before: `fullVectors`) make an engine send
  whole binary values and vectors.
- A whole table is one `SELECT`. A filtered table reads pages through the adapter, because the adapters own the
  filter rules.
- `insert.ts` writes literals for each dialect.
- The store holds the running exports, and the status bar shows them.

2 million rows (150 MB) take about 3 seconds from SQLite to CSV, with about 330 MB of memory. The memory does not
grow with the row count for text formats. It grows for Excel: 1.2 million rows need about 1.3 GB.

## Spec impact

- **New:** `BASED-EXPORT-FULL`, `BASED-EXPORT-JSON`, `BASED-EXPORT-SQL`.
- **Modified:** `BASED-AGENT-EXPORT`, `BASED-GRID-EXPORT-STANDARD`.

## Not included

- Exact SQL Server `decimal` values over 15 digits: the driver returns them as floating-point numbers.
- Backpressure: a source that is much faster than the disk could fill the memory. The file writes are synchronous,
  so this did not occur in the tests.
- An export of several tables in one step.
