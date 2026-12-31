# More objects in the explorer

**Status:** complete.

## Problem

The explorer had tables, views, procedures, and functions. A user could see an index or a trigger only in the details
of its table, and could not see a sequence, a synonym, or a type at all.

A second fault: a script of two or more objects had `GO` between them on every engine. Only SQL Server accepts `GO`.

## Change

- `EngineCapabilities.catalog` names the kinds. `listCatalog(kind)` lists one kind, `catalogDdl(object)` gives its
  CREATE and DROP text. `/api/session/catalog` and `/api/session/script` use them.
- The CREATE text comes from the engine where the engine has it: `sqlite_master`, `pg_get_indexdef`,
  `pg_get_triggerdef`, `SHOW CREATE`, `GET_DDL`, `sys.sql_modules`. based builds the rest from the catalog.
- The explorer's rows, selection, keys, and menu work for these objects in the same way.
- `GO` stays between scripts on SQL Server only.

## Spec impact

- **New:** `BASED-EXPLORER-CATALOG`.
- **Modified:** `BASED-SCRIPT-API`, `BASED-UI-SCRIPT-AS`.

## Not included

- MySQL events, PostgreSQL event triggers, rules, and extensions, SQL Server partition functions.
- The Snowflake part has no live test.
