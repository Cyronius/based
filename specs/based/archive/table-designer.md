# Table designer

**Status:** complete.

## Problem

based could show and script a table, but it could not create or change one, except an empty LanceDB table. On
SQLite a change of a type or a key needs a new table and a copy of the rows, which is easy to get wrong by hand.

## Change

- `getTableDesign()` on the SQL Server, PostgreSQL, MySQL, and SQLite adapters gives a table in the form's shape.
  Each column has an ID that stays the same when its name changes, so a rename is not a removal.
- `tableDesign.ts` compares two designs and writes the SQL. It has no database access.
- `createTable.ts` reads `CREATE TABLE` text into its parts with the shared lexer. SQLite and MySQL need it,
  because their catalogs do not give every rule.
- `GET` and `POST /api/session/table-design` load a design and return the SQL. Neither changes the database.
- New tab kind `design` with the form and the SQL.

## Spec impact

- **New:** `BASED-TABLE-DESIGN`, `BASED-TABLE-DESIGN-UI`.
- **Modified:** none.

## Not included

- Snowflake and LanceDB.
- Changes to CHECK rules, computed expressions, and triggers. The form lists the rules and keeps them.
- The order of existing columns.
- Adding or removing the auto number of an existing SQL Server column: the server cannot do that.
- After an error in a SQLite rebuild, that query tab keeps its transaction open and its foreign key checks off.
  Roll back, then close the tab.
