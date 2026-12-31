# Format SQL

**Status:** complete.

## Problem

based had no formatter, so a query from a log or from a colleague stayed on one line.

## Change

- `@based/sql/format`: `formatSql` finds the queries with the shared lexer and returns edits. The UI loads it at the
  first use, because `sql-formatter` is large.
- `sql-formatter` (MIT) decides the line breaks for each dialect. Its own output is not used: it splits operators that
  it does not know, and it breaks T-SQL scripts with `IF` and `BEGIN`. The original tokens go back between its breaks.
- A toolbar button, a menu item in the editor, and Shift+Alt+F.

## Spec impact

- **New:** `BASED-SQL-FORMAT`.
- **Modified:** `BASED-UI-SHORTCUTS`.

## Not included

- A setting for upper-case keywords. A word such as `name` can be a column, and column names can be case-sensitive.
