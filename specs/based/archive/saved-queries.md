# Saved queries

**Status:** complete.

## Problem

A query that a person uses often had to be in a `.sql` file or in the history.

## Change

- A `saved_queries` table, `SavedQueryStore`, and `/api/saved-queries`.
- A **Saved** tab in the left rail, a save dialog, an item in the editor's menu, and completion.
- DBeaver has scripts and templates. based has one list for both: a saved query with placeholders is a template.

## Spec impact

- **New:** `BASED-SAVED-QUERIES`.

## Not included

- Folders, import, and export.
- LanceDB Cloud has no SQL editor, so its rows cannot open there.
