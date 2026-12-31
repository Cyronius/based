# One SQL dialect layer

**New:** BASED-SQL-LEX. **Modified:** BASED-BATCH-GO, BASED-RUN-SCOPE, BASED-APPROVAL-RISK,
BASED-AGENT-RUNQUERY, BASED-CHAT-SQL-RUN-GATE, BASED-ENGINE-PROFILE-WIRE, BASED-LSP-MSSQL-NATIVE,
BASED-TAB-AUTONAME-DERIVE. **Removed:** BASED-UI-READONLY-MIRROR (there is no second copy to compare).

Six places scanned SQL text on their own, and none knew the dialect. A Postgres `$$` body split into
four statements, a SQLite trigger into three, and `GO` inside a comment split a batch. New engines
would have made each of them worse.

`@based/sql` replaces them with one lexer. The rules per dialect are data, so a new engine adds a
table row. It is a lexer and not a parser, because parsers reject valid T-SQL.

Not in this change: the formatter (`feat/sql-format`) and bind parameters (`feat/query-params`).
