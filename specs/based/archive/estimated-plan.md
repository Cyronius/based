# Plan without a run

**Status:** complete.

## Problem

based showed a plan only after it ran the query. A person who wants to know if a query is slow, or what a `DELETE`
touches, had to run it first.

## Change

- `ExecuteOptions.estimate` asks each engine for its plan and runs nothing.
- Plan chunks carry `estimated`, and the Plan view says so. This also marks the estimates that PostgreSQL and MySQL
  already gave for statements that write.
- `parsePlanXml` reads every statement of a batch, also inside `IF` and `ELSE`. One plan tab shows one statement.
- Ctrl+L and a button in the tab strip.

The tests also found a fault in the SQLite plan code: an open plan statement blocked the next commit. The
correction is in the SQLite branch.

## Spec impact

- **New:** `BASED-ESTIMATED-PLAN`.
- **Modified:** `BASED-UI-SHORTCUTS`.

## Not included

- Snowflake was not tested with a real account. A unit test uses the two formats from its documentation.
- Ctrl+L no longer selects the line in the editor.
