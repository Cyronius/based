# A database session and transactions for each query tab

**Status:** complete.

## Problem

Every run took any connection from a shared pool of four. A `BEGIN TRAN`, a `#temp` table, or a `SET`
option from one tab could reach another tab, the explorer, or the agent.

## Change

- `QuerySession` in `core/src/db/types.ts` is engine-neutral. `MssqlSession` holds one connection
  outside the pool, for each tab, from the tab's first run.
- The transaction state comes from the server's own begin/commit/rollback messages, not from the SQL
  text.
- Manual mode uses `SET IMPLICIT_TRANSACTIONS ON`.
- Runs with no tab stay on the pool. based rolls back what they leave open and reports an error.
- The UI has the mode switch, Commit, Roll back, the open mark, and the question before a loss.
- The shell asks before it closes a window.

## Spec impact

- **New:** `BASED-TAB-SESSION`, `BASED-TAB-TRANSACTION`, `BASED-TAB-TRANSACTION-CLOSE`.
- **Modified:** the capability list gains `transactions`.

## Not included

- Snowflake and LanceDB report `transactions: false`.
- Isolation level and savepoints have no controls. The SQL text can set both.
