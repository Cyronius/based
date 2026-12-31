# Values for placeholders

**Status:** complete.

## Problem

SQL from an application has placeholders. A person had to replace each one by hand before a run.

## Change

- `@based/sql` finds the placeholders of a text (`paramNames`) and puts the engine's own ones in their place (`createBinder`).
- `ExecuteOptions.params` takes the values to each engine.
- A dialog asks for the values before the run and remembers them.

## Spec impact

- **New:** `BASED-QUERY-PARAMS`.

## Not included

- Values in the text of a `CREATE` statement.
- Placeholders in the agent's queries. The agent writes values into its SQL.
- Snowflake was not tested with a real account.
