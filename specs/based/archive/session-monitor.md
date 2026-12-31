# Session monitor

**Status:** complete.

## Problem

When a query hangs because another session holds a lock, a user had to know the system views of each server to find
that session.

## Change

- `listSessions`, `listLocks`, and `stopSession` on the SQL Server, PostgreSQL, and MySQL/MariaDB adapters, in
  `serverActivity.ts`. `EngineCapabilities.stopSession` names the ways to stop a session.
- `/api/session/activity`, `/locks`, and `/stop`.
- A **Sessions** tab, opened from the status bar.
- SQL Server connections now have the program name `based`, so that others can recognise them.

## Spec impact

- **New:** `BASED-SESSION-MONITOR`.

## Not included

- Snowflake: it has queries and warehouses, not sessions with locks.
- Charts of server load.
