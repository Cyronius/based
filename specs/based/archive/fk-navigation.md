# Follow foreign keys

**Status:** complete.

## Problem

To see the row behind a foreign key value, or the rows that use a row, you had to write a query.

## Change

- The cell menu of the Data view has links to the referenced row and to the referencing rows.
- A linked tab holds typed conditions (`TableTabState.link`), so values need no quotes or escapes.
- `getTableRelations` reads the keys of one table on SQL Server, PostgreSQL, and MySQL. Other engines filter
  the graph of `BASED-RELATIONS`.

## Spec impact

- **New:** `BASED-FK-NAVIGATION`.
- **Modified:** none. The links come after the actions of `BASED-GRID-CONTEXT-MENU`.

## Not included

- Links in query results, because a result column does not name its table on every engine.
- The SQL view of a linked tab shows all rows.
