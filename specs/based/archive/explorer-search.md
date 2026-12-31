# Find objects by name

**Status:** complete.

## Problem

The explorer had only a schema filter and type-ahead. In a database with thousands of objects, both are slow.

## Change

- A filter field above the object tree.
- Ctrl+P opens "Go to object", which ranks the names of all objects.
- The open action of a double-click moved to `ui/src/lib/openObject.ts`, so both use the same setting.

## Spec impact

- **New:** `BASED-EXPLORER-FILTER`, `BASED-GO-TO-OBJECT`.
- **Modified:** `BASED-UI-SHORTCUTS` (Ctrl+P).

## Not included

- Search in column names or in the text of procedures.
