# Read-only connections

**Status:** complete.

## Problem

A person who looks at a production database had no guard against a wrong `DELETE` or a grid edit.

## Change

- A `readOnly` setting on each connection, shown for engines that can write.
- `guardReads` wraps the adapter where it is built, so every caller gets the same limits.
- `findWrite` shares its scan with `isReadOnly`, and gives the word and the line. Both now also see the statement
  after Snowflake's `->>`.
- The agent's text for a read-only connection drops the tools that it does not have.

## Spec impact

- **New:** `BASED-READONLY-CONNECTION`.

## Not included

- Temporary tables, because `CREATE` and `INSERT` are refused.
- A change of the switch in other windows that are connected at that time.
