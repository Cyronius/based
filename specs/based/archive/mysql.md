# MySQL and MariaDB

**Status:** complete.

## Problem

based could not connect to MySQL or MariaDB.

## Change

- A new engine `mysql` with the `mysql2` driver, on the shared `ServerSession` and tunnel code.
- The transaction state comes from the status that the server sends with each answer.
- `SqlDialect.defaultRow` replaces `supportsDefaultValues`, because MySQL writes `() VALUES ()`.
- One list of numeric type names in the UI (`gridView.ts`) replaces three.
- The grid and CSV import send any number with more than 15 digits as text, not only integers.

## Spec impact

- **New:** `BASED-MYSQL-ENGINE`, `BASED-MYSQL-VALUES`, `BASED-MYSQL-SCRIPT`.
- **Modified:** `BASED-TUNNEL` (MySQL), `BASED-SNOWFLAKE-DML` (the identifier guard on MySQL).

## Not included

- Events, users, and Unix sockets. Objects of other databases on the server: pick that database first.
- Lexer support for the SQL modes `ANSI_QUOTES` and `NO_BACKSLASH_ESCAPES`.
