# PostgreSQL

**Status:** complete.

## Problem

based could not connect to PostgreSQL.

## Change

- A new engine `postgres`, with `pg` and `pg-cursor`.
- `core/src/db/serverSession.ts` holds what every server engine's tab session has in common: one run at
  a time, lost connections, the idle limit, and commit and rollback. An engine adds a `ServerConnection`.
- The transaction state comes from the server's ReadyForQuery message, not from the SQL text.
- Cancel uses `pg_cancel_backend` over the pool, because the protocol's cancel request is not encrypted.
- `typedIdent` quotes a name in completion only when it needs quotes. This also helps SQLite, Snowflake,
  and SQL Server.
- The grid sends a 64-bit integer as text, because a JS number changed its last digits.

## Spec impact

- **New:** `BASED-PG-ENGINE`, `BASED-PG-VALUES`, `BASED-PG-SCRIPT`.
- **Modified:** `BASED-SNOWFLAKE-DML` (the identifier guard on PostgreSQL).

## Not included

- Cloud identity sign-in (Entra, IAM), client certificates, and SSH tunnels.
- `MssqlSession` keeps its own copy of the session rules. It can move to `ServerSession` later.
