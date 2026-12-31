# The explorer follows changes to objects

**Status:** complete.

## Problem

A table that a query made did not show in the explorer until the next connect.

## Change

- `changesObjects` in `@based/sql` says if a text can change the object list.
- The store reads the list again after such a run, or after the end of the open transaction.
- `refreshObjects` drops its answer when the user changed the connection or database in the meantime.

## Spec impact

- **New:** `BASED-EXPLORER-REFRESH`.

## Not included

- Changes from procedures, dynamic SQL, and other programs.
