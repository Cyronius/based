# Read-only gate: one scan, fail closed

**Modified requirements:** BASED-AGENT-RUNQUERY, BASED-UI-READONLY-MIRROR.

## Problem

`isReadOnly` removed comments first and strings second, each with its own regex. A comment mark inside
a string hid the SQL after it, so `SELECT '--' ; DELETE FROM t` counted as read-only. The agent's
`run_query` and `export_data` could then write without an approval card, and the chat showed Run.

## Change

- One left-to-right scan. Core and the webview keep identical copies until the shared SQL package lands.
- The gate does not know the engine, so the text must be a read under the SQL Server, Snowflake, and
  DuckDB rules. Text that cannot be read for sure is refused.
- Each statement must lead with `SELECT` or `WITH`. SQL Server text is checked per `GO` batch.
- The approval card and tab titles use the same single-pass strip.

## Limits

- Functions that write (`NEXT VALUE FOR`, `OPENQUERY`) still pass. Only a read-only login stops those.
- Some valid reads are refused, for example `SELECT 'C:\'` or a temp table named `#update`. The agent
  can still send them through `run_mutation`.
