# based — canonical spec

Requirement prefix: `BASED`. Home repo: `based`.
Architecture reference: [.claude/plans/feasibility-and-architecture.md](../../.claude/plans/feasibility-and-architecture.md).

Test infrastructure: `bun test` from `specs/` (`bun test` is the doctrine deviation recorded in the Phase 1 plan — app runtime is Bun). Integration tests target a real Azure SQL dev DB via AzureCliCredential and self-skip when unavailable. Category `e2e`: Playwright tests in `specs/based/tests/e2e` use the built app in a headless browser (`bun run test:e2e`).

---

## Connections & auth

### BASED-CONN-STORE: Connection metadata persistence
**Applies to:** based (core)
**Test category:** integration

Connections (name, server, initial database, auth type, options) shall persist in the local SQLite store across restarts. Secrets are never written to this store. LanceDB connections additionally persist `defaultEmbeddingProfileId` / `defaultRerankerProfileId` (BASED-LANCE-CONN-DEFAULT-PROFILES); both are optional, so configs saved before they existed load unchanged.

**Acceptance criteria:**
- Create → list returns the connection with identical fields; reopening the store still returns it
- Update changes fields in place (same id); delete removes the row
- The stored record contains no password/client-secret material
- The two search-profile ids round-trip, can be cleared back to `null`, and read as absent on a config saved without them

### BASED-SECRET-STORE: Secrets in the OS keychain
**Applies to:** based (core)
**Test category:** integration

SQL-login passwords and service-principal client secrets shall be stored in the OS credential
store — Windows Credential Manager / macOS Keychain / Linux Secret Service, via the same `@napi-rs/keyring` API — keyed
by connection id, retrievable by the core process, and deleted when the connection is deleted.

Secrets shall be stored as UTF-8 **bytes**, not as a keyring "password". The 2560-byte blob cap and the UTF-16 halving below are **Credential Manager limits, not Keychain limits** — but the byte encoding and the over-cap guard apply on every platform, both so a secret saved on one OS is sized the same on the other and because Windows is where the guard bites: Credential Manager caps a credential blob at 2560 bytes, and the password API encodes to UTF-16 first, halving the usable room to ~1280 characters — below a 2048-bit PKCS#8 PEM (1704 characters), which made key-pair auth impossible to save. A secret exceeding the cap shall be refused with a message naming the limit, not with the driver's own error. Blobs written by the earlier password path (Windows-only history — no macOS build ever shipped it) shall still read back, and shall be upgraded in place on their next write; nothing is rewritten in bulk.

**Acceptance criteria:**
- `setSecret(id, s)` → `getSecret(id)` returns `s`
- `deleteSecret(id)` → `getSecret(id)` returns null
- Deleting a connection through the connections API removes its secret
- A 1704-character (2048-bit PEM sized) secret round-trips; multi-byte characters survive and are charged by byte
- A secret over the cap throws a message naming the limit, and stores nothing
- A credential written by the legacy password path still reads back, and reads back correctly after being rewritten

**Implementation note (packaging, no spec impact):** `@napi-rs/keyring`'s loader reassigns `require = createRequire(__filename)` so it resolves its native `.node` binding relative to its own package when run unbundled (validated directly under Bun). Bun's bundler inlines `__filename` as the store path and lets that reassignment clobber the bundle-global `require` (`import.meta.require`), so the platform binary — which the bundler copies next to the output `index.js` — is resolved against the wrong directory and fails to load as a misleading "Cannot find native binding". Fixed in [shell-tauri/bundle-core.ts](../../shell-tauri/bundle-core.ts) with a `Bun.build` `onLoad` plugin that strips the reassignment for the packaged core bundle only (core's direct-Bun path and these tests are unaffected). Upstream this is a Bun bundler bug with napi-rs loaders that reassign `require`; the plugin is a rebuild-surviving workaround. If keyring loading breaks again after a Bun upgrade, re-check that plugin.

### BASED-CONN-TEST: Test connection
**Applies to:** based (core)
**Test category:** integration

The connect-test operation shall attempt a real connection + `SELECT 1` with the supplied config and return success, or failure with the underlying error text.

**Acceptance criteria:**
- Valid config (dev DB, azure-cli auth) → `{ ok: true }` with server version populated
- Unreachable server → `{ ok: false }` with a non-empty error message

### BASED-AUTH-AZCLI: Azure CLI credential auth
**Applies to:** based (core)
**Test category:** integration

Auth type `azure-cli` shall acquire an Entra token via AzureCliCredential and connect with `azure-active-directory-access-token`.

**Acceptance criteria:**
- With an active `az login`, connecting to the dev DB succeeds and `SELECT SUSER_SNAME()` returns the signed-in identity

### BASED-AUTH-INTERACTIVE: Entra ID interactive browser auth
**Applies to:** based (core)
**Test category:** manual

Auth type `entra-interactive` shall launch the system browser, capture the redirect on a local loopback listener (`InteractiveBrowserCredential`), and connect with the resulting token.

**Verification procedure:** create a connection with auth type "Entra ID (interactive)", Test Connection → browser opens → sign in → dialog reports success. **Result: PASS** (verified 2026-07-22 against the dev DB; the only issue hit was the target DB being restricted to SQL auth, a database-config constraint, not a code defect).

### BASED-AUTH-SQLLOGIN: SQL login auth
**Applies to:** based (core)
**Test category:** manual

Auth type `sql-login` shall connect with username + password (password from Credential Manager).

**Verification procedure:** create a connection with a SQL auth login on any reachable SQL Server, Test Connection → success; wrong password → readable failure.

### BASED-AUTH-SP: Service principal auth
**Applies to:** based (core)
**Test category:** manual

Auth type `service-principal` shall acquire a token via ClientSecretCredential (tenant id + client id + secret from Credential Manager) and connect.

**Verification procedure:** create a connection with a service principal that has DB access, Test Connection → success.

---

## Engine / adapter

### BASED-ENGINE-REGISTRY: One descriptor per engine; no call site branches on engine identity
**Applies to:** based (core)
**Test category:** unit

Every engine-varying behaviour shall resolve through a registry of engine descriptors (`core/src/engines/`), keyed by `DbEngine` and typed `Record<DbEngine, EngineDescriptor>` so that registering a new engine id without a descriptor is a compile error. A descriptor supplies: the wire-serialisable `profile` (BASED-ENGINE-PROFILE-WIRE), a `SqlDialect`, a lazy `loadAdapter` (BASED-LAZY-ENGINES), an optional lazy `loadLsp`, a `persona`, a `briefing(caps)`, an `agentProse` bundle, optional engine-only `tools`, optional `skillTags`, and optional `lspKeywords`.

No consumer shall select behaviour by comparing an engine id. In particular the agent surface, the LSP backend, the adapter factory, the persona resolver, and the generated tool prose all read the descriptor. The prohibited shape is a two-armed conditional whose `else` names a specific engine (`engine === "mssql" ? … : <LanceDB>`), because it is not a compile error for a third engine and silently mis-routes it.

**Acceptance criteria:**
- Every id in `ENGINE_IDS` has a descriptor whose `profile.id` and `defaultCapabilities.engine` equal that id
- Every descriptor supplies a non-empty persona, briefing, and dialect name, and `agentProse.namespaceDefault === profile.namespace.default`
- Every `FieldSpec.visibleWhen` targets a field the engine declares (or `authType`), and every auth value it gates on exists in `profile.authModes`
- An engine whose `defaultCapabilities.indexIntrospect` is true also supplies `agentProse.indexes`
- For every engine, the assembled surface omits exactly the tools whose capability is absent (`run_query`↔`sql`, `count_rows`↔`countRows`, `take_rows`↔`takeByKey`, `get_indexes`↔`indexIntrospect`, `vector_search`↔`search`)
- A stored instruction set with no persona for an engine resolves to that engine's own built-in persona, never another engine's

### BASED-ENGINE-PROFILE-WIRE: The UI renders engines from served profiles, not a mirrored list
**Applies to:** based (core, ui)
**Test category:** integration

`GET /api/engines` shall return each engine's `EngineProfile`: id, label, `fields` (a `FieldSpec[]` describing the connection form), `authModes`, `namespace` (key, default, object nouns, tree grouping), `subtitleField`, identifier `quote` characters, the lexing `dialect` (BASED-SQL-LEX), and `defaultCapabilities`. The webview shall enumerate no engines of its own: the connection dialog renders from `fields` by `kind` alone, and `DbEngine`/`AuthType`/`ConnectionVariant` are opaque strings in `ui/src/api/types.ts`.

Field kinds are a closed set: `text`, `password`, `select`, `checkbox`, `directory`, `file`, `embedding-profile`, `reranker-profile`. Required-field validation, conditional visibility (`visibleWhen`), defaults, help text and per-auth-mode notes all come from the profile.

**Acceptance criteria:**
- `engineProfiles()` round-trips through `JSON.stringify`/`parse` unchanged (no functions or class instances leak into the wire half)
- Every profile's `subtitleField` names a field the engine declares
- Every profile's `quote.open`/`close`/`escape` are non-empty, and `dialect.escapeIdent("x")` equals `open + "x" + close`
- Adding an engine requires no change under `ui/src`

### BASED-CONN-SETTINGS-BAG: Engine-specific connection fields live in one bag, migrated lazily
**Applies to:** based (core)
**Test category:** unit

`ConnectionConfig` shall keep only cross-engine fields at the top level (`id`, `name`, `database`, `authType`, `engine`, `defaultEmbeddingProfileId`, `defaultRerankerProfileId`, `createdAt`, `updatedAt`) and carry every engine-specific field in `settings: Record<string, unknown>`, addressed by the key its `FieldSpec` declares.

Migration shall be lazy: `ConnectionStore.list()`/`get()` lift a legacy row's top-level fields into `settings` on read, and `save()` writes the new shape. No bulk rewrite is performed. `settingStr`/`settingBool` shall additionally fall back to a legacy top-level field of the same name, so a config that never passed through the store still resolves.

**Acceptance criteria:**
- A row written in the legacy flat shape reads back with `server`/`encrypt`/… under `settings` and absent from the top level, and with `database`/`authType`/`engine` unchanged
- `migrateConnection` is idempotent, and an explicit `settings` value wins over a stale top-level sibling
- A row with no engine-specific fields migrates to `settings: {}`, never `undefined`
- `settingStr` returns `undefined` for a blank string and for a non-string value; `settingBool` returns the caller's declared default when the key is absent

### BASED-MSSQL-OBJECTS: Schema object enumeration
**Applies to:** based (core)
**Test category:** integration

The adapter shall list databases on the server, schemas in the current database, and user objects (tables, views, stored procedures, functions) with their schema names, excluding ms-shipped objects.

**Acceptance criteria:**
- Dev DB: databases list contains the current database; schemas list contains `dbo`
- Objects list is non-empty, every entry has `schema`, `name`, and `type` ∈ {table, view, procedure, function}, and contains at least one known table

### BASED-MSSQL-COLUMNS: Table column introspection
**Applies to:** based (core)
**Test category:** integration

For a given table/view the adapter shall return columns with name, type name, max length / precision / scale, nullability, and PK/FK membership.

**Acceptance criteria:**
- A known dev-DB table returns ≥1 column; its PK column reports `isPrimaryKey: true`
- A varchar column reports its length; a nullable column reports `nullable: true`

### BASED-SQL-LEX: One dialect-aware lexer for all SQL text
**Applies to:** based (sql, core, ui)
**Test category:** unit

`@based/sql` (`sql/src`) is a pure TypeScript package that core and the webview both import. It holds
one lexer and its rules as data (`LEX_RULES`) for T-SQL, Postgres, SQLite, MySQL, Snowflake, and
DuckDB: quoted names, line and nested block comments, backslash escapes, `E'…'` strings, dollar
quotes, `GO` lines, MySQL's `DELIMITER`, and `BEGIN … END` bodies. It is not a parser, so SQL that a
grammar would reject still gives tokens. Statement splitting, the statement at the cursor, the
read-only check, statement risk, tab titles, and completion context all read these tokens. No other
code scans SQL text by hand. An engine picks its rules through `dialect` in its `EngineProfile`.

**Acceptance criteria (`unit.sqlLex.test.ts`):**
- The tokens of any text join back to exactly that text; the lexer never throws
- `;` inside a string, quoted name, comment, or parentheses does not split a statement, in any dialect
- Postgres `$tag$` and `BEGIN ATOMIC` bodies, SQLite trigger bodies, MySQL and Snowflake procedure bodies → one statement
- `BEGIN;` and `END;` as SQLite transaction commands → separate statements
- MySQL `DELIMITER $$` changes the terminator, and neither the command nor the delimiter is part of a statement

### BASED-BATCH-GO: Client-side GO batch splitting
**Applies to:** based (core)
**Test category:** unit

SQL text shall split into batches on lines containing only `GO` (case-insensitive, surrounding whitespace and trailing line comment allowed), like SSMS. Empty batches are dropped.

**Acceptance criteria:**
- `"SELECT 1\nGO\nSELECT 2"` → 2 batches
- `"SELECT 1\ngo  -- comment\nSELECT 2"` → 2 batches
- `"SELECT 'GO'"` and `"SELECT 1 GO"` → 1 batch (GO not alone on a line)
- `"SELECT 1\nGO\n\nGO"` → 1 batch
- A `GO` line inside a string or a block comment → not a separator

### BASED-MULTI-RESULTSET: Multiple result sets per execution
**Applies to:** based (core)
**Test category:** integration

Executing text containing multiple SELECTs (within one batch or across GO batches) shall produce one result set per SELECT, each with its own columns, rows, and row count, in order.

**Acceptance criteria:**
- `"SELECT 1 AS a; SELECT 2 AS b, 3 AS c\nGO\nSELECT 4 AS d"` → 3 result sets with column names `[a]`, `[b,c]`, `[d]` and 1 row each

### BASED-CANCEL: Cancel in-flight query
**Applies to:** based (core)
**Test category:** integration

A running execution shall be cancellable; cancellation ends the stream promptly with a cancelled status, not an unhandled error, and the connection remains usable.

**Acceptance criteria:**
- Cancel during `WAITFOR DELAY '00:00:30'` completes the execution as cancelled in < 5 s
- A subsequent `SELECT 1` on the same adapter succeeds

### BASED-TAB-SESSION: One database session per query tab
**Applies to:** based (core, ui)
**Test category:** unit + integration + e2e (`transactions.e2e.ts`)

On an engine with `capabilities.transactions`, each query tab shall have its own database
connection. It opens on the tab's first run and serves every later run, so temporary tables, `SET`
options, and transactions carry over to the next run and stay out of other tabs. The exception is
`SET STATISTICS`, which based sets for each batch (BASED-EXEC-PLAN, BASED-CLIENT-STATS).

- A tab runs one text at a time; a second run is refused.
- An idle session with no open transaction closes after 30 minutes. An idle connection keeps an
  Azure SQL serverless database awake, which costs money.
- A session whose connection was lost opens a new one on the next run and says that temporary tables
  and `SET` options are gone. If a transaction was open, BASED-TAB-TRANSACTION applies instead.
- Closing the tab, switching the connection or database, and closing the window close the session.
- A run with no tab (the agent, an export) uses the shared pool. If it leaves a transaction open,
  based rolls it back and reports an error, because the next caller gets the same connection.

**Acceptance criteria (unit — `unit.mssqlSession.test.ts`):**
- Two runs in one tab → one connection
- Connection lost, no open transaction → the next run succeeds on a new connection, with a notice
- A second run, Commit, or Rollback during a run → refused
- Close → the connection closes and the session opens no other

**Acceptance criteria (integration — `integration.mssql.test.ts`, live server):**
- `#t` made in tab A → the next run in A reads it, and tab B gets an error
- `BEGIN TRAN; SELECT 1` with no tab → error, and the next pooled run sees `@@TRANCOUNT` 0

### BASED-TAB-TRANSACTION: Auto-commit, manual commit, Commit, and Roll back
**Applies to:** based (core, ui)
**Test category:** unit + integration + manual + e2e (`transactions.e2e.ts`)

Auto-commit is the default. In manual mode the first statement opens a transaction, and only Commit
or Roll back ends it. The mode belongs to the tab and is not saved. The tab reports the state that the
server gives, so a `BEGIN TRAN` typed in the editor shows as open too.

- While a transaction is open, the tab strip marks the tab, the toolbar shows "Transaction open",
  and the mode cannot change.
- Commit and Roll back end every nesting level.
- **A lost connection never retries work from an open transaction.** The next run or Commit fails,
  says that the server rolled the transaction back, and sends nothing. This also applies when core
  restarted: the run request carries the state that the tab shows, and core answers
  `409 transaction-lost`.
- When an error ends the transaction (a deadlock, `XACT_ABORT`), the run says so.

**Acceptance criteria:**
- `BEGIN TRAN` → `{ mode: "auto", open: true }`; Roll back → open `false`, and the change is gone
- Manual mode → the server gets `SET IMPLICIT_TRANSACTIONS ON` before the first statement
- Mode change with an open transaction → refused
- Connection lost with an open transaction → the next run is an error and opens no connection; Commit
  is an error; the run after that succeeds
- API: `POST /api/session/tab-transaction` `{ tabId, action }` returns the new state

### BASED-TAB-TRANSACTION-CLOSE: Ask before an open transaction is lost
**Applies to:** based (core, ui, shell-tauri)
**Test category:** unit + integration + manual + e2e (`transactions.e2e.ts`)

Before an action ends the session of a tab with an open transaction, based shall ask. The actions are:
close tabs, switch connection, switch database, delete the active connection, and close the window.
The question has no setting, because the loss cannot be undone. In the app, the answers are Cancel,
Roll back, and Commit; the action continues only after a successful Commit. A manual-mode run in
progress counts as open. For a window, the shell asks core for the count
(`GET /api/session/open-transactions`) and shows a native dialog with "Close and roll back" and
Cancel. No answer from core within 1 second closes the window.

**Acceptance criteria (unit — `unit.tabTransactions.test.ts`):**
- Only query tabs with an open transaction, or a manual run in progress, are held
- Closing a subset looks only at that subset

**Verification procedure (manual):**
1. SQL Server tab → click Auto-commit → run an `UPDATE` → the tab shows the mark and "Transaction open"
2. Close the tab → Cancel keeps it → close again → "Commit and close tab" → another tab reads the change
3. Open a transaction → switch database → the same question appears
4. Open a transaction → close the window → the native dialog appears → Cancel keeps the window
   → "Close and roll back" closes it, and the change is gone

**Known limit:** Quit from the macOS menu does not ask.

### BASED-ERROR-TEXT: Real SQL error text
**Applies to:** based (core)
**Test category:** integration

SQL errors (syntax, permissions, timeout, runtime) shall surface as error chunks carrying the server's message text — never a silent failure or process crash.

**Acceptance criteria:**
- `"SELECT FROM"` → error chunk whose message mentions the syntax problem (`Incorrect syntax near ...`)
- `"SELECT 1/0"` → error chunk containing "Divide by zero"
- Execution after an error batch continues with remaining GO batches reported (SSMS behavior: batch-scoped failure)

### BASED-EXEC-PLAN: Actual execution plan capture
**Applies to:** based (core)
**Test category:** integration

`execute()` shall accept a `capturePlan` option that wraps each GO-batch with `SET STATISTICS XML ON`/`OFF` and emits the resulting plan XML (one document per statement) as a `{type:"plan"}` chunk, never as a spurious grid resultset. SQL Server's showplan resultset is recognized by its stable, version-independent single-column name (`Microsoft SQL Server 2005 XML Showplan`) and diverted before it reaches the normal row-collection path. A batch whose first statement is `CREATE PROCEDURE/VIEW/FUNCTION/TRIGGER` is returned completely unwrapped (capture skipped, with a notice message) since `CREATE` must be the first statement in its batch and even the defensive OFF prefix would violate that. Note: a trivial constant query (e.g. `SELECT 1`) does not reach SQL Server's normal plan-generation path and never emits a plan — the underlying table access must be real.

**Acceptance criteria:**
- `capturePlan: true` against a real table-touching SELECT → exactly one `{type:"plan"}` chunk containing well-formed `<ShowPlanXML` text, and the normal resultset is unaffected (no extra "Results N" tab)
- A multi-statement batch with `capturePlan: true` → one plan chunk per statement
- Cancelling a capture-enabled run does not leak `SET STATISTICS XML/IO/TIME ON` onto the pooled connection: a second query run afterward is completely clean (no plan chunks, no stray stats messages) — the very next query may carry one harmless echoed stats message (inherent SQL Server behavior: a statement executed while STATISTICS TIME is still on prints its own stats, even the OFF statement that turns it off)
- A batch starting with `CREATE PROCEDURE` with `capturePlan`/`captureStats` requested still runs successfully and emits a "capture skipped" message rather than erroring

### BASED-ESTIMATED-PLAN: Plan without a run
**Applies to:** based (core, ui)
**Test category:** unit + integration + e2e (`queryTools.e2e.ts`, `servers.e2e.ts`)

**Show estimated plan** (Ctrl+L, and a button in the tab strip beside the actual-plan toggle) asks the engine for
the plan of the selection, or of the whole tab, and runs nothing. It uses the tab's own session, so its temporary tables and
open transaction count.

| Engine | Source |
|---|---|
| SQL Server | `SET SHOWPLAN_XML ON`, one document for each batch. It is turned off after the run; a connection that keeps it is closed. |
| PostgreSQL | `EXPLAIN (COSTS, FORMAT JSON)` in a read-only transaction, or in a savepoint of the open one |
| MySQL, MariaDB | `EXPLAIN FORMAT=TREE`, or `FORMAT=JSON` where the server has no tree |
| SQLite | `EXPLAIN QUERY PLAN` |
| Snowflake | `EXPLAIN USING JSON` |
| LanceDB, FAISS | DuckDB `EXPLAIN (FORMAT JSON)` |

- The plan opens in the Plan view, with one tab for each statement and a line that says it is an estimate. The
  same line shows when a measured plan was not possible (BASED-PG-ENGINE, BASED-MYSQL-ENGINE).
- A statement without a plan, such as `CREATE TABLE`, gives a message and does not run. A later statement that
  needs it then fails.
- An estimate does not go into the history and does not name the tab.

**Acceptance criteria** (SQLite, SQL Server, PostgreSQL, MySQL, MariaDB):
- `SELECT …; DELETE …` → two plans, no rows, and the table still has all its rows
- The next normal run in the tab returns rows
- An unknown column in the second statement → an error on its line
- In manual mode, an estimate that fails leaves the open transaction as it was
- SQL Server: `IF … SELECT … ELSE DELETE …` → a plan for both sides; `CREATE PROCEDURE` creates nothing

### BASED-SQL-FORMAT: Format SQL
**Applies to:** based (sql, ui)
**Test category:** unit + manual + e2e (`queryTools.e2e.ts`)

**Format** in the query toolbar, Shift+Alt+F, and **Format SQL** in the editor's menu lay out the SQL of the tab. With
a selection, only the queries that it touches change. The dialect is that of the connection.

- Only the space between tokens can change (BASED-SQL-LEX). based takes the line breaks from `sql-formatter` and writes
  the original tokens back, so keywords keep their case, and text in strings and comments stays as it is.
- Only queries change: `SELECT`, `INSERT`, `UPDATE`, `DELETE`, `MERGE`, and `CREATE TABLE`, also inside a procedure, a
  trigger, or a view. Everything between them stays, with its indentation: `DECLARE`, `IF`, `BEGIN`, `EXEC`, `GO`.
- On SQL Server a query also ends where a new statement starts on the next line, because `;` is optional.
- A space can decide the meaning, so it stays where the user had it: MySQL's `count (*)`, a PostgreSQL operator such as
  `+++`, and `- -1`.
- A query that the library cannot read stays as written, and so does text past 500,000 characters. The Output panel names the lines.
- One undo step takes the change back, and the cursor stays at the same token.

**Acceptance criteria:**
- For each dialect, the tokens before and after are equal, and a second run changes nothing
- T-SQL: a procedure keeps `IF`, `BEGIN`, and `END`, and its queries are laid out at their own indentation
- A line break inside a string does not change
- A selection in the second query leaves the first one as it is
- Text that is not valid SQL stays, and its line is in `skipped`

**Verification procedure:**
1. Type two queries and press Shift+Alt+F → both are laid out; Ctrl+Z takes it back in one step
2. Put the cursor in a word and format → the cursor is still in that word
3. Type `select from from where` and a valid query, then format → the Output panel names the first line

### BASED-QUERY-PARAMS: Values for placeholders
**Applies to:** based (sql, core, ui)
**Test category:** unit + integration + manual + e2e (`queryTools.e2e.ts`)

A run whose text has placeholders first asks for their values. One name is asked once, also when it occurs in
several statements, and names do not depend on case.

| Dialect | Placeholders |
|---|---|
| All | `:name` |
| SQL Server | `@name`, when the batch does not declare it |
| PostgreSQL | `$1` |
| SQLite | `?`, `?1`, `@name`, `$name` |
| MySQL, MariaDB, Snowflake | `?` |
| DuckDB (LanceDB, FAISS) | `?`, `$1`, `$name` |

- These are not placeholders: text in strings, comments, and quoted names; `a::int`, `a[1:n]`, and Snowflake's `col:path`;
  the argument name in `EXEC p @a = 1`; and everything in `CREATE`, `ALTER`, `PREPARE`, or a Snowflake block.
- The dialog has a type for each value. **Auto** sends a plain number as a number and everything else as text, so `007`
  stays text. **Run as written** sends the text without values. Enter runs, Esc stops.
- The last values stay on this computer for each connection and name, until the connection is deleted.
- Values never become SQL code. PostgreSQL, SQLite, DuckDB, and Snowflake bind them. SQL Server gets `sp_executesql` for
  a batch that only reads, and `DECLARE` for any other, so that a `#temp` table or a transaction stays. MySQL gets text as a hex literal.
- The history keeps the text without the values.

**Acceptance criteria** (SQLite, SQL Server, PostgreSQL, MySQL, MariaDB; DuckDB for the first two):
- A value with `'`, `\`, `; DROP TABLE`, and an emoji is stored and found again as the same text
- Two statements that share a name both run; `?` marks count through the whole run
- NULL, a negative decimal, a date, and text for a number column work
- An error in the second statement is on its line, and plan capture gives a plan
- SQL Server: `SELECT @a AS a INTO #t` → the next run in the tab reads `#t`

**Verification procedure:**
1. Run `select * from t where id = :id` → the dialog asks for `id`; type 1 and press Enter → the row shows
2. Run it again → the value is there and selected
3. Choose Number and type `x` → a message shows, and the run does not start

### BASED-CLIENT-STATS: Client statistics capture
**Applies to:** based (core)
**Test category:** integration

`execute()` shall accept a `captureStats` option that wraps each GO-batch with `SET STATISTICS IO, TIME ON`/`OFF`. This output arrives over the same TDS INFO-token channel as `PRINT`, so it needs no new chunk type — it surfaces as ordinary `{type:"message"}` chunks through the existing Output pane.

**Acceptance criteria:**
- `captureStats: true` against a real table-touching SELECT → message chunks contain recognizable IO/TIME text (`logical reads`, `CPU time`)

### BASED-RECONNECT-RETRY: Token-expiry / dropped-connection retry
**Applies to:** based (core)
**Test category:** unit

When connect/execute fails with a retryable condition (expired Entra token, closed/reset socket), the adapter shall re-mint the token, rebuild the pool, emit a "reconnecting" status, and retry with bounded exponential backoff (up to `MAX_RECONNECT_ATTEMPTS` total tries) so a blip that outlasts one retry — a brief failover, a longer network hiccup — still self-heals without the user re-running anything; exhausting the cap propagates the error rather than retrying forever. A pool-level socket error while idle (no operation in flight) proactively rebuilds in the background on the same backoff, instead of only reacting to the next user-initiated operation.

**Acceptance criteria:**
- Fake pool that fails once with token-expiry then succeeds → operation succeeds, status callback saw `reconnecting`, token minted twice
- Fake pool that always fails → error propagates after exactly `MAX_RECONNECT_ATTEMPTS` attempts, with backoff (`delay`) invoked between each
- Non-retryable error (syntax) → no retry, 1 attempt
- Fake pool that fails `MAX_RECONNECT_ATTEMPTS - 1` times then succeeds → operation succeeds without exhausting the cap

### BASED-VALUE-SAFETY: Safe cell serialization
**Applies to:** based (core)
**Test category:** unit

Cell values shall serialize to a JSON-safe wire form that distinguishes SQL NULL, renders binary/varbinary/geography/geometry as a tagged summary (not raw bytes), and formats temporal values as SQL-style strings.

**Acceptance criteria:**
- SQL NULL → wire `null`; string `"null"` stays a string
- `Buffer` → `{ $: "bin", len, preview }` with hex preview capped
- `Date` → `"YYYY-MM-DD HH:mm:ss.mmm"`; strings/numbers/booleans pass through

### BASED-ROWCAP: Display row cap
**Applies to:** based (core)
**Test category:** unit

Each result set shall cap the rows forwarded to the client at a configured maximum (default 50,000), continue counting the true total where cheap, and mark the result set truncated.

**Acceptance criteria:**
- Cap 10, 25 input rows → 10 rows forwarded, `truncated: true`, `rowCount` 25
- Cap 10, 10 input rows → 10 rows, `truncated: false`

---

## Server

### BASED-API-AUTH: Per-launch API token
**Applies to:** based (core)
**Test category:** integration

Every `/api/*` request shall require the per-launch bearer token (SSE may pass it as a query parameter); requests without it get 401 and no work is performed.

**Acceptance criteria:**
- `GET /api/connections` without token → 401; with token → 200
- SSE `/api/events` without token → 401

### BASED-HISTORY: Query history
**Applies to:** based (core)
**Test category:** integration

Every user-initiated execution shall append a history row (connection, database, SQL text, started-at, duration, status ok/error/cancelled, error text if any) to the local store, retrievable most-recent-first.

**Acceptance criteria:**
- After an execution completes, history returns it with status `ok` and duration ≥ 0
- A failed execution records status `error` with the message
- A LanceDB connection has no database name; its runs are still recorded, with an empty database (`integration.server.test.ts`)
- Each row also records `statementCount` (statements or GO batches, when the engine split the text; from the `done` chunk) and `failedStatement` (the first error's `statement` or `batch`); on LanceDB, `select 1;` / `select bogus from plain;` / `select 3;` → error, 3, 2, and a one-statement run → ok, 1, null

### BASED-TABSTORE: Tab persistence
**Applies to:** based (core)
**Test category:** integration

Tabs of every kind — query (content, optional file path), table/view (schema, table, object type, current sub-view), routine (schema, name, routine type), diagram (schema scope), and docs (no metadata) — shall persist automatically, scoped by connection id and kind-specific metadata, so a restart restores each connection's full tab set. Persistence is a per-connection **replace**: saving a connection's tabs mirrors the currently-open set, pruning any previously-persisted tab (of any kind) that is no longer open, so restore never accumulates tabs beyond what was open at exit. The store treats `kind` and `meta` as opaque pass-through values; only the UI interprets them.

**Acceptance criteria:**
- Upsert one tab of each kind (query, table, routine, diagram, docs) for a connection, each with its kind-specific `meta` → list for that connection returns all five in order with `kind` and `meta` intact after store reopen
- Delete removes a tab; tabs are scoped per connection id
- `replaceForConnection(connId, subset)` prunes persisted tabs absent from `subset` (of any kind) and keeps those present, in order; an empty array clears the connection; other connections are untouched; result survives store reopen

### BASED-WINDOW-RESTORE: Per-window session restore
**Applies to:** based (core, ui, shell)
**Test category:** manual + e2e (`connections.e2e.ts`)

On launch, the app shall reopen one native window per window that was still open when it last exited (cleanly or via kill), each reconnecting to its last connection and restoring its active tab and schema filter. A window that was closed cleanly before the app exited shall not be reopened. Each window's state (connection id, active tab id, schema filter) is keyed by the same per-window session id (`sid`) the backend already uses to give each window an independent DB session — the shell reuses a window's prior `sid` across restarts instead of minting a fresh one, so window state and DB session share one durable key.

**Acceptance criteria (`WindowStateStore`, integration-tested):**
- Save connection/active-tab/schema-filter/capi-thread (BASED-CHAT-HISTORY-PICKER) for a sid → get returns it; `list()` returns all rows; survives store reopen
- Deleting a sid's row removes it from `list()`; deleting a connection cascades to remove every window_state row referencing it

**Manual verification (multi-window relaunch):**
1. Open 2 windows (Ctrl+N), connect each to a different connection, open a few tabs in each
2. Quit the app (test both a clean quit and killing the process) and relaunch → both windows reopen with their respective connection, tabs, active tab, and schema filter intact
3. Close one window cleanly, quit, relaunch → only the still-open window comes back

### BASED-CONN-SWITCH-CACHE: Instant in-session connection switching
**Applies to:** based (ui)
**Test category:** manual

Within one window's session, switching to a connection already visited restores its tabs, active tab, and schema filter instantly from an in-memory cache — without a server refetch and without discarding unsaved edits in the connection being left.

**Manual verification:**
1. In one window, open mixed query/table/routine tabs on connection A, switch to connection B, switch back to A → all tabs and the active tab are exactly as left
2. Type in a query tab and switch connections within 700ms → the edit is not lost (flushed before the switch, not discarded)

---

## Settings / Appearance

### BASED-SETTINGS: App settings persistence
**Applies to:** based (core)
**Test category:** integration

App-wide user preferences (the active theme id; `fontScale`, the app-wide text-size multiplier, see BASED-UI-FONT-ZOOM; and `rowPageSize` — the Table Data view's rows-per-page *and* the query toolbar's ad-hoc fetch-size cap, see BASED-UI-EXEC-PLAN) shall persist server-side in a single-row `app_settings` table so they survive restart. `GET /api/settings` returns the stored settings merged over defaults (`theme: "ledger"`, `rowPageSize: 500` out of the box); `POST /api/settings` accepts a partial patch, merges it over the current value, persists it, and returns the full settings.

**Acceptance criteria:**
- Fresh store → `GET /api/settings` returns `{ theme: "ledger", rowPageSize: 500 }`
- `POST { theme: "chillwave" }` → returns `{ theme: "chillwave", rowPageSize: 500 }`; a subsequent `GET` (after store reopen) still returns `chillwave`
- `POST { rowPageSize: 1000 }` → returns `rowPageSize: 1000` with `theme` unchanged; persists across store reopen
- A partial patch merges over existing settings rather than replacing the row
- Fresh store → `confirmCloseUnsaved: false` (BASED-TAB-CLOSE-CONFIRM is opt-in); `POST { confirmCloseUnsaved: true }` round-trips

### BASED-THEME-CONTRAST: Secondary text is readable in every theme
**Applies to:** based (ui)
**Test category:** unit + e2e (`workspace.e2e.ts`)

In every theme in `ui/src/theme.ts`, the `muted` and `faint` text tokens reach a WCAG contrast
ratio of at least 4.5:1 against `bg0`, `bg1`, and `bg2` (the surfaces they are drawn on). Text on
`bg3` uses `muted` or stronger (the result-set row counts in the results toolbar included). The
`@theme` fallbacks in `index.css` match the Ledger tokens.

**Acceptance criteria (`unit.themeContrast.test.ts`):** for each theme, `contrast(faint, bgN)` and
`contrast(muted, bgN)` ≥ 4.5 for N = 0, 1, 2 (relative-luminance math in the test).


### BASED-FOCUS-VISIBLE: Keyboard focus is visible in every theme
**Applies to:** based (ui)
**Test category:** unit + manual

Every focusable control shows a 2px ring in the theme's accent color on `:focus-visible` (one base
rule in `index.css`; `IconButton` carries it too). Text fields get a 1px inset ring. Monaco and
the data grid canvas draw their own focus and are excluded. In every theme the accent reaches WCAG
non-text contrast (3:1) against `bg0`, `bg1`, and `bg2`; a theme that misses gets its accent
nudged, not the rule.

**Acceptance criteria (`unit.themeContrast.test.ts`):** for each theme, `contrast(accent, bgN)` ≥ 3
for N = 0, 1, 2.

**Verification procedure (manual):** on a dark theme and on a light theme, Tab through the query
toolbar, the results toolbar, and the explorer → every stop shows the ring; clicking a button with
the mouse shows no ring.

### BASED-UI-A11Y-KEYBOARD: Keyboard and screen-reader basics
**Applies to:** based (ui)
**Test category:** manual

- The explorer is a tree (`BASED-UI-EXPLORER`), the tab strip a tablist (`BASED-UI-TABS`), and the
  connection selector a listbox (arrows move, Enter connects, Esc closes and returns focus).
- Every view switch inside a pane (results Grid/Text/Plan, plan statements, Objects/History,
  Queries/Agent history, Details/Data/SQL/Embeddings, Settings sections) uses the shared `Tabs`
  component: a `tablist` with one tab stop, ←/→/Home/End move and select, and one look (an underline
  in the accent color when selected). Document tabs and the bottom panel strip keep their top-bar
  look.
- Toolbar menus (Export, More file actions) are `role="menu"`: the first item takes focus, ↑/↓ move,
  Esc closes and returns focus to the button.
- Every modal uses the shared `Dialog`: `role="dialog"`, `aria-modal`, labelled by its title, focus
  trapped inside, first field focused, Esc closes, focus returns to the opener. A dialog that
  holds input (connection, import, new table) does not close on a backdrop click.
- Hover-revealed controls (tab ✕, edit connection, + New table) also appear on keyboard focus.
- Icon-only controls carry `title` and `aria-label` (Capi collapse, Send, plan/stats toggles).
  New chat has its own icon, not ✎.
- Live regions: the settled Capi answer (not each token), run status in the status bar, banners
  (`role="alert"`), and a new approval card.
- Monaco takes focus only when a user action asks for it (tab click, Ctrl+T, open file, Insert,
  chat Open) — never on connect, restore, or an agent-opened tab. Help lists Ctrl+M (⌃⇧M on macOS),
  which makes Tab leave the editor.

**Verification procedure:** with only the keyboard: Tab to the connection selector → Enter → arrows
→ Enter connects, and focus is not in the editor; Tab into the explorer → open a table with Enter;
Tab to the tab strip → arrows switch tabs, Delete closes one; open Settings → Tab cycles inside it,
Esc closes and focus returns to the gear. With a screen reader (Narrator/VoiceOver): a Capi answer is
read once when it settles; an approval card is announced.

### BASED-THEME: Theme switching
**Applies to:** based (ui)
**Test category:** manual

The UI shall offer a theme picker (LeftRail header) listing all themes grouped dark/light. Selecting a theme applies it immediately by writing CSS custom properties onto `<html>` — retinting the Tailwind-driven chrome, the Monaco editor (`based` theme rebuilt from the live variables), and both Glide result grids — and persists the choice via `POST /api/settings`. On launch the theme is painted from a localStorage hint before React mounts (no flash), then reconciled to the server value. Themes carry their own display/body/mono fonts (full swap); only the active theme's fonts download (BASED-THEME-FONT-LOAD).

**Acceptance criteria:**
- Picking a light theme (e.g. Cozy Reading Room) recolors the rails, editor, grids, and native controls with no reload; the wordmark/body/editor fonts change to that theme's fonts
- The choice survives an app restart (loaded from `/api/settings`)
- Result grid header/cells, NULL cells, and the editable grid's dirty/new row tints all match the active palette
- Switching to a theme whose mono font this window has never rendered (so the webfont downloads only on the swap) leaves the editor caret exactly at the end of typed text, not a fraction of a character to its left — see BASED-EDITOR-CARET-METRICS

### BASED-THEME-FONT-LOAD: Only the active theme's fonts download
**Applies to:** based (ui)
**Test category:** unit (`unit.themeFonts.test.ts`)

`index.html` loads only the default theme's families (Fraunces, IBM Plex Sans, IBM Plex Mono). `applyTheme` adds one stylesheet link (`#theme-fonts`) built by `themeFontUrl(theme)` for the active theme's other families, and replaces it on a theme switch.

**Acceptance criteria:**
- Every family any theme names has a Google Fonts spec in `FONT_SPECS`, so no theme falls back silently
- The default theme needs no extra stylesheet (`themeFontUrl` → null)
- A theme gets one css2 URL with only its non-base families, each once

### BASED-UI-FONT-ZOOM: App-wide text zoom from the wheel and the keyboard
**Applies to:** based (ui)
**Test category:** manual + e2e (`workspace.e2e.ts`)

The app-wide font size is one setting (`fontScale`, persisted per BASED-SETTINGS) applied by writing
`--font-scale` onto `<html>`; every `--fs-*` size and the Monaco editor's `fontSize` derive from it.
Three inputs shall drive that one setting, all clamped to 85%–200% in 5% steps: the Font size slider
in the settings popover's General tab, `Ctrl`+wheel anywhere in the window, and `Ctrl+=` / `Ctrl+-`
(with `Ctrl+0` resetting to 100%).

`Ctrl`+wheel is handled on `window` in the capture phase with `passive: false`. Both matter: capture
puts the app ahead of Monaco, the Glide grids and every scroll container, so the gesture zooms rather
than scrolling whatever sits under the cursor; `passive: false` makes `preventDefault()` effective,
without which the host webview also runs its own page zoom and the two compound. Wheel distance is
accumulated (~100px per step) rather than stepped per event, so a trackpad's stream of small deltas
moves the scale at the same rate as a mouse's discrete notches.

A view that owns the wheel itself opts out by carrying `data-wheel-zoom="own"`. The embeddings atlas
canvas (BASED-EMBED-UI) is the one such view: deck.gl zooms the plot on wheel, and a trackpad
pinch reaches the page as Ctrl+wheel, so without the opt-out pinching the plot would resize the app
instead of zooming the plot.

The server write is debounced (~400ms trailing) — a wheel gesture or a slider drag is dozens of
events, and each one would otherwise be its own `POST /api/settings`. The visual change is immediate
regardless; only persistence trails.

**Verification procedure:**
1. `Ctrl`+scroll up over the object explorer, the Monaco editor, and a result grid in turn → text
   grows everywhere on each gesture; nothing under the cursor scrolls
2. Open Settings → General while zooming → the percentage readout tracks live and lands on whole 5%
   values (95%, 100%, 105%…), never 115.00000000000001%
3. `Ctrl`+scroll past either end → stops at 85% / 200%
4. In the packaged Tauri shell: only text size changes — the window chrome and layout do not scale,
   which is the tell that the webview's native zoom is not also firing
5. Release `Ctrl` and scroll → normal scrolling everywhere
6. `Ctrl+=` / `Ctrl+-` step the same 5%; `Ctrl+0` returns to 100%
7. On the Embeddings sub-view, a trackpad pinch (or `Ctrl`+wheel) over the plot zooms the *plot* and
   leaves the app's text size alone — the `data-wheel-zoom="own"` opt-out
8. Zoom, restart the app → the size is still in effect, painted correctly on first frame (no flash
   of the previous size)

### BASED-EDITOR-CARET-METRICS: The caret stays glued to the text when a webfont arrives late
**Applies to:** based (ui)
**Test category:** unit

Monaco caches one character width per font and paints the caret at `column × charWidth`. It takes that measurement synchronously — at editor creation, and again whenever `fontFamily` changes — so a mono webfont that is still downloading is measured as its *fallback*, and Monaco never corrects itself once the real font swaps in. The caret then drifts a fraction of a character per column: typed letters appear to land *after* the caret, and `End`/`Home` do not help, because the model position was always right — only the painting is wrong. Themes carry their own mono font (BASED-THEME), so every theme swap to a not-yet-rendered font re-opens this window.

The UI shall force `monaco.editor.remeasureFonts()` at every moment those metrics can go stale, via `ui/src/fontMetrics.ts`:

1. **Explicitly**, wherever an editor is pointed at a font stack — creation, theme swap, font-size change. The exact font is awaited through `FontFaceSet.load()` first, then one remeasure is issued. Idempotent per (family, size), so re-renders cost nothing.
2. **Defensively**, whenever *any* font finishes loading on the page (`FontFaceSet` `loadingdone`), coalesced to one remeasure per flush. This is the safety net: it holds even if a future call site forgets step 1, and it covers fonts pulled in by something other than the editor.

A stack with no downloadable family (`ui-monospace, monospace`) needs neither — the fallback Monaco measured is the final font.

**Acceptance criteria:**
- `primaryFamily("'Fragment Mono', ui-monospace, monospace")` → `"Fragment Mono"`; `primaryFamily("ui-monospace, monospace")` → `null`
- `fontSpec(stack, 13)` → `13px "Fragment Mono"`; a generic-only stack → `null`
- `ensure(stack, px)` requests exactly that font, then remeasures once; a second `ensure` with the same family+size remeasures no further; a different family, or the same family at a new size, remeasures again
- A generic-only stack issues no load and no remeasure; a *failed* load still remeasures once rather than throwing
- A burst of `loadingdone` events coalesces into one remeasure; the next burst measures again
- `dispose()` unsubscribes, and a remeasure already in flight is dropped
- Regression check (the shape that keeps recurring): with a `select` typed in the editor, the caret's x-offset from the start of the line stays within ~1px of the rendered text's width, both at boot and after switching to a theme whose mono font was never rendered before. Measured pre-fix at −9.7px of drift over 6 characters (Monaco 10.83px/char vs the real 12.45px/char) on the Cathode theme.

### BASED-EDITOR-VIM: Vim keymap for the query editor
**Applies to:** based (ui, core)
**Test category:** manual (the `editorKeymap` persistence half rides the BASED-SETTINGS integration test)

Settings → General shall offer an **Editor keymap** choice of `default` or `vim`, persisted through `POST /api/settings` like any other app setting and defaulting to `default`. With `vim`, the query editor gains modal editing (motions, operators, registers, search, `.` repeat) and a block caret in normal mode; the implementation loads on demand, so the keymap costs nothing when it is off.

The mode indicator and the `:` / `/` command line shall render in the app's existing bottom status bar — not in a second bar of the editor's own — and inherit the active theme. The mode reads as a word ("Normal", "Insert", "Visual line") rather than vim's shouted `--INSERT--`, per the project's no-uppercase-labels rule.

`:w` writes the tab through the app's own save path, `:q` closes the tab, and `:wq` does both. The app's existing shortcuts (F5, Ctrl+Enter, Ctrl+S, Ctrl+Shift+S, Ctrl+O) keep working in every vim mode. `Ctrl+W` stays bound to the app's close-tab, shadowing vim's window prefix — harmless with a single editor.

**Acceptance criteria:**
- Editor keymap = Vim → the editor starts in normal mode with a block caret; `hjkl`, `dd`, `ciw`, `/pattern` + `n`, `V`+`y`+`p`, `u`, and `.` all behave as in vim
- The mode word appears in the bottom status bar (not a second bar); typing `:` opens a command input inline in that bar that is legible on both a dark and a light theme
- `:w` clears the tab's dirty marker; `:q` closes the tab; `:q!` closes it without saving
- F5 / Ctrl+Enter run the query and Ctrl+S saves, from both normal and insert mode
- Switching query tabs keeps vim attached with no doubled keystrokes; switching back to Default leaves no stale mode text in the status bar and preserves the buffer and undo history
- The choice survives an app restart (loaded from `/api/settings`)

---

## Export

### BASED-EXPORT-CSV: CSV export
**Applies to:** based (core)
**Test category:** unit

A result set shall export to RFC-4180-style CSV: header row from column names, quoted fields when containing comma/quote/newline, NULL as empty field, binary as its summary text.

**Acceptance criteria:**
- Columns `[a,b]`, row `["x,y", null]` → `a,b\r\n"x,y",\r\n`
- Embedded quote doubles: `he said "hi"` → `"he said ""hi"""`

### BASED-EXPORT-XLSX: XLSX export
**Applies to:** based (core)
**Test category:** unit

A result set shall export to a valid `.xlsx` (header row + data rows) that round-trips through a reader with values intact; string cells are stripped of XML-1.0-illegal characters (C0 controls except tab/LF/CR, lone surrogates, U+FFFE/FFFF) so Excel never reports a `sharedStrings.xml` repair. The Excel export writes to a temp file and shell-opens it with the OS default handler.

**Acceptance criteria:**
- Export 2×2 result → reading the file back yields the same header and cell values
- NULL cells are empty; numbers stay numeric
- A cell containing a lone surrogate or U+FFFF reads back with those characters removed (file opens without repair); valid surrogate pairs (emoji) survive

### BASED-EXPORT-FULL: Export all rows of a query or a table
**Applies to:** based (core, ui)
**Test category:** unit + integration + e2e (`export.e2e.ts`)

The grid holds at most the fetched rows. **Export ▾ → All rows to CSV / Excel / JSON / JSON Lines / SQL INSERT…**
reads the source again and writes every row to the chosen file.

- **Results grid:** the text of the last run executes again in the tab's own session, so its temporary tables and
  its open transaction count. Only the active result set is written. A text that is not read-only
  (`isReadOnly`) cannot be exported this way; the menu says so, and the server refuses it too.
- **Data tab:** the whole table with the active sort, filters, and `where`. Unsaved edits are not part of it.
  Search results have no "All rows" items.
- Rows go to disk as they arrive. There is no row cap.
- Values are complete. Binary is `0x…` hex and a vector is `[…]`, not the grid's summary. SQL Server keeps all 7
  digits of a `datetime2`, and a `datetimeoffset` is written in UTC with `+00:00`.
- The data goes to `<file>.part`, which replaces the file at the end. An error or a cancel removes the part and
  leaves the old file as it was. When the old file cannot be replaced, the part stays and the message names it.
- The status bar shows the file, the row count, and a cancel button. A finished export closes its message after
  10 seconds; an error stays until the user closes it.
- Excel: a second sheet starts at 1,048,576 rows. A text over 32,767 characters is cut, and the message counts
  the cut values.

**Acceptance criteria:**
- A query with 60,000 rows writes 60,000 rows, more than the grid's cap; with two result sets, the chosen one
- A `DELETE` → HTTP 400, nothing runs
- Cancel during an endless query → the query stops, no `.part` file is left, the old file is unchanged
- An error after the first rows → the same
- A binary value of 200 bytes is complete, both in a whole table and in a filtered one

### BASED-EXPORT-JSON: JSON and JSON Lines export
**Applies to:** based (core)
**Test category:** unit

JSON is one array of objects; JSON Lines is one object on each line. Numbers, booleans, and NULL keep their type. A number
that JavaScript cannot hold exactly stays text. A repeated column name gets a number that no other column has.

**Acceptance criteria:**
- Columns `id, id, id_2, id` → keys `id, id_3, id_2, id_4`
- No rows → `[]`

### BASED-EXPORT-SQL: SQL INSERT export
**Applies to:** based (core)
**Test category:** unit + integration

The script uses the dialect of the connection, with up to 100 rows or 1 MB in each `INSERT`. A table export names
its table; a query export uses the file name as the table name. Computed columns and SQL Server `rowversion` columns are left out. A
table with an identity column gets `SET IDENTITY_INSERT` (SQL Server) or `OVERRIDING SYSTEM VALUE`
(PostgreSQL). SQL Server scripts have a `GO` after every 10 statements.

**Acceptance criteria:**
- On SQLite, SQL Server, PostgreSQL, MySQL, and MariaDB: the script of a table with quotes, backslashes, line
  breaks, emoji, NULL, big numbers, binary, dates, and an identity column fills an empty copy with the same values
- `'007'` in a text column stays quoted; a big number in a numeric column is a bare number

### BASED-SAVE-FILE-WRITER: Document file writer
**Applies to:** based (core)
**Test category:** unit

`core/src/files/saveFile.ts` writes a *document* (as opposed to `exportData`'s *data*) to a target
directory. `sanitizeSaveFileName(name, defaultExt?)` accepts only a bare file name whose extension
is on `SAVE_FILE_EXTENSIONS` — `html, htm, md, markdown, txt, sql, json, csv, tsv, xml, yaml, yml,
svg, log`. This is a whitelist, not a blacklist: the caller is the model, so the guard has to be
"only these document types" rather than "not these bad ones". `defaultExt` fills a missing
extension but never replaces a present valid one. `resolveDownloadDir(override?)` resolves to the
user's Downloads folder, falling back to the temp dir. `writeTextFileUnique(dir, name, content)`
never overwrites — an existing name gets `-2`, `-3`, … — and returns the path actually written plus
its UTF-8 byte length. (`exportData` may overwrite because its default names are timestamped; a
model-chosen `report.html` is a plausible collision with a file the user already had.)

**Acceptance criteria:**
- `a/b.txt`, `a\b.txt`, `../b.txt`, `..secret.txt`, `"   "`, `""` → throws
- `evil.exe`, `run.ps1`, `go.bat`, `x.js`, `x.vbs`, `s.lnk`, `k.reg`, `noextension`, `archive.tar.gz` → throws
- `report.html` → `report.html`; `  Notes.MD  ` → `Notes.MD` (case preserved)
- `("notes", "md")` → `notes.md`; `("notes.txt", "md")` → `notes.txt`; `("notes.exe", "md")` → throws
- Writing `report.html` three times into one directory yields `report.html`, `report-2.html`, `report-3.html`, each with its own content
- `bytes` is the UTF-8 byte length, not the character count (`"café — ok"`)

---

## Import

### BASED-IMPORT-CSV-PARSE: Streaming RFC-4180 CSV parser
**Applies to:** based (core)
**Test category:** unit

A hand-rolled streaming parser (`core/src/import/csvParse.ts`, no dependency — mirrors the
hand-rolled export side): `CsvParser.push(chunk)` yields completed rows, `finish()` flushes the
last unterminated row. Handles quoted fields, `""` escapes, embedded commas/newlines, CRLF and LF,
and fields/rows spanning chunk boundaries. Ragged rows are returned as-is (the runner validates
width).

**Acceptance criteria:**
- `a,"b,1","he said ""hi"""\r\nc,,d` → two rows with the quoted comma, escaped quote, and empty
  field intact
- A quoted field containing `\r\n` stays one field; a row split across two `push` chunks (even
  mid-quote) parses identically to one chunk
- `finish()` emits a final row without a trailing newline; empty input → no rows

### BASED-IMPORT-CSV-COERCE: Per-column value coercion
**Applies to:** based (core)
**Test category:** unit

`coerceCsv(col, raw, { nullEmpty })` maps a CSV string to a wire value for the column type:
numeric types parse to validated numbers (non-numeric → a descriptive error, not NaN); `bit`
accepts 0/1/true/false (case-insensitive); an empty string becomes NULL when `nullEmpty` and the
column is nullable, an error when the column is NOT NULL and non-defaulted otherwise passes as ""
for string types; all other types pass through as strings (NVarChar implicit conversion — the
established runCommands pattern).

**Acceptance criteria:**
- int `"42"` → 42; int `"x"` → error naming the column; decimal `"1.5"` → 1.5
- bit `"true"`/`"1"` → 1; bit `"no"` → error
- empty + nullable + nullEmpty → null; empty + nvarchar + !nullEmpty → ""

### BASED-IMPORT-CSV-RUN: Batched transactional import
**Applies to:** based (core)
**Test category:** integration

`POST /api/import/csv/inspect { path, sampleRows? }` returns the header row and a sample for the
mapping UI. `POST /api/import/csv/run { path, schema, table, hasHeader, mapping, nullEmpty,
skipBadRows }` streams NDJSON progress (`progress` / `rowError` / `done` chunks) while inserting
via multi-row parameterized INSERTs built by a pure command builder
(`buildInsertBatches` — rows per statement = `floor(2000 / mappedColumns)`, respecting SQL
Server's 2,100-parameter limit; NULLs are parameters too; names and placeholders follow the
connection's dialect). ≤ 5,000 total rows run as **one**
transaction (all-or-nothing via `runCommands`); larger files run per-batch transactions (1,000
rows) with progress. A coercion or SQL failure stops the import (reporting the 1-based CSV row)
unless `skipBadRows`, which skips coercion-failed rows and reports each. Gated on
`capabilities.write`; a summary history row is recorded.

**Acceptance criteria:**
- A valid CSV imports atomically; a read-back matches (scratch table, self-skips without perms)
- A mid-file bad value in atomic mode → nothing committed, the error names the CSV row
- `skipBadRows` imports the good rows and reports the bad ones with row numbers
- The pure batch builder packs ≤ 2,000 params per statement (unit-covered within this
  requirement's test file)

### BASED-IMPORT-CSV-UI: Import stepper
**Applies to:** based (ui)
**Test category:** manual + e2e (`tableData.e2e.ts`)

The Data tab toolbar of an editable table gains an "Import CSV" button (mssql tables only) opening
a stepper dialog: pick file (native dialog) → column mapping (auto-map by case-insensitive name;
warnings for unmapped non-nullable columns and identity targets) → coerced preview of the first
rows with per-cell error highlighting → run with live progress + error list → summary, then the
grid reloads.

**Verification procedure:**
1. Import a CSV whose headers match a scratch table → auto-mapped; preview shows coerced values;
   run → progress → summary; the grid shows the rows; History records the import
2. A CSV with a bad numeric value → the preview highlights it; running in atomic mode fails with
   the row number and nothing commits; with "skip bad rows" the rest import and the report lists
   the skipped rows
3. Unmapping a NOT NULL column shows a warning before run
4. The button is absent on views, PK-less (read-only) tables, and LanceDB connections

### BASED-DIALOG-OPEN-FILE: Native open-file dialog
**Applies to:** based (core + shell-tauri)
**Test category:** integration (relay) + manual (UI)

`POST /api/dialog/open-file { kind }` opens a native open-file dialog filtered per kind and
returns `{ path }` or `{ path: null }` on cancel.

The dialog itself is shown by the Tauri shell — dialogs are the one piece of app behavior that
lives in the shell, because they are a windowing-system concern (parenting to the focused window;
on macOS a core-owned subprocess dialog cannot exist at all). Core relays each request over the
shell-dialog channel: the shell holds a lifetime subscription to `GET /api/shell/dialogs` (SSE)
and answers via `POST /api/shell/dialog-result { id, path }`. All dialog endpoints
(open-file/save-sql/save-transcript/export/folder) ride the same channel; filters cross the wire
structured (`{ name, extensions[] }`), never as a platform filter string. When no shell is
attached (browser dev, standalone core), core falls back to a per-OS subprocess dialog
(PowerShell WinForms on Windows, `osascript` on macOS, Zenity or KDialog on Linux).
Linux filters and filenames are passed as separate arguments; cancel returns null and missing
dialog tools produce an actionable error. A shell that detaches mid-dialog resolves
the request as cancelled (`{ path: null }`), never hangs it.

**Acceptance criteria (integration — the relay, with a fake shell subscriber):**
- A dialog endpoint call publishes a request (with `id`, `kind`, structured `filters`) onto the
  subscribed stream; POSTing `{ id, path }` resolves the endpoint call with that path
- POSTing `{ id, path: null }` resolves it as `{ path: null }` (cancel)
- Save requests carry `defaultName`; folder requests carry `startingFolder`
- Detaching the subscriber while a request is in flight resolves it as `{ path: null }`
- A result for an unknown `id` is ignored without error

**Verification procedure (manual):** the import stepper's "Choose file" opens the native dialog
filtered to `*.csv`, parented to the app window; cancel returns to the stepper without error.

### BASED-FILE-OPEN-SQL: Open a .sql file into a query tab
**Applies to:** based (core + ui)
**Test category:** integration (endpoint) + manual (UI) + e2e (`export.e2e.ts`)

`POST /api/file/open-sql { path? }` opens a native OpenFileDialog filtered to `*.sql` when no
`path` is given (cancel → `{ path: null }`), reads the file, and returns `{ path, content }`; an
explicit `path` skips the dialog (mirrors `/api/file/save-sql`). A missing file is a 400 with an
error message. In the UI, Ctrl+O and the query-tab toolbar's "Open…" button open the chosen file
in a new query tab titled by the file name, with `filePath` set and not dirty; choosing a file
already backed by an open tab activates that tab instead of duplicating it.

**Acceptance criteria (integration):**
- Save `content` to a temp path via save-sql, then open-sql with that `path` → `{ path, content }` round-trips
- open-sql with a nonexistent `path` → 400 with the path in the error
- A leading UTF-8 BOM is stripped from `content`
- A file over the size cap (2 MB) → 400 with a clear error, no content

**Verification procedure (manual):**
1. Ctrl+O (or toolbar "Open…") → native dialog filtered to `*.sql` → picked file opens in a new
   tab titled by file name, content loaded, no dirty dot; cancel does nothing
2. Ctrl+O and re-pick the same file → the existing tab is focused, no duplicate
3. Restart the app → the file-backed tab restores with its content and file path

## Table data (browse + edit) — Phase 3

### BASED-TABLE-BROWSE: Paginated table data read
**Applies to:** based (core)
**Test category:** integration

The adapter shall read a page of a table's rows ordered by a stable key, capped by the row cap, returning columns (with PK flags) and the page rows.

**Acceptance criteria:**
- A known table returns ≤ pageSize rows for `{offset:0, limit:N}`; a second page (`offset:N`) returns different rows
- Ordering is deterministic across page calls (PK if present, else first column)
- Column metadata marks the PK column(s)

### BASED-TABLE-ORDERBY: Server-side sort + filter for table browse
**Applies to:** based (core)
**Test category:** integration

`readTablePage` accepts optional `orderBy: TableSort[]` (`{column, dir}`) and `filters:
TableFilter[]` (`{column, op, value?}`, ops `eq|ne|gt|ge|lt|le|like|is-null|not-null`). Every
referenced column is validated against the table's real column list (membership check — stronger
than quoting alone) before being bracket-quoted; filter values ride as typed parameters (numbers
for numeric column types, strings otherwise), never interpolated. The effective ORDER BY is the
user sort followed by the stable key columns (PK else first column) not already present, so paging
stays deterministic under any sort. `GET /api/session/table-data` passes `sort` and `filters` as
URL-encoded JSON. A new `EngineCapabilities.orderedBrowse` flag gates the UI (mssql `true`,
LanceDB `false` — unordered engine; amends BASED-CAPABILITIES-WIRE's flag list).

**Acceptance criteria:**
- `orderBy: [{column: c, dir: "desc"}]` returns a first row different from the ascending default,
  and page 2 under that sort contains no rows from page 1 (deterministic tiebreak)
- `filters: [{column, op: "eq", value}]` narrows to matching rows; `like` matches substrings via
  the caller's pattern; `is-null`/`not-null` behave as in SQL
- An `orderBy`/`filter` column not on the table throws before any SQL runs
- Filter values are parameterized (a value containing `'` or `--` narrows safely, no error)

### BASED-TABLE-FILTER-UI: Data-tab header sort + filter
**Applies to:** based (ui)
**Test category:** manual

For engines with `orderedBrowse`, the Data tab's grid headers become interactive: header click
cycles column sort asc → desc → none (` ▲`/` ▼` suffix), the header menu hosts the same filter
input as the results grid (BASED-GRID-FILTER's mini-language, parsed client-side into structured
`TableFilter`s), and applying either reloads from page 1 server-side. With pending edits, sort and
filter are blocked with an inline notice ("commit or discard first") — a reload clears pending
state and silently losing edits is unacceptable. LanceDB search-result mode and browse keep their
existing non-interactive headers.

**Verification procedure:**
1. Open a big table's Data tab → click a column header → rows reload sorted; click again →
   descending; again → default order
2. Header menu → type `> 100` on a numeric column → rows reload filtered; a "filtered" chip shows
   with a clear affordance; paging works within the filter
3. Edit a cell (don't commit) → header click shows the pending-changes notice and does not reload
4. A LanceDB table's Data tab headers are not sortable/filterable

### BASED-TABLE-DML: Pure edit→SQL builder
**Applies to:** based (core)
**Test category:** unit

A pure function shall turn a change set (row updates keyed by PK, inserts, deletes keyed by PK) into **parameterized** T-SQL commands with bracket-quoted, identifier-validated names. Cell values ride as parameters, never string-interpolated.

**Acceptance criteria:**
- Update of one column → `UPDATE [s].[t] SET [c]=@p0 WHERE [pk]=@k0`, value carried as a param, not interpolated
- Insert → `INSERT INTO [s].[t] ([a],[b]) VALUES (@p0,@p1)`
- Delete → `DELETE FROM [s].[t] WHERE [pk]=@k0`
- Composite PK → all key columns in the WHERE
- Update/delete with **no PK column** → throws/refuses (no command emitted)
- An invalid identifier (`;`, brackets, quotes) is rejected without emitting SQL

### BASED-TABLE-COMMIT: Transactional edit commit
**Applies to:** based (core)
**Test category:** integration + e2e (`servers.e2e.ts`, `tableData.e2e.ts`)

`POST /api/session/table-edit` shall build the commands (`buildEditCommands`) and, unless `preview: true`, execute them via `runCommands` in one transaction (all-or-nothing) and record a history row. A build failure (no PK, invalid identifier) returns 400; a runtime failure returns the server message and nothing partially commits.

**Acceptance criteria:**
- Committing an insert+update+delete on a scratch table applies all three; a subsequent read reflects them *(test creates/drops its own scratch table; self-skips without CREATE TABLE permission)*
- A failing command rolls the whole batch back (no partial write) and returns the error text
- A history row is recorded for the commit
- `preview: true` returns the built commands without executing; a no-PK edit returns 400

### BASED-TABLE-DETAILS: Full table introspection
**Applies to:** based (core)
**Test category:** integration

An optional adapter method `getTableDetails(schema, name)` (present when the new
`capabilities.script` flag is true — mssql only) returns everything the scripter and the enriched
Details view need in one parameterized multi-recordset batch over the `sys.*` catalog views:
columns (the `TableColumn` fields plus collation, identity seed/increment, computed definition +
persisted flag), indexes (type, unique/PK/unique-constraint flags, key columns with descending
flags, INCLUDE columns, filter definition), foreign keys (per-column pairs, referenced
schema/table/columns, delete/update actions, disabled flag), check constraints (definition,
column-scoped or table-level, disabled), default constraints (column, definition), and triggers
(events, AFTER/INSTEAD OF, disabled). Exposed at `GET /api/session/table-details?schema&table`,
which also returns the server-computed `createScript` (BASED-SCRIPT-TSQL). `EngineCapabilities`
gains `script` and `relations` flags (mssql both `true`, LanceDB both `false`; `relations` is
consumed by BASED-RELATIONS) — amends BASED-CAPABILITIES-WIRE.

**Acceptance criteria:**
- A scratch table with an identity PK, an FK with ON DELETE CASCADE, a default, a check
  constraint, a computed column, and a filtered/INCLUDE index reports every one of those pieces
  with correct metadata (seed/increment, FK target columns + action, index key order/INCLUDE list,
  filter text)
- A plain table reports empty arrays (not errors) for the sections it lacks
- The endpoint 400s on an engine without `capabilities.script`

### BASED-SCRIPT-TSQL: Pure T-SQL scripter
**Applies to:** based (core)
**Test category:** unit

A pure module (`core/src/db/scripter.ts`, no DB access) turns `TableDetails` /
`getObjectDefinition` output into runnable T-SQL. Identifiers use its own `]]`-escaping bracket
quote (any legal name — deliberately NOT `tableEdit.ts`'s strict `quoteIdent`, which stays an
injection guard on the write path). `scriptCreateTable` emits SSMS-style DDL: columns with type
(via `formatTypeTsql` — length/max/precision/scale), IDENTITY(seed,increment), computed `AS (expr)
[PERSISTED]`, NULL/NOT NULL; inline PK and UNIQUE constraints (from the flagged indexes, DESC keys
honored); then `ALTER TABLE … ADD` for defaults, checks (`WITH CHECK`/`NOCHECK` per disabled), and
FKs with `ON DELETE/UPDATE` actions; then `CREATE [UNIQUE] INDEX` for the rest (INCLUDE + filter).
Features outside v1 scope (partitioning, temporal, FILESTREAM, COLLATE) emit a `-- not scripted:`
comment, never a silent drop. `scriptDropTable`/`scriptDropModule` use `DROP … IF EXISTS`.
`rewriteCreateToAlter` (modules only) scans past leading whitespace and `--`/`/* */` comments and
rewrites the first `CREATE [OR ALTER]` + module keyword to `ALTER`; no match → the original text
with a leading warning comment (never corrupt DDL). SELECT and INSERT templates cover the SSMS
"Script as SELECT/INSERT" affordances (INSERT omits identity/computed columns). A dispatcher
`scriptObject(input, action)` routes and throws on invalid combos (`alter` on a table — SSMS
parity); `joinScripts` joins with `GO` (module CREATE must be batch-first).

**Acceptance criteria:**
- Fixture with identity/computed/composite-PK/desc-key/filtered-index/INCLUDE/default/check/FK
  actions round-trips into CREATE DDL containing each construct
- `]` in an identifier doubles; `scriptDropTable` emits `DROP TABLE IF EXISTS`
- `drop-create` = DROP + GO + CREATE in order
- `alter` on a table throws; `alter` on a view/procedure rewrites CREATE→ALTER
- INSERT template lists no identity/computed columns; SELECT template lists all columns

### BASED-SCRIPT-MODULE-ALTER: CREATE→ALTER rewrite
**Applies to:** based (core)
**Test category:** unit

`rewriteCreateToAlter(definition)` is comment- and case-aware: leading line comments (`--`) and
block comments (`/* */`) are skipped, not searched, so the word CREATE inside a leading comment is
never rewritten; `CREATE OR ALTER` collapses to `ALTER`; lowercase/mixed-case definitions rewrite
correctly; a definition with no CREATE+module-keyword match returns the original text prefixed
with a `-- based: could not rewrite to ALTER` warning comment.

**Acceptance criteria:**
- `/* CREATE VIEW note */ CREATE VIEW v AS …` rewrites only the real CREATE
- `create or alter procedure p …` → `ALTER procedure p …` (keyword case preserved after ALTER)
- A definition with no match comes back unchanged plus the warning comment

### BASED-SCRIPT-API: Multi-object scripting endpoint
**Applies to:** based (core)
**Test category:** integration

`POST /api/session/script` `{ objects: [{schema, name, type}], action }` returns `{ sql, errors }`:
per object, indexes, triggers, sequences, synonyms, and types route through `catalogDdl` (`BASED-EXPLORER-CATALOG`),
tables/views route through `getTableDetails`+scripter or
`getObjectDefinition`+scripter as appropriate for the action; results join in request order, with `GO`
between them on SQL Server only, because other engines refuse it; a per-object failure (unknown object, invalid action for its type) lands in
`errors` with that object's identity while the rest still script. Gated on `capabilities.script`
(400 otherwise).

**Acceptance criteria:**
- Two known objects, action `create` → one script containing both, request order; `GO` between them on SQL Server only
- One good + one unknown object → `sql` has the good one, `errors` names the bad one
- Engine without `script` capability → 400

### BASED-VIEW-DEFINITION: View/routine SQL definition text
**Applies to:** based (core)
**Test category:** integration

The adapter shall expose the CREATE VIEW/PROCEDURE/FUNCTION body of a schema object via `getObjectDefinition(schema, name)` (backed by `sys.sql_modules`), reachable at `GET /api/session/definition`. Unknown objects return `null` rather than throwing. Optional on `DatabaseAdapter` — absent on engines without SQL definitions (e.g. LanceDB).

**Acceptance criteria:**
- A known view's definition contains `CREATE VIEW` and the view's own name (case-insensitive)
- A known function's definition contains `CREATE FUNCTION`
- An unknown schema/name pair returns `null`, not an error

### BASED-ROUTINE-DETAILS: Stored procedure / function parameter introspection
**Applies to:** based (core)
**Test category:** integration

The adapter shall list a stored procedure or function's parameters (name, SQL type, in/out mode, declaration ordinal) via `getRoutineParameters(schema, name)` (backed by `sys.parameters`/`sys.types`), reachable at `GET /api/session/parameters`. Optional on `DatabaseAdapter`, same gating as BASED-VIEW-DEFINITION.

**Acceptance criteria:**
- A known procedure with parameters returns them in declaration order (ordinals ascending from 1), each with a non-empty name/type and `mode` ∈ {in, out, inout}
- A parameterless function returns an empty list, not an error

### BASED-UI-TABLE-EDIT: Editable data grid
**Applies to:** based (ui)
**Test category:** manual + e2e (`tableData.e2e.ts`)

The table/view tab's header tabs (Details / Edit Data / SQL — see BASED-TABLE-SQL-VIEW) sit at the left of the header, before the object title. Edit Data shows an editable grid (glide-data-grid edit mode) with page controls (Prev/Next plus a rows-per-page picker, backed by the `rowPageSize` app setting from BASED-SETTINGS, default 500), add-row and delete-row affordances, a **pending changes** indicator, a **Review SQL** peek, and **Commit**/**Discard**. Pending changes outlive the grid (BASED-TABLE-EDIT-RETAIN). Details additionally shows a view's SQL definition text (BASED-VIEW-DEFINITION) below its columns. No PK → read-only with a notice.

**Verification procedure:**
1. Double-click a table → Details view, tabs at the left of the header; toggle to Edit Data → rows list; Prev/Next paging works
2. Change the rows-per-page picker → grid reloads from page 1 at the new page size, and the choice persists across reopening the tab/app
3. Edit a cell → cell marked dirty; Review SQL shows a parameterized `UPDATE`
4. Add a row and delete a row → Commit → grid refreshes with the changes; History shows the commit
5. Open a view → Details shows both columns and its CREATE VIEW text; Edit Data grid works the same as for a table
6. A table with no PK → grid is read-only with a notice
7. Break a value (bad type) → Commit shows the server error; grid still reflects pre-commit (uncommitted) state


### BASED-TABLE-EDIT-RETAIN: Pending grid edits survive tab and view switches
**Applies to:** based (ui)
**Test category:** manual + e2e (`tableData.e2e.ts`)

A table tab keeps its Data view session in memory (`TableTabState.grid`, never written to the tab
store): the loaded page and its offset, sort, filters, and browse `where`, the pending edits, new
rows, and deletions, and the LanceDB search (mode, query, result, Tuning values). Switching to
another tab, to Details/SQL and back, or to another connection and back shows the same page with
the same pending changes, with no refetch. A refetch never runs over pending changes (a page-size
change waits; an agent's `show_results` filter is not applied to a tab with pending edits).

A table tab with pending changes shows the same dirty mark (•) as an unsaved query tab. The opt-in
close confirmation (BASED-TAB-CLOSE-CONFIRM) lists it as "{title} — N pending changes", and
Ctrl+Shift+T (BASED-TAB-REOPEN) brings the tab back with its pending changes.

**Verification procedure:**
1. Edit two cells and add a row → the tab shows • → switch to another tab, then back → the three
   changes are still marked and "3 pending" shows
2. Data → SQL → Data → same
3. Close the tab with the confirmation off → it closes; Ctrl+Shift+T → it comes back with •; Review
   SQL shows the same statements
4. Turn the confirmation on → close the tab → the dialog lists "{table} — 3 pending changes"
5. On a LanceDB table, run a text search → Details → Data → the query and results are still there

### BASED-TABLE-DETAILS-UI: Enriched Details view + Script dropdown
**Applies to:** based (ui)
**Test category:** manual

For engines with `capabilities.script`, a table tab fetches `GET /api/session/table-details` in
place of the plain columns call (its columns are a superset, so the existing columns table and
Data-grid PK gating are unchanged; LanceDB keeps the old path). The Details sub-view gains
ledger-styled sections, each omitted when empty: **Indexes** (name, type/unique, key columns with
desc flags, INCLUDE list, filter), **Foreign keys** (columns → referenced table(columns), delete/
update actions, disabled), **Constraints** (checks + defaults with definitions), **Triggers**
(events, after/instead-of, disabled) — and, for tables, a **DDL** block showing the
server-computed CREATE script (exactly how views already show their definition), with a copy icon
button beside its label that writes the full CREATE statement to the clipboard and flashes a ✓
confirmation. A **Script ▾**
dropdown sits next to the Details/Data/SQL sub-tab buttons, under the table name (tables/views) and in the routine tab
header (procedures/functions), offering the SSMS-parity action set per object type (no ALTER for
tables; SELECT for tables/views; INSERT for tables only); each action opens the generated script
in a new query tab (not run) via `POST /api/session/script`.

**Verification procedure:**
1. Open a table with an FK, an index, a default and a check constraint → Details shows all four
   sections with correct metadata, plus its CREATE DDL block
2. A plain table shows only its columns table + DDL (no empty sections)
3. Click the copy icon next to the DDL label → it flashes ✓ for ~1.5s and pasting elsewhere yields
   the full CREATE statement verbatim
4. Script ▾ → "Script as create" opens `Script: schema.table` as a new query tab containing
   runnable CREATE DDL; "drop and create" contains DROP + GO + CREATE
5. A view's Script menu offers alter (rewritten from its definition); a procedure tab's header
   Script menu works the same
6. On a LanceDB connection no Script dropdown appears and Details renders exactly as before

### BASED-TABLE-SQL-VIEW: Prepopulated, autorun, cached SQL tab
**Applies to:** based (ui)
**Test category:** manual

A table/view tab's "SQL" tab (mssql connections only) is a full query-tab experience (editor + results + output, run/cancel/save) backed by a hidden query tab prepopulated with `SELECT * FROM [schema].[table]`. The query runs automatically the first time the tab is opened; navigating to Details/Edit Data and back re-renders the same cached results rather than re-running. Editing the SQL and rerunning behaves exactly like an ordinary query tab. Closing the table/view tab disposes the hidden tab too; it is not persisted across app restarts.

**Verification procedure:**
1. Open a table → click SQL → `SELECT * FROM` the table runs automatically and results appear
2. Click Details, then click SQL again → previous results still shown, no new query fires (no new row in the status bar's duration / no query log entry)
3. Edit the SQL and press F5 → reruns with the new results, same as any query tab
4. Close the table tab → reopen it → SQL tab starts fresh (autoruns again)
5. Connect to a LanceDB connection → no SQL tab is shown

---

## Table designer

### BASED-TABLE-DESIGN: Create and change a table in a form
**Applies to:** based (core, ui)
**Test category:** integration + e2e (`design.e2e.ts`)

On SQL Server, PostgreSQL, MySQL, MariaDB, and SQLite (`capabilities.tableDesign`), a form shows a table's
columns, primary key, indexes, and foreign keys. From the changes in the form, based writes the SQL for this
engine. The form never changes the database by itself: it shows the SQL, and the user opens it or runs it in a
query tab.

**Acceptance criteria:**
- A table made from the form's SQL loads back into the form with the same content.
- The same is true after each change: type, name, NULL, default, auto number, primary key, indexes, foreign
  keys, new and removed columns, and the name of the table. The rows stay.
- A table without changes gives no SQL.
- A new column name is a rename. The column's data stays.
- What the form does not show survives a change: CHECK rules, collations, character sets, comments,
  `ON UPDATE`, constraint names, clustered and nonclustered keys, computed columns, triggers, and views.
- An index with a filter, an expression, included columns, or a part of a column shows its definition. The user
  can keep it or remove it.
- SQLite cannot change a type, a rule, or a key in place. There, the script makes a new table from the original
  text, copies the rows, and brings back the indexes, the triggers, and the last auto number.
- The script runs in one transaction. MySQL and MariaDB commit each statement, and the script says so.
- A change that cannot work gives a sentence with the reason, and no SQL.

### BASED-TABLE-DESIGN-UI: The table designer tab
**Applies to:** based (ui)
**Test category:** manual

"+" beside Tables and "New table…" open an empty form in a tab. ✎ on a table's tab and "Edit table…" in the
explorer's menu open the form for that table. LanceDB keeps its own dialog. Changes in the form persist with the
tab. Before based hands over the SQL, it reads the table again. If the table changed in the meantime, the form
says so and gives no SQL.

**Verification procedure:**
1. On SQLite, press "+" beside Tables. Add columns, an index, and a foreign key → the SQL at the bottom follows
2. Press "Run in query tab" → the script runs in its own tab, and the explorer shows the table
3. Press ✎ on the table's tab, then rename a column and change its type → the SQL copies the rows to a new table
4. Restart based → the form still has the changes, and the tab shows a dot
5. Add a column to the table in a query tab, then press "Run in query tab" in the form → a message, no script
6. Press "Discard changes" → the form shows the table as it is now
7. On SQL Server or PostgreSQL, make a new table → the form offers the schemas

## Copy tables between connections

### BASED-TRANSFER: Copy tables to another connection
**Applies to:** based (core)
**Test category:** integration

based copies one or more tables from the window's connection to any saved SQL Server, PostgreSQL, MySQL, MariaDB,
or SQLite connection. The source can be any engine. The target opens only for the copy, so a window still has one
connection.

**Acceptance criteria:**
- A new table gets the columns, NULL, the primary key, and the auto number. The next automatic number follows the
  copied rows.
- When the target has the table, the caller chooses: leave it, add the rows, or delete its rows first. Columns
  match by name.
- Each table is one transaction. A failed or cancelled copy leaves the target table as it was, and a new table
  goes away again. A failed table does not stop the others.
- The copy reads all rows before it changes the target. Above about 16 MB, the rows wait in a temporary file,
  which based deletes afterwards.
- Tables that others refer to come first.
- A table cannot replace itself.

### BASED-TRANSFER-TYPES: Types and values on another engine
**Applies to:** based (core)
**Test category:** integration

Each column type maps to the nearest type of the target. The same engine keeps the declared type.

**Acceptance criteria:**
- Booleans, long integers, decimals, floats, text with quotes, line breaks, and emoji, dates, times, bytes, and
  UUIDs arrive unchanged between every pair of engines.
- SQL Server decimals and money keep every digit, and `datetimeoffset` keeps the moment. MySQL `float` keeps its
  digits.
- A vector becomes a `vector(n)` column where pgvector is installed, and JSON text elsewhere.
- A type without a limit gets one in a key column on SQL Server and MySQL.
- Where a value can lose something, the plan says so before the copy.

### BASED-TRANSFER-PLAN: The plan before a copy
**Applies to:** based (core)
**Test category:** integration

The plan names each target table, whether it exists, and the target column and type for each source column. It
changes neither database.

### BASED-TRANSFER-UI: The copy dialog
**Applies to:** based (ui)
**Test category:** manual + e2e (`export.e2e.ts`)

"Copy to a connection…" in the explorer's menu opens a dialog for the selected tables and views. The user picks the
connection, database, schema, names, and types. The copy then runs in the background, and the status bar shows the
rows and a cancel button.

**Verification procedure:**
1. On SQLite, select two tables, then right-click → "Copy to a connection…" → pick a PostgreSQL connection
2. Each table shows its columns with the new types; change one type, then press Copy
3. The dialog closes, and the status bar counts the rows, then says "2 tables, … rows"
4. Repeat → the dialog says that the tables exist, and Copy waits for another choice
5. Choose "Delete their rows first…" → the button is red and says "Delete rows and copy"
6. Copy a large table, then press ✕ in the status bar → the target has no new table
7. Pick the window's own connection → the dialog asks for another name

## ER diagram (mssql only)

### BASED-RELATIONS: Bulk relations introspection
**Applies to:** based (core)
**Test category:** integration

An optional adapter method `getRelations(schemaFilter?)` (present when `capabilities.relations`)
returns, in **one** two-recordset batch (no N+1): every user table in scope with its columns
(name, type, PK/FK/nullable flags) and every FK edge (constraint name, parent schema/table/columns,
referenced schema/table/columns, per-column pairs in order). A schema scope filters the table list
but keeps any edge touching the scope, so cross-schema references still render (referenced tables
outside the scope appear as stubs on the edge only). Exposed at
`GET /api/session/relations[?schema=]`, 400 on engines without `relations`.

**Acceptance criteria:**
- Two scratch tables with an FK → one call returns both tables with columns + the edge with
  correct column pairs
- `?schema=` scoping filters tables to the schema but keeps edges touching it
- LanceDB → 400

### BASED-DIAGRAM-LAYOUT: Pure diagram auto-layout
**Applies to:** based (ui)
**Test category:** unit

`layoutDiagram(graph)` (`ui/src/diagramLayout.ts`, pure — dagre `rankdir: LR`, node height from
column count) positions every table node with finite coordinates, emits one edge per FK
referencing existing node ids, is deterministic for a fixed input, and handles cyclic FK graphs
without throwing.

**Acceptance criteria:**
- Every input table gets a node with finite x/y; no two nodes share identical coordinates for a
  multi-node graph
- Edges reference existing node ids; a two-table cycle lays out without throwing
- Same input twice → identical output

### BASED-DIAGRAM-UI: ER diagram tab
**Applies to:** based (ui)
**Test category:** manual + e2e (`explorer.e2e.ts`)

A new tab kind `diagram` (persisted/restored like other tabs — amends BASED-TABSTORE's kind set)
renders the relations graph with React Flow: custom table nodes (schema.name header, column rows
with the ⚿/⚷ glyphs, capped at ~25 rows with a "+N more" footer), smoothstep FK edges (name shown
on selection in a detail card), pan/zoom/fitView/controls. A scope `<select>` (All schemas + each
schema) in the diagram header refetches; >300 tables in scope shows a pick-a-schema prompt instead
of the canvas. Entry points: a diagram icon button beside the left rail's schema filter (visible
when `capabilities.relations`, opens with the current schema filter as scope; an engine without
schemas shows it beside the connection selector) and the explorer context menu. Read-only v1 — no diagram-driven DDL. Not exposed for LanceDB.

**Verification procedure:**
1. Click the diagram button with a schema filter active → a diagram tab opens scoped to it; tables
   render with PK/FK glyphs and FK edges; pan/zoom work; clicking an edge shows the FK name
2. Switch the scope select to All schemas → refetches and re-lays-out
3. Restart the app → the diagram tab restores with its scope
4. On a LanceDB connection the button is absent

## Agent / AI (Phase 2 — Ask Capi)

### BASED-AI-PROVIDER: AI provider configuration & model resolution
**Applies to:** based (core)
**Test category:** integration

Provider config (kind ∈ {openai-compatible, openai, azure-openai, anthropic}, base URL, default model, optional deployment) persists in the local store; the API key lives in Windows Credential Manager, never the store. A resolver turns the active config into an AI SDK `LanguageModel`. There is no built-in default — a fresh install has no configured provider until the user adds one.

**Acceptance criteria:**
- Save config → read back identical fields; the stored record contains no key material
- No config saved yet → the store's read returns `null`, not a hardcoded default
- `setAiKey`/`getAiKey`/`deleteAiKey` round-trip through Credential Manager
- The `openai-compatible` resolver returns a model for a reachable base URL

**Implementation note (no spec impact):** the `openai` / `azure-openai` / `anthropic` branches are wired natively — see BASED-AI-PROVIDER-WIRED. A single `zod@3.25.76` override reconciles the AI SDK's `zod/v4` subpath imports.

### BASED-READONLY-CONNECTION: Read-only connections
**Applies to:** based (core, ui)
**Test category:** unit + integration + e2e (`tableData.e2e.ts`)

**Read-only connection** in the connection dialog closes every write path of that connection. It is off by default, and
the dialog offers it for each engine that can write. The core enforces it, so a request that does not come from the
UI is refused too.

- The connection reports `write`, `createTable`, `tableDesign`, and `transactions` as false. That removes grid edits, the
  CSV import, the table designer, the agent's `run_mutation`, `import_csv`, and `create_table`, and the transaction
  controls. The status bar shows `read-only`.
- A copy (BASED-TRANSFER) can read from the connection but not write to it. The session monitor shows the sessions and
  has no buttons to stop one.
- `findWrite` (`@based/sql`) reads the whole text before a run. One statement that is not a known read stops the whole
  text, and the error gives the word and its line. More than `SELECT` passes: for example `SHOW`, `EXPLAIN`, `DESCRIBE`,
  `PRAGMA`, and on SQL Server `DECLARE`, `SET`, and `IF`. Text that is not clear (BASED-AGENT-RUNQUERY) does not run.
- The engine refuses writes too, where it can: SQLite opens the file read-only, and PostgreSQL and MySQL run each
  text in a read-only transaction.
- SQL Server and Snowflake have only the text check. `OPENQUERY` with a write in its string, or a Snowflake function
  that writes, still passes. Use a login without write permission when that matters.
- SQLite never creates the file.
- Another window that is already connected keeps its old state until it reconnects.

**Acceptance criteria** (SQLite, SQL Server, PostgreSQL, MySQL, MariaDB):
- `SELECT 1; DELETE FROM t` → an error that names `DELETE`, no rows, and nothing runs
- Table edit, CSV import, and `POST /api/agent/mutation` with `approved: true` → 400, and the table is unchanged
- A copy to the connection and `POST /api/session/activity/stop` → an error that says read-only; a copy from it works
- `SELECT` and the engine's own read commands (`SHOW CREATE TABLE`, `PRAGMA`, `DECLARE`) → run
- PostgreSQL: `SELECT f()` where `f` inserts a row → the server refuses it, also after `set_config('transaction_read_only', …)`
- The agent's briefing and tool descriptions do not name `run_mutation` or `import_csv`

### BASED-AGENT-RUNQUERY: Read-only `run_query` tool with row cap
**Applies to:** based (core)
**Test category:** unit

The agent `run_query` tool executes only read-only statements. A pure classifier (`isReadOnly`) decides read-only vs. mutating; non-read statements are refused without touching the DB. Forwarded rows are capped (agent default 1,000) and marked truncated past the cap; the model sees at most `TOOL_PREVIEW_ROWS` (50) of them, size-bounded by BASED-AGENT-TOOL-PAYLOAD-CAP under one budget shared by every result set in the call.

**Acceptance criteria:**
- `SELECT`/leading-CTE → read-only; `INSERT`/`UPDATE`/`DELETE`/`DROP`/`TRUNCATE`/`EXEC`/`MERGE`/`SELECT…INTO` → not (case/whitespace/comment/string-literal insensitive)
- Every statement leads with `SELECT` or `WITH`, not only the first one: `SELECT 1; CALL p()` → not
- The check uses the connection's dialect (BASED-SQL-LEX). A comment or quote mark inside a string, a quoted name, or a comment never hides the SQL after it: `SELECT '--' ; DELETE FROM t` → not
- On SQL Server each `GO` batch must lead with `SELECT` or `WITH`; MySQL's executable comments (`/*! … */`) → not
- Text that never closes a quote or comment, nests a comment, or joins a word to a number (`1DELETE`) → not
- `run_query` on a mutating statement returns `{ refused: true }` and never calls the adapter

### BASED-AGENT-SCHEMA-CTX: Schema-only context tools
**Applies to:** based (core)
**Test category:** integration

`list_objects()` returns every object (namespace-qualified) and `describe_table({ table, … })`
returns one table's columns — the same introspection the explorer uses — and neither ever returns row
data. These replace the former single `get_schema` tool, whose two responsibilities (enumerate vs
describe) shared one name and one argument list; `describe_table` also absorbed `script_object`
(BASED-SCRIPT-OBJECT), so a table's columns, its DDL, and its pyarrow snippet are `format` values of
one tool rather than the same information under two names.

**Acceptance criteria:**
- `list_objects()` returns a non-empty object list, each with schema/name/type
- `describe_table({ table })` returns that table's columns and no rows
- `describe_table` on a table/namespace that doesn't resolve returns `{ error, validNames }` — never
  an empty column list presented as a real answer (SQL catalogs report a wrong schema as zero rows,
  so the tool confirms existence via `listObjects()` before trusting an empty result)

### BASED-AGENT-SAMPLE: quick row peek — SUPERSEDED by BASED-AGENT-READ-ROWS
**Applies to:** based (core)
**Test category:** integration

`sample_rows` no longer exists as a separate tool. An unordered peek is `read_table` with a small
`limit` and no filter, so the two were merged: keeping both meant two tools that returned rows while
each described itself as "the only tool that returns raw rows", and the agent acted on whichever
description it had read most recently. Superseded by BASED-AGENT-READ-ROWS.

### BASED-AGENT-READ-ROWS: `read_table` paging tool
**Applies to:** based (core)
**Test category:** unit

One tool for "give me rows", under one name on every engine: `read_table({ table, <namespace>?,
offset?, limit?, columns? })` pages through a table via the adapter's `readTablePage`, so the agent
never pulls a whole table at once. `limit` clamps to 1–200 (default 100); the result carries
`{ columns, rows, orderBy, offset, returned, hasMore }` where `hasMore` is the
`returned === limit` heuristic (`TablePage` has no total; call `count_rows` when the scale
matters). It absorbed the former `sample_rows` — a peek is a small page with no filter.

Its filtering parameters are generated from the connection's capabilities and a parameter the engine
cannot honour is **absent**, not accepted-then-refused (BASED-AGENT-SURFACE-VARIANT): engines with
`structuredFilters` (SQL Server) expose `orderBy: [{column, dir}]` and
`filters: [{column, op, value?}]`, passed to `readTablePage`'s validated, parameterized path
(BASED-TABLE-ORDERBY); engines with `wherePredicate` (LanceDB) expose a free-text `where`
predicate instead (BASED-LANCE-SCAN). Every call is audited as a read, with the predicate in the
audit line.

**Acceptance criteria:**
- `limit: 500` clamps to 200; omitted limit reads 100; `offset` forwards verbatim
- A full page reports `hasMore: true`; a short page reports `hasMore: false`
- A small `limit` with no filter reproduces the old `sample_rows` peek
- The namespace defaults to `dbo` on mssql and `""` on lancedb
- `orderBy`/`filters` forward to the adapter on a `structuredFilters` engine, and are **not present
  in the tool's schema at all** on an engine without it
- `where` forwards to the adapter on a `wherePredicate` engine and appears in the audit line
- `columns` projects the returned page
- Every engine surface contains `read_table`; each call writes an audit row
- The page is size-bounded before it reaches the model (BASED-AGENT-TOOL-PAYLOAD-CAP); `hasMore`
  still reflects the adapter's page, so rows dropped to fit the budget are never mistaken for the
  end of the table

### BASED-AGENT-TOOL-PAYLOAD-CAP: Row payloads are bounded by size, not only by row count
**Applies to:** based (core)
**Test category:** unit

Every tool that returns rows to the model bounds the **size** of what it returns, not only the
number of rows. A row cap alone is not a bound: 50 rows of a column holding 21,000-character
conversation logs is roughly a quarter of a million tokens from one tool call, enough to overrun a
262K-token window outright — and, because the result is persisted to the thread, to keep overrunning
it on every later turn (BASED-AGENT-CONTEXT-RECOVERY).

Two limits, applied in `boundRows` (`core/src/agent/toolPayload.ts`) by `run_query`, `read_table`,
`take_rows`, and the LanceDB search tools:

- **`TOOL_CELL_CAP` (300 characters per cell)** — a longer string value is cut and marked with `…`.
  Matches the cap the UI half has always applied to the frontend tools (`ui/src/agent/tabContext.ts`).
- **`TOOL_PAYLOAD_CAP` (100,000 characters per tool call)** — rows stop being added once the budget
  is spent. One budget covers a whole call, so a `run_query` returning several result sets cannot
  spend the cap once per set. The first row of a set always goes through even if it alone exceeds
  the budget: a set with no rows tells the model nothing about the shape of what it asked for, and
  the row is cell-capped anyway.

Vector and binary cells need no handling here — the adapters already summarize them on the wire as
`{$:"vec"}` / `{$:"bin"}` (BASED-LANCE-WIRE).

Truncation is always **declared**. A result that was cut carries `truncated: true` and a `note`
naming what was cut (cells, rows, or both) and what to do instead (fewer/narrower columns, or
`export_data` for the full values). A silently clipped value is worse than a missing one: the model
quotes it back as the complete value.

**Acceptance criteria:**
- A 21,000-character cell returns at 301 characters, ending in `…`, with `cellsTruncated: 1`
- A value exactly at `TOOL_CELL_CAP` is untouched; one character longer is cut
- Narrow rows pass through byte-for-byte with `truncated: false` and no `note`
- `{$:"vec"}` / `{$:"bin"}` cells pass through unchanged
- With the budget exhausted, later rows are dropped and counted in `droppedForSize`
- A budget shared across two result sets is spent once, not once per set
- A single row larger than the whole budget is still returned
- The `note` names cell truncation and row dropping independently, and only when each occurred

### BASED-SCRIPT-OBJECT: Agent `describe_table` tool
**Applies to:** based (core)
**Test category:** unit + integration

`describe_table({ table, <namespace>?, format? })` returns schema and DDL/description text — never
executes it (execution stays on the BASED-AGENT-MUTATION-GATE approval path). It replaces the former
`script_object`, whose name was SSMS heritage that said nothing about what it returned and which,
on LanceDB, duplicated `get_schema({table})` in a second format. One tool, engine-shaped `format`:

- `"columns"` (default, every engine) — the column list with types, nullability, key/FK metadata,
  and for vector columns the dimension, element type, and index metric.
- mssql (`capabilities.script`) — `"ddl"` resolves the object's type via `listObjects()` and routes
  through the existing scripter (BASED-SCRIPT-TSQL): tables via `getTableDetails` +
  `scriptObject({kind:"table"})`, views/procedures/functions via `getObjectDefinition` +
  `scriptObject({kind:"module"})`. `"drop"`, `"drop-create"`, `"alter"`, `"select"` and
  `"insert"` map onto the scripter's remaining actions, with its invalid-combo errors surfaced as
  tool errors, not throws.
- lancedb — `"pyarrow"` returns a readable schema description (`describeLanceSchema`, a pure
  function) plus a `pa.schema` snippet, Lance tooling being Python-first.

Unknown objects return `{ error, validNames }`, mirroring `load_skill`. Calls are audited as reads.

**Acceptance criteria:**
- The `format` enum offers `ddl` (and the other scripter actions) only on mssql and `pyarrow` only
  on lancedb; `columns` is available on both
- mssql: `format: "ddl"` round-trips a table to a `CREATE TABLE` containing its PK; a view returns
  its `CREATE VIEW` text; `format: "alter"` on a table returns an error object (no throw)
- lancedb: `format: "columns"` names every column and flags the vector one; `format: "pyarrow"`
  renders it as `vector[dim]` and includes a `pa.schema` snippet
- An unknown object name returns `{ error, validNames }` without calling the scripter
- `describeLanceSchema` is pure (unit-tested with fixture columns, no DB)

### BASED-AGENT-EXPORT: Agent `export_data` tool
**Applies to:** based (core)
**Test category:** unit + integration

An engine-neutral `export_data({ format, sql? | table?, schema?, fileName?, openAfter? })` tool
writes a query result or a whole table to a CSV, XLSX, JSON, JSON Lines, or SQL INSERT file and returns `{ path, rowCount,
truncated }`. Exactly one of `sql`/`table` is required. A `sql` source needs `capabilities.sql` and
an `isReadOnly` pass (a mutating statement is refused without touching the adapter); a `table`
source reads the whole table on any engine. Rows cap at `EXPORT_ROW_CAP`
(100,000, `truncated: true` past it). The file writes server-side to the user's Downloads folder
(fallback: temp dir) — no dialog mid-run — as `based-export-<name>-<timestamp>.<ext>`; `fileName`
is sanitized (path separators and `..` rejected, extension enforced); `openAfter` shell-opens the
result. It writes through the pipeline of BASED-EXPORT-FULL, so values are complete. Calls audit as
reads. The agent-side **import** counterpart is BASED-AGENT-IMPORT (approval-gated, frontend).

**Acceptance criteria:**
- Table source: the paging loop stops on a short page; rows past `EXPORT_ROW_CAP` set `truncated`
- SQL source: a mutating statement → `{ refused }`, adapter untouched
- `fileName` containing `/`, `\`, or `..` is rejected; a missing extension is appended
- End-to-end (lancedb integration): exporting the seeded table writes a real CSV whose header
  matches the table's columns, returns its path, and appends a kind-`read` audit row

### BASED-AGENT-SAVE-FILE: Agent `save_file` tool
**Applies to:** based (core)
**Test category:** unit + integration

A `save_file({ content, fileName, openAfter? })` tool writes a document the agent authored — a
standalone HTML report, a `.sql` script, a markdown write-up, plain notes — to a real file and
returns `{ path, bytes, fileName }`, so a long document is delivered as a file instead of a wall of
text the user has to hand-select out of the chat rail. It is present on **every** engine and
variant, capability-free: it touches the filesystem, not the database.

Name and extension go through `sanitizeSaveFileName` (BASED-SAVE-FILE-WRITER) and the write through
`writeTextFileUnique`, so an unlisted or executable extension is refused and an existing file is
never overwritten. `content` over `MAX_SAVE_FILE_BYTES` (5 MB) or empty is refused. The file lands
in the user's Downloads folder (fallback: temp dir; `ToolDeps.exportDir` overrides it for tests) —
no dialog can pop mid-run, same as BASED-AGENT-EXPORT. `openAfter` shell-opens the result. Failures
return `{ error }`; every call audits as a read. The tool is named in the generated capability
briefing for both engines.

**Acceptance criteria:**
- Writing `<!doctype html>…` as `orders.html` puts the exact bytes at `<dir>/orders.html` and returns that path with the UTF-8 byte count
- Saving `notes.md` twice yields `notes.md` and `notes-2.md`; the first file's content is unchanged
- `../escape.txt`, `sub/dir.txt`, `..\up.txt` → `{ error }` and the directory stays empty
- `setup.ps1` → `{ error }` containing "Unsupported file type"; nothing written
- Content over `MAX_SAVE_FILE_BYTES`, and empty content → `{ error }`; nothing written
- `save_file` is in the tool surface of all four connection variants

### BASED-AGENT-TRANSCRIPT: Agent `save_chat_transcript` tool + markdown formatter
**Applies to:** based (core)
**Test category:** unit + integration

`transcriptMarkdown(messages, { title?, generatedAt? })` renders AG-UI messages as a markdown
document: an `# ` title (default `based — chat transcript`), a generated-at line, then `## You` /
`## Capi` sections in conversation order. Assistant prose passes through verbatim so fenced code and
` ```mermaid ` blocks survive. **Prose only** — `role: "tool"` and `role: "system"` messages and
tool-call payloads are not rendered; a transcript is what the conversation *said*, and the mechanics
are already in the audit log. Consecutive same-role turns merge under one heading, and a turn with
no text (an assistant turn that is only tool calls) produces no heading.

It lives in core, not the UI, because two paths produce a transcript and must produce the *same*
document: this tool, and the chat rail's download button (BASED-CHAT-TRANSCRIPT-UI).

`save_chat_transcript({ fileName?, title?, openAfter? })` writes that markdown to the Downloads
folder and returns `{ path, bytes, messageCount, note }`. The messages come from agent memory via
`ToolDeps.recallThread(threadId, connectionId)` — the same reader the history-restore route uses —
never from the model: re-emitting a whole thread through tool-call arguments would cost as many
tokens as the thread and would paraphrase rather than reproduce it. `fileName` defaults to
`based-chat-<yyyymmddhhmmss>.md` and a bare name gets `.md` appended.

Like `delegate` (BASED-AGENT-DELEGATE), its presence tracks the **run**, not the connection: it is
built only when `recallThread` is on the deps, and a subagent's deps carry none — so the tool is
absent from a child's surface rather than present-and-refusing. Mastra flushes a turn to `agent.db`
after the run, so the file covers the conversation through the user's current message but not the
reply being composed; the returned `note` says so, and the UI button has no such gap.

**Acceptance criteria:**
- Three turns render as `## You` / `## Capi` / `## You` with the header and generated-at line above them
- A fenced `sql`/`mermaid` block in an assistant message appears byte-identical in the output
- A thread containing system + tool messages yields exactly `["## You", "## Capi"]` headings and none of their content
- An assistant message carrying only `toolCalls` adds no heading; two consecutive assistant messages share one
- `[]` → header and generated-at line only; `title` replaces the default heading
- The tool is absent on all four variants by default and present on all four once `recallThread` is injected
- Recall is called with the run's `threadId` and the connection id; the written file starts `# <title>` and contains both turns
- No `fileName` → a path matching `based-chat-<14 digits>.md`; `orders-chat` → `orders-chat.md`
- A throwing `recallThread` → `{ error }` with its message; nothing written

### BASED-AGENT-IMPORT: Approval-gated agent CSV import
**Applies to:** based (ui)
**Test category:** manual

The agent proposes imports; it never runs them. A frontend `import_csv({ path, table, schema?,
hasHeader?, mapping?, nullEmpty?, skipBadRows?, reason? })` tool (pattern: `run_mutation`) renders
an approval card that inspects the file (`/api/import/csv/inspect`) and the target's columns,
resolves the mapping (explicit, else auto: case-insensitive header-name match when `hasHeader`,
positional otherwise — unmapped CSV columns are shown as a warning), and previews `csv[i] → column`
lines. Only the user's Approve drives the existing `/api/import/csv/run` NDJSON stream
(BASED-IMPORT-CSV-RUN), with live inserted/total progress on the card; the server's
`capabilities.write` gate still applies (a read-only connection invalidates the card before it ever
offers Approve). Reject resolves `{ approved: false }` and nothing runs. The tool result carries
the outcome summary (status, inserted/failed counts, first row errors) so the agent can narrate it.

**Verification procedure:**
1. Ask Capi to "import C:\...\file.csv into dbo.T" → an approval card shows the file → table, the
   auto-resolved mapping, and any unmapped CSV columns
2. Reject → nothing runs; the agent reports the rejection
3. Approve on a valid file → progress counts up; the card shows the inserted-rows summary; the grid
   shows the new rows; History records the import (BASED-IMPORT-CSV-RUN)
4. Repeat on a LanceDB (read-only) connection → the card immediately shows the read-only error and
   never offers Approve
5. A mapping the agent proposes with an unknown column name invalidates the card (no Approve)

### BASED-AGENT-TAB-CONTEXT: Workspace context injection
**Applies to:** based (core)
**Test category:** unit + integration

Each agent run can carry a workspace snapshot from the client in
`RunAgentInput.forwardedProps.tabContext` (the AG-UI channel that reaches the server on every
send — a client-injected `system` message would be dropped by the `@ag-ui/mastra` message
converter, which only maps user/assistant/tool roles). A pure `renderTabContext(raw)` validates
the loose shape and renders a `<workspace_context>` block — the active tab's identity, its SQL
(≤4,000 chars), result-set *summaries* (columns/rowCount/truncated, never rows), and a one-line
list of all open tabs (≤30) — hard-capped at 8,000 chars total; absent/malformed input returns
`null`. `buildAgent` accepts an optional `contextNote` appended to the composed instructions, and
`agentStream` wires the two together per request.

**Acceptance criteria:**
- `renderTabContext(null | garbage)` → `null`; a valid snapshot renders the active tab title, SQL, and open-tab list
- Oversized SQL truncates at the cap; >30 tabs truncate with a "+N more" marker; total output ≤8,000 chars
- `buildAgent({ contextNote })` includes the block in its instructions; omitting it reproduces the prior instructions exactly

### BASED-AGENT-MUTATION-GATE: Approval-gated mutations
**Applies to:** based (core)
**Test category:** integration + e2e (`agent.e2e.ts`)

The agent has no server tool that executes DML/DDL. Mutations run only through
`POST /api/agent/mutation`, which requires `approved: true` **and** `capabilities.write`, and
audits the SQL before executing. The frontend reaches it only after the user approves the
`run_mutation` card, and only offers that card on a connection that can accept writes
(BASED-AGENT-SURFACE-VARIANT).

The capability check is server-side because "read-only" was previously enforced only by the frontend
not offering the tool — which it did offer, unconditionally. Every sibling write path (CSV import,
grid commit) already checked `capabilities.write`; this one did not, so on a **local** LanceDB
connection an approved mutation reached the DuckDB/Lance bridge. Consent is not capability: the user
approving a statement does not make the connection able to run it.

**Acceptance criteria:**
- Mutation-exec with `approved` absent/false → 400, nothing runs, no audit row
- With `approved: true` → runs and writes an audit row with `approved`
- With `approved: true` on a connection whose `capabilities.write` is false → 400 with a
  read-only message, nothing runs
- `run_query` (the only agent-callable exec tool) rejects mutations, so the model cannot self-execute DML
- `run_mutation` and `import_csv` are absent from the frontend tool map on a non-writable connection

**Design constraint for the LanceDB write surface:** `run_mutation` takes a
SQL string, and Lance's write operations — `merge_insert`, `add_columns` with expressions,
`alter_columns`, predicate `delete` — are SDK API calls, not DDL. They cannot be expressed through
this tool and need their own proposal tools with their own approval cards. `run_mutation`'s
generality is real only where SQL is the write interface. First realization: `create_table`
(BASED-AGENT-LANCE-CREATE).

**Security posture (no spec impact):** `approved` is a UX gate suited to a personal tool; the real
enforcement is the capability check plus the fact that DML has no agent-reachable exec tool.

### BASED-AGENT-AUDIT: Audit log of agent SQL
**Applies to:** based (core)
**Test category:** integration

Every SQL the agent causes to run (reads via `run_query`/`read_table`/`count_rows`/`take_rows`, approved mutations) appends an audit row (connection, database, kind read|mutation, sql, approved, started-at, status, error), retrievable most-recent-first. Row data is never recorded.

**Acceptance criteria:**
- After an agent `run_query`, the audit list returns it with kind `read`, status `ok`
- An approved mutation records kind `mutation`, `approved: true`; a refused mutation records nothing

### BASED-AGENT-ENDPOINT: AG-UI endpoint on the core server
**Applies to:** based (core)
**Test category:** integration

`POST /api/agent/:agentId` exposes the Mastra agent as an AG-UI SSE stream, gated by the per-launch token, and requires a live session so the tools have an adapter. Run errors surface as a `RUN_ERROR` event, never a crash.

**Acceptance criteria:**
- POST without the bearer token → 401
- POST with the token but no connection → 409
- With a connection and a valid `RunAgentInput`, the response streams AG-UI events (`RUN_STARTED` … `RUN_FINISHED`, or a clean `RUN_ERROR` on model failure)

### BASED-AGENT-MULTISTEP: Multi-step tool loop completes with a final message
**Applies to:** based (core)
**Test category:** unit

The agent is built with a default step budget of 30 (`defaultOptions.maxSteps`) so multi-step tool runs (e.g. schema audits) are not cut off by Mastra's implicit 5-step default, which ends a run immediately after tool results with no final assistant text. (The AG-UI bridge passes no `maxSteps`/`stopWhen` of its own, so the agent-config default is what governs the loop.) The budget is profile-overridable (`BASED-AI-PROFILE-STEPCAP`). A run that genuinely exhausts it still ends tool-calls-last without a summary at the protocol level; the chat UI turns that ending into a "keep going?" prompt (`BASED-AGENT-CONTINUE-PROMPT`).

**Acceptance criteria:**
- `buildAgent(...)` yields an agent whose resolved default options have `maxSteps` of 30 (assert via `agent.getDefaultOptions(...)`)
- Manual: "audit my tables" against the dev DB streams tool calls and ends with a final assistant text message before `RUN_FINISHED`

### BASED-AGENT-CONTEXT-RECOVERY: A context-window overflow does not end the conversation
**Applies to:** based (core)
**Test category:** integration

When the provider rejects a request because it does not fit the model's context window, the run
sheds the payload it choked on and retries instead of failing. Without this, an overflow is
terminal in the worst way: the oversized tool result is already written to the tab's thread, so it
replays on every following turn and even a one-row follow-up query fails identically. The
conversation is unusable until it is thrown away.

`contextRecoveryProcessor` (`core/src/agent/contextRecovery.ts`) is registered as an
`errorProcessor` on every agent `buildAgent` produces, parent and subagent alike:

1. **Recognize.** `isContextOverflowError` matches how each backend phrases it — LM Studio /
   llama.cpp `exceed_context_size_error`, OpenAI `context_length_exceeded` / "maximum context
   length", Anthropic "prompt is too long" — across an error's `message`, `responseBody`, `data`,
   and `cause`. Anything else is passed straight through: a real failure (bad SQL, dead connection,
   revoked key) must never become a retry loop.
2. **Shed.** The single largest tool result in the message list is replaced with a stub saying it
   was dropped and what to do instead. It is rewritten through `MessageList.updateToolInvocation`,
   which re-persists the message — so the stored thread is healed, not just the current attempt.
   Removing the message instead would orphan its tool call and get the retry rejected on other
   grounds. A result under 1,000 characters is not worth shedding; with nothing to shed, no retry.
3. **Bound.** At most `CONTEXT_RECOVERY_MAX_ATTEMPTS` (3) sheds per run.

Two further bounds sit behind it: agent memory recalls at most `MEMORY_LAST_MESSAGES` (40) messages,
so an unbounded history cannot replay a bad payload forever; and an overflow that survives all of
the above reaches the client as a plain-language `RUN_ERROR` ("start a new chat, or switch to a
profile with a larger context") rather than raw provider JSON.

**Acceptance criteria:**
- Each provider's overflow phrasing is recognized, including when wrapped in a `cause`; a 401, an
  `ECONNREFUSED`, and an invalid-object-name error are not
- Shedding replaces the largest tool result only, leaves the others intact, and calls
  `updateToolInvocation` for the shed one
- A second shed takes the next-biggest result, never the stub written by the first
- With no result over 1,000 characters, the processor returns `retry: false`
- At `retryCount >= maxAttempts`, the processor returns `retry: false`
- End to end: a run whose model returns a tool call, then rejects the request with a real LM Studio
  overflow 400, completes — the retried request carries the stub and is smaller than the rejected one
- The same holds on `agent.stream()`, which is the path the AG-UI endpoint actually runs
- A non-overflow provider failure still fails, with exactly one model call

### BASED-AGENT-DELEGATE: Handing tasks to subagents
**Applies to:** based (core)
**Test category:** unit

The agent can hand self-contained investigation tasks to subagents with a `delegate` tool, taking a `goal` string and 1–4 `tasks` (`{ name, instructions }`), and getting back one bounded result per task. The point is context, not concurrency: a subagent spends its own context on `describe_table`/`read_table`/`run_query` and returns only a summary, so the schema dumps never enter the parent's thread. Independent tasks run concurrently up to `SUBAGENT_CONCURRENCY`, which equals `DELEGATE_MAX_TASKS` so a fan-out is never artificially serialized — how parallel a run is becomes the model's choice of task count rather than a second hidden limit. No provider kind is treated specially; a backend configured for less parallelism than it is sent simply queues the surplus.

Delegation is a property of the **run**, not the connection: the tool is registered iff `ToolDeps.runSubagent` is supplied, on every engine and variant. The deps handed to a subagent omit it, so a subagent has no `delegate` tool — recursion is prevented structurally, not by a runtime check. A subagent also gets no memory and no parent messages, and none of the frontend tools (`show_results`, `list_tabs`, `get_tab`, `open_query_tab`, `run_mutation`, `import_csv`), which are unreachable from the server. The capability briefing states this; the persona does not, since a forked persona would go stale.

**Acceptance criteria:**
- `agentSurfaceFor(caps, deps)` includes `delegate` when `deps.runSubagent` is set and omits it when not, for both mssql and LanceDB capabilities
- The briefing gains the delegation paragraph only when `deps.runSubagent` is set
- `delegate` rejects an empty `tasks` array and more than `DELEGATE_MAX_TASKS` (4) tasks at the schema level
- Calling `delegate` invokes the runner once with the `goal` and every task, and returns `{ results, totalMs }`
- A runner honouring `concurrency: 1` never has two tasks in flight at once; with `concurrency: 3` and three tasks, all three overlap
- The deps a subagent is built with have no `runSubagent`, so `sharedTools` yields no `delegate` for it

### BASED-AGENT-DELEGATE-REPORT: Subagent result contract
**Applies to:** based (core)
**Test category:** unit

A subagent reports through a `report_findings` tool — available only inside a delegated run, never on the parent's surface — carrying a prose `summary`, optional `artifacts` (`label` plus any of `sql`, `objects`, `sample`, `note`) and optional `confidence`. Reporting through a tool call rather than structured output is deliberate: structured-output mode is unreliable against local OpenAI-compatible backends and interacts badly with tool loops.

Artifacts are how a result stays actionable without moving data: a `sql` artifact is a query the subagent actually ran and validated, which the parent can pass to `show_results` so rows reach a grid without passing through anyone's context.

The runner applies the caps regardless of what the model sends — a schema is a request, not a guarantee. Each task's outcome is independent: one failing or timing out never fails its siblings.

**Acceptance criteria:**
- `report_findings` args become the result's `summary`/`artifacts`/`confidence`
- A run that never calls `report_findings` falls back to the final assistant text with `artifacts: []`, status `ok`
- `summary` is truncated to `SUBAGENT_SUMMARY_CAP` (4,000 chars) and each artifact's `sample` to `SUBAGENT_SAMPLE_ROWS` (5 rows), even when the model exceeds them
- A task whose run throws yields `status: "error"` with the message in `error`; a task that exceeds the timeout yields `status: "timeout"`; sibling tasks still return `status: "ok"`
- A task that reported and then failed still hands its summary up

### BASED-AGENT-DELEGATE-ISOLATION: A delegated run leaves no trace in the parent thread
**Applies to:** based (core)
**Test category:** integration

A subagent is built without memory, so nothing it does is written to the tab's thread and there is nothing to clean up. It receives only the goal and its own brief — no parent conversation history. Its SQL is still audited under the same connection, tagged with a leading `-- subagent: <name>` comment (`AuditEntry` has no tag column, and a SQL comment is valid and legible in the History panel). The fan-out itself records one structured `delegate(goal, N task(s))` audit line.

**Acceptance criteria:**
- Thread messages recalled via `GET /api/agent/threads/:id/messages` are unchanged in count across a delegated run
- Every audit row a subagent's tools produce begins `-- subagent: <task name>` and carries the parent's connection id
- One `delegate(…)` audit row is written per `delegate` call, status `error` only when every task failed

### BASED-AGENT-THREADS: Durable per-connection conversations, one active per window
**Applies to:** based (core, ui)
**Test category:** integration + unit

Chat threads persist via Mastra Memory (LibSQLStore, its own `agent.db`) as **durable
per-connection conversation records**: each conversation gets a client-minted `chat:{uuid}`
thread id (`newChatThreadId()`), and `resourceId` stays the connection id. Threads persisted
under this format are live, so the format is not safe to change. Legacy `tab:`/`conn:` threads
from the per-tab era remain in `agent.db` unreferenced (no migration).

**The window shows one active conversation per connection** via a pointer map
(`store.capiThreads`): switching tabs never changes the visible conversation; switching
connections switches to that connection's active thread and back losslessly. Every successful
connect ensures a pointer exists (minting a fresh id when there is none) and mirrors the current
connection's pointer into `window_state.capi_thread_id`, so a restored window (same sid,
BASED-WINDOW-RESTORE) reopens the same conversation and a connection switch never leaves the
persisted pointer aimed at another connection's thread. Tab awareness comes from the per-send
workspace snapshot and the tab tools, not from thread identity (BASED-AGENT-TAB-CONTEXT,
BASED-AGENT-TAB-TOOLS).

**Lifecycle:** "New chat" mints a fresh id and moves the pointer — nothing is deleted; the old
conversation becomes history (BASED-CHAT-HISTORY-PICKER). A thread only materializes server-side
on its first message, so abandoned New chats leave no empty threads. Window close keeps threads
(history outlives the window); **deleting a connection sweeps its threads** (list by resourceId →
delete each, best-effort).

**Endpoints:** `GET /api/agent/threads/:threadId/messages?resourceId=…` returns the thread's
history as AG-UI messages via `Memory.recall` + a defensive mapper (`mapDbMessagesToAgui`:
user/assistant text, assistant `tool-invocation` parts as `toolCalls` plus one synthetic
`role:"tool"` message per resolved invocation, id-prefixed `hist_` so the client can exclude them
from outbound sends; unknown parts/roles are skipped). Unknown thread → `[]`, never an error. It
does not require a live DB connection. `DELETE /api/agent/threads/:threadId` removes the thread
(`Memory.deleteThread`) — kept for explicit deletion even though "New chat" no longer calls it.

**Acceptance criteria:**
- Memory tables live in `agent.db`, not the bun:sqlite `app.db`
- A run with a stable `threadId`/`resourceId` accumulates history in memory
- The messages GET returns mapped history for a seeded thread and `[]` for an unknown one; after a DELETE, a subsequent GET returns `[]`
- `mapDbMessagesToAgui` pairs a resolved tool invocation with a synthetic `hist_`-prefixed tool message and skips unknown part types (unit)
- `newChatThreadId()` mints unique `chat:{uuid}` ids (unit)
- `POST /api/session/close` leaves threads intact; `DELETE /api/connections/:id` empties that connection's threads and leaves other connections' threads alone

### BASED-CHAT-HISTORY-PICKER: Chat history list & reactivation
**Applies to:** based (core, ui)
**Test category:** integration + unit (endpoint, titles); manual (picker UI)

A **Chat history** `IconButton` (`HistoryIcon`, a clock) in the Capi header — leftmost of the
trailing group, disabled while streaming — toggles a popover anchored under the header listing the
current connection's **last 15 conversations**, newest first: title plus relative time, the active
conversation tinted brass. Clicking a row moves the window's pointer (`setCapiThread`) to that
thread — the keyed remount plus the message cache / thread-history fetch restore it — and closes
the popover. The popover closes on outside click (excluding the toggle button, marked
`data-history-toggle`) and Escape. An empty history shows "No previous chats on this connection."

**Endpoint:** `GET /api/agent/threads?resourceId=…&limit=15` → `[{ id, title, updatedAt }]` via
`Memory.listThreads`, ordered `updatedAt DESC`, limit clamped to 1–50 (default 15). Memory-only —
no live DB connection required.

**Deterministic titles:** `threadTitle(firstUserMessageText)` (`core/src/agent/threadTitle.ts`) —
whitespace-collapsed first 6 words, hard-capped at 48 chars, `…` marking any dropped tail; blank →
"Untitled chat". At list time, a thread still wearing an unset/Mastra-default title
(`isDerivableTitle`) gets its first user message recalled, the title derived, and cached back via
`saveThread` — **not** `updateThread`, which stamps a fresh `updatedAt` and would re-sort history
by backfill time instead of conversation recency. Titling is deliberately confined to this ONE
seam: a tiny CPU-only titling model is planned as a future (likely config-optional) replacement
and must slot in there without touching anything else.

**Acceptance criteria:**
- `threadTitle`: 6-word cut with ellipsis, 48-char hard cap, whitespace collapse, blank → "Untitled chat"; `isDerivableTitle` true for unset/blank/`New Thread …`, false for real titles (unit)
- The list endpoint returns at most `limit` threads for the resource, newest `updatedAt` first, with derived titles; a second call returns the same titles (cached back onto the thread, order unchanged)

**Manual verification (requires a healthy model backend):**
1. Chat, New chat, chat again → the history button opens a popover listing both conversations, newest first, titled by the first words of each one's first user message; the active one is highlighted
2. Click the older conversation → the rail shows it (reactivated); send a follow-up → it lands in that conversation and it moves to the top of the list
3. Restart the app → the reactivated conversation is the one restored; the picker still lists both
4. While a run is streaming, the history button is disabled
5. On a connection with no prior chats, the popover shows the empty message; Esc and outside-click both close it
**Applies to:** based (core)
**Test category:** unit

Developer-authored capability modules (TS modules, not runtime-loaded files — bundler-safe for the shell) register in a registry. `catalog(engines?)` yields each skill's name + description (never the body) for the system prompt, filtered to the active engine: a skill with no `engines` tag is universal; a tagged skill (e.g. `lance-search` → `["lancedb"]`) is advertised only when its engine is active. `get(name)` returns the full skill or undefined.

**Acceptance criteria:**
- `catalog(allEngines)` contains every registered skill's name and description and none of the body text
- A universal skill (`diagrams`) appears in every catalog; an engine-tagged skill appears only for its engine
- `get(known)` returns the body; `get(unknown)` returns undefined
- At least the `diagrams` skill is registered

### BASED-SKILL-LOAD: `load_skill` tool (progressive disclosure)
**Applies to:** based (core)
**Test category:** integration

The agent has a `load_skill({ name })` tool returning the skill body; an unknown name returns the valid-name list (no throw). The system prompt advertises the catalog and instructs the agent to load a matching skill before acting on it.

**Acceptance criteria:**
- `load_skill({ name: "diagrams" })` returns the diagrams body
- An unknown name returns the list of valid names, not an error
- The built agent's instructions include the skill catalog and the load-a-skill-first protocol

### BASED-AGENT-INSTRUCTIONS: Editable, named agent instruction sets
**Applies to:** based (core)
**Test category:** integration

The agent's system prompt has three layers, and only two of them are user-editable:

| Layer | Source | Editable | Varies by connection |
|---|---|---|---|
| core | `GENERIC_CORE` | ✅ | ✖ |
| **capability briefing** | `mssqlBriefing(caps)` / `lanceBriefing(caps)` | **✖** | **✅** |
| persona | `MSSQL_PERSONA` / `LANCE_PERSONA` | ✅ | ✖ |

The **briefing** states what this connection *is*: which tools exist, whether it accepts writes, how
to qualify a table, which SQL dialect (if any). It is generated per variant by `agentSurfaceFor`,
injected between the core and the persona, and never stored in an instruction set. The **persona**
states how to behave — voice, policy, output conventions — and is deliberately variant-neutral:
every line must be true on every variant of its engine.

That split is what makes a custom instruction set safe. Facts are not opinion: a fact forked into a
fixed string goes stale against the connection, so the agent would confidently describe `run_query`
on a Cloud connection that has none. Because a persona claims nothing about the connection, forking
it costs the user nothing — the briefing is injected regardless.

The core + personas are persisted as named instruction sets. A single virtual `"default"` set always
mirrors the built-in `GENERIC_CORE`/`MSSQL_PERSONA`/`LANCE_PERSONA` constants — it is never persisted
and can be neither edited nor deleted, so it can't drift from the code. `GET /api/agent/instructions`
returns the active id plus every set (default first); `POST /api/agent/instructions` creates
(no `id`) or updates (matching `id`) a custom set; `POST /api/agent/instructions/active` switches the
active set; `DELETE /api/agent/instructions/:id` removes a custom set. All four reject `id: "default"`
(create/update/delete) or an unknown id (activate) with a 400.

Every instructions response additionally carries `briefings: {mssql, lancedb}` and
`briefingIsLive` — the generated half, read-only, so the editor can show what is always injected
alongside whatever the user writes. It is rendered from the **live** connection's capabilities when
one is connected and from the representative variant otherwise. It is never accepted on POST.

Which set the **running agent** uses is not the store's own `activeId` — it is the set the active
AI provider profile links to (`BASED-AI-PROVIDER-PROFILES`). `resolveById(id, engine)` returns a set's
`{core, persona}` for the connected engine, falling back to the `"default"` set when `id` no longer
resolves (e.g. the linked set was deleted). Instruction sets are thus authored/managed here but
*assigned* to an agent from its profile, and remain reusable across profiles.

**Acceptance criteria:**
- Fresh store → `GET` returns exactly one set, `{ id: "default", editable: false, core: GENERIC_CORE, mssqlPersona: MSSQL_PERSONA, lancePersona: LANCE_PERSONA }`
- Every instructions response (GET, save, activate, delete) carries `briefings` for both engines and `briefingIsLive`; a POST that includes a briefing does not persist it
- Each engine's persona is byte-identical across every variant of that engine; each engine's briefing differs across its variants
- No persona mentions `run_query`, `folder.main.table`, `folder`, `take_rows`, or read-only status — those are briefing facts
- The briefing does carry them: cloud says read-only, local names `run_query`, base-folder names `folder.main.table`, mssql names `run_mutation`
- A fully custom persona composed via `buildAgent` replaces the built-in persona **and still contains the connection's briefing**
- `agentInstructions(core, persona)` with no briefing composes core + persona unchanged (previews, tests)
- `POST` with no `id` creates a custom set (`editable: true`); a subsequent `GET` (after store reopen) still returns it
- `POST` with a matching `id` updates that set in place rather than duplicating it
- `POST`/`DELETE` targeting `id: "default"` → 400, no change
- Activating a set persists across a `GET`; deleting the active custom set falls back `activeId` to `"default"`
- Activating an unknown id → 400
- `resolveById(id, engine)` returns that set's `core` + the engine-appropriate persona (`mssqlPersona` for `mssql`, `lancePersona` otherwise) as plain strings; an unresolved `id` returns the `"default"` set's values

### BASED-AGENT-INSTRUCTIONS-COMPOSE: Instruction-set override wiring
**Applies to:** based (core)
**Test category:** unit

`buildAgent` accepts optional `core`/`persona` overrides; when supplied they replace `GENERIC_CORE`
and the engine surface's persona in the composed system prompt (`agentInstructions`).

There is deliberately **no briefing override**. The capability briefing is always the one
`agentSurfaceFor` generated for the live connection, so no user customization — and no stale
persisted set — can leave the agent describing a connection it isn't on
(BASED-AGENT-INSTRUCTIONS). `agentInstructions(core, persona, skillTags?, briefing?)` takes the
briefing last and optional, so callers that compose a preview without a live connection don't have
to fabricate one.

**Acceptance criteria:**
- `buildAgent` with no `core`/`persona` → instructions equal `agentInstructions(GENERIC_CORE, <engine persona>, <tags>, <engine briefing>)` for both `mssql` and `lancedb`
- `buildAgent` with `core`/`persona` overrides → the instructions contain the override text and omit the built-in `GENERIC_CORE`/persona text, **and still contain the connection's briefing**
- `agentInstructions` called without a briefing composes core + persona unchanged

### BASED-AGENT-INSTRUCTIONS-UI: Agent instructions editor
**Applies to:** based (ui)
**Test category:** manual

The Agent tab of the settings popover (gear icon, `ThemePicker`) hosts, below the AI provider profile
list, an "Agent instructions" section that *authors* persona sets, shown as a row list (Default + any
custom sets — a local editing list only, no runtime "active" switch) where each row shows the set
name, whether it's built-in, how many profiles link to it, and Edit + duplicate icon buttons.

Editing takes over the whole Agent tab: while a set (or an AI provider profile) is being edited, the
profile and instruction-set lists are hidden and the editor is the tab's entire content; Save or
Cancel returns to the lists. The set editor shows a "Name" field (editable sets only) and three
collapsible boxes — Core (shared), SQL Server persona, LanceDB persona — open by default, each
persona followed by a collapsed, read-only **capability briefing** box for that engine, labelled
"generated, not editable" (and "this connection" when it was rendered from the live connection
rather than the representative variant). A short note above them says what belongs where: personas
set voice and habits, the briefing states what the connection is and is always injected — so the
user neither restates those facts nor worries about them going stale (BASED-AGENT-INSTRUCTIONS). The
read-only Default set opens as a viewer (boxes disabled, note explaining why) with a
"Duplicate to edit" action; row-level duplicate likewise opens the editor on an unsaved editable
copy. Nothing is persisted until Save (which creates the set for an unsaved copy); Cancel discards
the draft. Delete removes a custom set and is only offered for saved custom sets. Which set an agent
*uses* is assigned per-profile: the AI provider profile Add/Edit form has an "Instructions" dropdown
bound to the profile's `instructionSetId`, and each profile row shows its linked set name next to
the model.

**Acceptance criteria:**
- Opening any editor (profile or set) hides everything else on the Agent tab; Save and Cancel both return to the full lists
- Default's three boxes render read-only with a note explaining why; Duplicate (row icon or "Duplicate to edit") opens the editor on an editable unsaved copy named "<source> copy"
- An unsaved copy shows Save but no Delete, and does not appear in the list after a reload unless Save was clicked; Cancel discards it
- Renaming via the Name field and clicking Save persists the new name (the list shows it after reload)
- Editing a custom set's boxes and clicking Save persists the change across a reload
- Each persona box is followed by a collapsed, read-only capability-briefing box for that engine; it has no textarea and cannot be edited
- With a LanceDB connection open, the LanceDB briefing box is marked "this connection" and its text matches that connection's variant (no `run_query` line on Cloud)
- The set list is an editing list only (no active-set network call); each row's subtitle reflects how many profiles link to the set
- A profile's "Instructions" dropdown lists Default + all custom sets and persists the chosen `instructionSetId` on Save; a chat turn's behavior reflects the active profile's linked set

### BASED-DIAGRAM-RENDER: Mermaid rendering in the rail
**Applies to:** based (ui)
**Test category:** manual

Assistant ` ```mermaid ` blocks render in the Capi rail (Streamdown mermaid plugin, already wired). The `diagrams` skill body covers ER (schema shape), FK graph (reference questions), sequence/flow (proc logic), `pie` (small categorical distribution), `xychart-beta` bar/line (trend/comparison, noting the beta limits), and "aggregate to a small group set and use `run_query`'s real numbers before charting."

**Verification procedure (needs a healthy model backend):**
1. "pie of orders by status" → agent runs an aggregate, emits a mermaid `pie` with the real counts, chart renders
2. "show the schema of X and what references it" → ER / FK diagram renders

---

## UI (manual verification — procedures are the artifact)

### BASED-UI-LAYOUT: Ledger layout
**Applies to:** based (ui)
**Test category:** manual

Three-region workbench: left rail (connection selector, database selector, schema dropdown, object explorer), center tabbed work area, right rail hosting Ask Capi (Phase 2; a "connect to chat" placeholder until a connection is active).

**Verification procedure:** launch app → left rail and center area render; right rail toggle exists and expands/collapses; with a connection active the rail shows Ask Capi.

### BASED-UI-CONNECTIONS: Connection management UI
**Applies to:** based (ui)
**Test category:** manual + e2e (`connections.e2e.ts`, `servers.e2e.ts`)

Single active connection. A failed connect or switch never drops the working one (`BASED-CONN-SWITCH-FAILURE`). "+ New connection" opens a form (name, server, auth type incl. all four, initial database, encrypt/trust-cert, Test Connection, Save); edit affordance opens the same form pre-filled with Delete + confirmation. Switching connections swaps the tab set. Database selector reconnects to the chosen database; schema dropdown: empty = all schemas with `schema.name` prefixes, a selection filters and drops the prefix.

**Verification procedure:**
1. Create a connection (azure-cli auth) → Test Connection succeeds → Save → it appears in the selector and survives app restart
2. Edit it (rename) → name updates; Delete asks for confirmation
3. Connect → database dropdown lists server databases; switching databases refreshes the explorer
4. Schema dropdown "All schemas" shows `dbo.X` style names; choosing `dbo` drops the prefix and filters

### BASED-CONN-SWITCH-FAILURE: A failed switch keeps the working connection
**Applies to:** based (core, ui)
**Test category:** integration + manual + e2e (`connections.e2e.ts`)

`connectSession` builds and connects the new adapter first. Only on success does it replace the
session's adapter, connection id, and database, close the old adapter and LSP backend, and save
window state. On failure the new adapter is closed and the session keeps its previous adapter,
connection, and status; the error goes back to the caller. Only the session's current adapter may
broadcast status, so a candidate or replaced adapter cannot move the window's status. The UI keeps
its previous state (tabs, explorer, status) and shows a banner: "Couldn't connect to **{name}** —
{plain reason} · still on {current name}", the raw driver text under it
(`BASED-CONN-ERROR-TEXT`), and **Retry** / **Edit connection…** actions.

**Acceptance criteria (integration — `integration.server.test.ts`):** connect to a good LanceDB
connection; connect the same sid to a connection whose folder does not exist → the call fails with
"Folder not found"; the session still lists the first connection's tables, and window state still
names the first connection.

**Verification procedure (manual):** connected to a working connection, pick a connection whose
server is down → the banner names it with a plain reason; the explorer, tabs, and status bar still
show the first connection, and a query on it still runs; Retry tries again; Edit connection… opens
the dialog for the failed one.

### BASED-CONN-ERROR-TEXT: Plain-language connect errors
**Applies to:** based (ui)
**Test category:** unit

`describeConnectError(message)` (`ui/src/lib/connectError.ts`) maps known driver messages to one
plain sentence and keeps the raw message as `detail`. An unknown message passes through unchanged
with no detail.

**Acceptance criteria (`unit.connectError.test.ts`):**
- `Failed to connect to localhost:15433 - Could not connect (sequence)` → "Server not reachable at localhost:15433", raw text as detail
- `Login failed for user 'sa'.` → "Login failed for sa"
- `getaddrinfo ENOTFOUND host` → "Server name not found: host"
- Snowflake wrong password / missing role → "Incorrect username or password" / "Role X does not exist or is not granted to this user"
- Azure CLI credential failure → "Azure CLI sign-in needed — run az login"
- `Folder not found: "…"` → "Folder not found: …"; `ETIMEDOUT` → "Connection timed out"
- Anything else → unchanged, `detail: null`

### BASED-WINDOW-IDENTITY: Each window names its connection
**Applies to:** based (ui, shell-tauri)
**Test category:** manual + e2e (`connections.e2e.ts`)

A window holds one connection (`BASED-UI-CONNECTIONS`), so connection identity lives at the window
level, never per tab. The identity is the connection name the user chose; based adds no environment
field, tag, or color, because environments differ for every user (they put that in the name).
- **Window title:** `{connection name} · {database} — based`, or `based` with no active connection.
  The name leads so taskbar truncation keeps it. The UI sets `document.title`; the Tauri shell
  copies it to the native title (`on_document_title_changed` → `set_title`).
- **Status bar:** engine label chip, the connection name in bold, then `target · database`, then a
  `read-only` chip when `capabilities.write` is false.
- **Connection selector:** each row's subtitle starts with the engine label; full names show on
  hover.

**Verification procedure:**
1. Open two windows, connect them to two different connections → the taskbar and Alt-Tab show each
   window's connection name first
2. Change the database in the explorer → the title's database part changes
3. Disconnect → the title is `based`
4. Connect to a LanceDB Cloud (read-only) connection → the status bar shows the `read-only` chip
5. A long connection name truncates in the selector and status bar, and its tooltip shows it whole

### BASED-UI-EXPLORER: Object explorer
**Applies to:** based (ui)
**Test category:** manual + e2e (`explorer.e2e.ts`)

Collapsible accordion grouped by type — Tables, Views, Stored Procedures, Functions — each header showing a count; collapsed groups hide members. Double-clicking a table/view opens a table-details tab (Name, Data Type, Size/Precision/Scale, Nullable, Key) sourced from the same introspection endpoint as everything else. Key, Size, and References columns (and the index Metric column) show only when some row has a value; a vector's dimension is in its type, never in Size, so a LanceDB table shows Name, Data Type, Nullable. Double-clicking a stored procedure/function opens a routine tab showing its parameter list (BASED-ROUTINE-DETAILS) and SQL definition text (BASED-VIEW-DEFINITION) — no Edit Data/SQL tabs, since a routine has no natural row set.

The explorer is a `tree` with one tab stop (roving tabindex): ↑/↓/Home/End move, → expands a group or enters it, ← collapses a group or returns to its header, Enter opens (same as double-click) or toggles a group, Space selects, Shift+F10 / Menu opens the context menu (arrow keys walk its items), and typing a name moves to the next match (`BASED-UI-A11Y-KEYBOARD`).

**Verification procedure:** connect to dev DB → four groups with counts; collapse/expand works; double-click a table → details tab shows its columns with PK marked; double-click a stored procedure or function → routine tab shows its parameters and definition text (previously not double-clickable at all). Keyboard only: Tab into the tree → arrows move, typing "ord" jumps to the first object starting with it, Enter opens it, Shift+F10 opens the menu.

### BASED-EXPLORER-REFRESH: The explorer follows changes to objects
**Applies to:** based (ui)
**Test category:** unit + e2e (`explorer.e2e.ts`)

After a run that can add, change, or remove an object, based reads the object list again. This is for a query tab,
the table designer, and a statement of the agent that the user approved. The run counts even when a later statement
in it fails. The groups that are open below the tables (BASED-EXPLORER-CATALOG) load again too.

- Statements that count: `CREATE`, `ALTER`, `DROP`, `SELECT ... INTO`, `RENAME`, `UNDROP`, and `sp_rename`.
- While the tab has an open transaction, based waits until the transaction ends.
- An estimated plan never causes a refresh, because it runs nothing.
- Not covered: a change that a procedure or dynamic SQL makes, and a change from another program. A new connect shows these.

**Acceptance criteria (`unit.changesObjects.test.ts`):**
- `select * into copy from t` on SQL Server → a change; `insert into t select * from u` → no change
- `select 'create table t(id int)' -- drop table t` → no change

### BASED-EXPLORER-FILTER: Filter the object explorer by name
**Applies to:** based (ui)
**Test category:** unit (the match) + manual + e2e (`explorer.e2e.ts`)

A field above the tree keeps only the objects whose `schema.name` has every typed word. While it has text,
groups without a match are hidden and collapsed groups show their matches. Enter opens the first match, ↓ moves
into the tree, and Esc clears the field. A new connection starts with an empty field. The schema filter still applies.
A group of BASED-EXPLORER-CATALOG takes part only after its list was read.

**Acceptance criteria:**
- "sales order" keeps `sales.OrderLines`, in any case and word order
- `[`, `%`, and other special characters are plain text
- "Script as" applies only to rows that are visible

**Verification procedure:** collapse Tables → type part of a table name → the table shows, with the count of
matches → ↓ then Enter opens it → Esc in the field brings back the collapsed group.

### BASED-GO-TO-OBJECT: Go to an object by name
**Applies to:** based (ui)
**Test category:** unit (the order) + manual

Ctrl+P (⌘P on macOS) opens a dialog that finds any table, view, procedure, or function of the current database,
also one that the schema filter hides. It shows at most 50 objects, best match first: the exact name, names that start with
the text, a schema that starts with it, words that start with it, other places, then the first letters of the
words. Enter opens the object with the action of `BASED-EXPLORER-ACTION`.

**Acceptance criteria:**
- "orders" puts `Orders` before `PreOrders`; "sales.ord" finds `sales.Orders`; "uog" finds `usp_order_get`

**Verification procedure:** in the editor (also in vim mode), press Ctrl+P → type → ↓ and Enter open the
second match, and the editor text does not change. Without a connection, Ctrl+P does nothing.

### BASED-EXPLORER-CATALOG: Indexes, triggers, sequences, synonyms, and types
**Applies to:** based (core, ui)
**Test category:** integration + manual + e2e (`explorer.e2e.ts`)

Below the four groups, the explorer has one group for each further kind of object that the engine knows:

| Engine | Groups |
|---|---|
| SQL Server | Indexes, Triggers, Sequences, Synonyms, Types |
| PostgreSQL | Indexes, Triggers, Sequences, Types |
| MariaDB | Indexes, Triggers, Sequences |
| MySQL, SQLite | Indexes, Triggers |
| Snowflake | Sequences |

- These groups start closed. based reads a group when the user opens it, so a connect takes no extra time. A group
  that is closed and opened again reads its list again.
- A row shows its table, or a short detail such as `enum`. Double-click opens its CREATE script in a new query tab.
  The menu has create, drop, and drop and create. Nothing runs by itself.
- Not in the list: an index that a primary key or a unique constraint made, a sequence of an identity column, and
  objects of a PostgreSQL extension. The table's Details and script have the keys.
- An object that based cannot script gives an error that says why: a CLR type, an XML or spatial index, an encrypted
  trigger.

**Acceptance criteria:** (on each engine)
- Script an object, run its DROP, run its CREATE, script it again → the same text, and the list is as before
- An index with a filter, an expression, a prefix length, or included columns keeps them
- A kind that the engine does not have → 400

**Verification procedure:**
1. Connect to SQLite → Tables and Views are open, Indexes and Triggers are closed and have no count
2. Open Indexes → a count and rows; double-click one → a new tab with `CREATE INDEX`
3. Ctrl-click two indexes → right-click → **Script as drop and create** → one tab with both

### BASED-SESSION-MONITOR: Sessions, blocks, and locks
**Applies to:** based (core, ui)
**Test category:** integration + manual + e2e (`servers.e2e.ts`)

On SQL Server, PostgreSQL, MySQL, and MariaDB, **Sessions** in the status bar opens a tab with the sessions of the
server. There is one such tab for each window.

- Each row has the id, state, time in this state, user, program, host, database, and statement. Sessions that block
  others come first, then those that wait. Idle sessions are hidden until the user asks for them.
- A click on a row shows the full statement and the locks that the session holds or waits for. MariaDB lists only the
  locks that take part in a wait.
- The list reads again every 5 seconds. The user can choose another interval, or none. It stops while the tab or the
  window is not visible, and after an error.
- **Cancel statement…** stops the statement (PostgreSQL, MySQL, MariaDB). **End session…** closes the connection, and
  the server rolls back its open transaction. Each asks first and shows the user, program, host, and statement.
- A server can give an old id to a new session. On SQL Server and PostgreSQL, based therefore also compares the login
  time, and refuses when it differs.
- The monitor's own query is not in the list. An account that cannot see everything gets a note or the server's error.
- The agent has no tool that ends a session.

**Acceptance criteria:** (on each of the four servers)
- Session A holds a row lock and B waits → B has `blockedBy: [A]`, and A is idle in transaction
- The locks of B include one that is not granted
- Cancel B → its statement fails and its session still works
- End A with another login time → refused, and A lives; with the right one → B gets the lock
- A PostgreSQL account without `pg_read_all_stats` → other sessions show as `unknown`, with a note

**Verification procedure:**
1. In one tab run `BEGIN; UPDATE …` and do not commit; in a second tab update the same row
2. **Sessions** → the first session is red and "blocks 1 session", the second is "blocked by" the first
3. Open the first row → its locks; **End session…** → the dialog says that the transaction rolls back, and the focus is
   on **Keep it**; confirm → the second tab's update completes

### BASED-UI-SCRIPT-AS: Explorer multi-select + Script as
**Applies to:** based (ui)
**Test category:** manual

Explorer rows support multi-select: plain click selects one, ctrl-click toggles, shift-click
selects the visible range from the anchor **within the same group** — the selection is always
type-homogeneous (clicking into another group resets it), which keeps the action menu coherent.
Right-click opens a context menu (TabContextMenu-pattern popover; right-clicking outside the
selection first selects that row alone): single-selection Open actions (Details / Data / SQL per
capability for tables/views; Details for routines) and, gated on `capabilities.script`, the
"Script as" set from BASED-TABLE-DETAILS-UI applied to **all** selected objects — one
`POST /api/session/script` call, one new query tab (`Script: schema.name` / `Script: N objects`),
in selection order (`GO` between them on SQL Server); per-object failures surface via the banner.

**Verification procedure:**
1. Ctrl-click three tables → right-click → "Script as create" → one query tab with all three
   CREATEs GO-separated; the banner stays quiet
2. Shift-click a range within Views → the range is selected; clicking a procedure resets the
   selection to just it
3. Right-click an unselected row → the selection becomes that row; its menu shows Open actions
4. On a LanceDB connection the menu shows only Open actions (no Script section)

### BASED-EXPLORER-ACTION: Configurable double-click action
**Applies to:** based (ui + core settings)
**Test category:** manual (settings persistence rides the BASED-SETTINGS integration round-trip)

`AppSettings` gains `explorerTableAction` (`details | data | sql | script-create`, default
`details`) and `explorerRoutineAction` (`details | script-create`) — edited via two selects in the
settings General tab ("Double-click opens"). The explorer's double-click dispatches accordingly:
table/view actions open the table tab at that sub-view (`openTableTab` gains an initial-view
param; `sql` also triggers the autorun SQL view); `script-create` scripts the object into a query
tab. Engines lacking the needed capability degrade to `details`.

**Verification procedure:**
1. Settings → General → set tables to "Data" → double-click a table → opens on the Data sub-view;
   restart → the setting persists
2. Set tables to "Script as create" → double-click → a script tab opens instead of a table tab
3. Set routines to "Script as create" → double-click a procedure → its CREATE opens in a query tab
4. On a LanceDB connection double-click always opens Details regardless of the setting

### BASED-UI-TABS: SQL tabs
**Applies to:** based (ui)
**Test category:** manual + e2e (`export.e2e.ts`, `query.e2e.ts`, `workspace.e2e.ts`)

Connection-scoped multi-tabs; auto-persisted across restarts; the strip is a `tablist` with one tab stop (←/→/Home/End switch tabs, Delete closes the focused tab, Shift+F10 opens its menu; clicking a tab focuses its editor, keyboard switching keeps focus on the tab); a dirty mark (•) on query tabs with unsaved text and on table tabs with pending grid changes (BASED-TABLE-EDIT-RETAIN); explicit Save/Save-As to `.sql` (Ctrl+S; Ctrl+Shift+S / toolbar "Save As…" always re-dialogs, plain Ctrl+S on a file-backed tab overwrites in place); F5 runs the selection or the whole tab, Ctrl+Enter the selection or the statement at the cursor (BASED-RUN-SCOPE); closed tabs come back with Ctrl+Shift+T or the tab menu's "Reopen Closed Tab" (BASED-TAB-REOPEN); Cancel toolbar button + Ctrl+Break while running; each tab = three vertically stacked, independently resizable panes (editor → results → output), output collapsible.

After a run that returns results, the editor pane shrinks to its text (at least 6 lines, at most 45% of the tab) until the user drags the editor/results divider on that tab; from then on that tab keeps the user's split (a per-tab flag in localStorage, with the layout saved as before). Only the tablist scrolls, and it snaps to tab edges, so no tab rests half cut at the left. "+", the All tabs menu (shown only while the tabs overflow), and the plan/stats toggles stay at the right edge. The active tab scrolls into view, also on keyboard switching. Each tab's close button is a sibling of its `role="tab"` element, so the tab's accessible name is its title only. Tabs with the same title show a display-only " (2)", " (3)" suffix (BASED-TAB-TITLE-DEDUPE). The statistics toggle's tooltip names `STATISTICS TIME, IO` only on SQL Server.

**Verification procedure:**
1. Open 2 tabs, type SQL, close app, reopen → both tabs restored with content
2. Ctrl+S → native save dialog → `.sql` written; tab title shows file name
3. On that file-backed tab: edit → Ctrl+S overwrites with no dialog; Ctrl+Shift+S (or "Save As…") → dialog seeded with the current file name → saves to the new path and re-titles the tab
4. F5 runs; run `WAITFOR DELAY '00:00:30'` → Cancel button (and Ctrl+Break) stops it with "cancelled" in Output
5. Drag both pane dividers; collapse/expand Output
6. Open 15 tabs at 1024px → "+", the All tabs menu, and the toggles stay visible; All tabs activates a tab and scrolls it into view; a screen reader names each tab by its title, with "Close <title>" on its close button

### BASED-TYPE-NAMES: Plain words beside engine type names
**Applies to:** based (ui)
**Test category:** unit (`unit.typeNames.test.ts`)

The Details view shows a plain word after Arrow-style column types (`Utf8 · text`, `Float64 · number`)
via `plainTypeName` (`ui/src/lib/typeNames.ts`), and on search-capable engines names index kinds as
people say them (`plainIndexType`: `fts` → "full-text"). The index row counts read "Rows indexed" /
"Rows not indexed". Types that already read plainly, vectors, and SQL Server types get no extra word.

**Acceptance criteria:**
- Utf8, LargeUtf8 → text; Int64, UInt8 → integer; Float64, Float32 → number; Boolean → true/false; Date32 → date; Timestamp(…) → date and time; Binary → bytes
- date, string, `vector[8] float32`, nvarchar, int → none
- fts, INVERTED → full-text; BTREE → sorted (btree); IVF_PQ → vector (IVF_PQ); other kinds unchanged

### BASED-UI-NARROW-LAYOUT: The work column keeps room on a laptop
**Applies to:** based (ui)
**Test category:** unit (`unit.railFit.test.ts`) + manual

The column between the rails keeps at least 520px. `railFit` (`ui/src/lib/railFit.ts`) gives each
rail a width for the window, in this order, until the work column fits:
1. Capi shrinks toward its 280px minimum.
2. The explorer shrinks toward its 220px minimum.
3. The explorer collapses to a 36px strip ("Explorer", an expand button); Capi takes back the room.
4. Capi collapses to its 36px strip.

Below 1200px, an open Capi collapses the explorer first (step 3 comes before steps 1–2), unless the user expanded the explorer after opening Capi. Saved widths do not change, so a wider window gives them back. The rail the user expands while
narrow wins: an expanded explorer makes Capi collapse first; an expanded Capi stays open even
when the work column then gets less than 520px. Ctrl+J and Capi's own buttons use the same rule
(an open Capi that was squeezed shut expands; it does not close). The explorer header has a
collapse button; a hand-collapsed explorer stays collapsed at any width, and the choice persists
in localStorage. Table tabs put the table name first and the Details/Data/SQL/Embeddings tabs
under it; the name truncates instead of wrapping.

**Acceptance criteria:**
- 1440px, saved 280 / 384, Capi open → 280 / 384
- 1250px, saved 460 / 384 → explorer 450, Capi 280 (work column 520)
- 1024px, Capi open → explorer collapsed, Capi 384
- 1100px, explorer expanded by the user → explorer 280, Capi 300
- 900px → explorer collapsed (36), Capi 344
- 760px → both collapsed
- 1024px, Capi closed → explorer 280
- 900px, explorer expanded by the user → explorer 280, Capi collapsed
- 760px, Capi expanded by the user → explorer collapsed, Capi 280
- A hand-collapsed explorer stays collapsed at 1440px

**Verification procedure:** at 1100×768 open Capi → the explorer collapses to its strip and Capi keeps its width; at 1024×768 open a LanceDB table's Data tab → the browse toolbar is one row; at 900px the explorer is a strip and Fit columns /
Copy / Export sit in the ⋯ menu; expand the explorer → Capi collapses; widen to 1440px → both rails
return to their saved widths.

### BASED-RUN-SCOPE: What a run sends
**Applies to:** based (ui)
**Test category:** unit + manual

A run sends the editor selection when one exists. With no selection, F5 and the toolbar Run send
the whole tab, and Ctrl+Enter sends the statement at the cursor. `statementAt(sql, offset)`
(`@based/sql`) splits by the rules of the connection's dialect (BASED-SQL-LEX): at depth-0 `;` and,
on SQL Server, at `GO` lines. Strings, quoted names, comments, parentheses, and `BEGIN`/`CASE … END`
blocks do not split (`BEGIN TRAN` opens no block).
A cursor just past a `;`, or in spaces after it on the same line, belongs to that statement; a
cursor on a blank stretch belongs to the next statement, or the previous one at the end of the
text. When the statement is the whole text, the run is a whole-tab run. The text that ran flashes
briefly (no animation under reduced motion). The tab's auto-name (`BASED-TAB-AUTONAME-APPLY`) uses
the text that ran.

**Acceptance criteria (unit — `unit.sqlText.test.ts`):**
- Three `;`-terminated statements on three lines, cursor (`|`) in the second → `SELECT 2;`
- `SELECT 1;|` and `SELECT 1;   |` (then a newline and another statement) → `SELECT 1;`
- `GO` lines (any case, optional trailing `--` comment, CRLF) separate statements
- `;` inside `'…'`, `[…]`, comments, and `( … )` does not split
- A `CREATE PROCEDURE … BEGIN … END;` with inner `;` stays whole; `BEGIN TRAN;` does not open a block
- A blank line between statements → the next one; trailing blank lines → the last one
- Comment-only text → no statement

**Verification procedure (manual):**
1. Type three statements separated by `;` → put the cursor in the second → Ctrl+Enter → only the
   second runs and flashes
2. Select part of a statement → F5 → only the selection runs
3. No selection → F5 → the whole tab runs

### BASED-TAB-REOPEN: Reopen closed tabs
**Applies to:** based (ui)
**Test category:** unit + manual + e2e (`workspace.e2e.ts`)

Each close action (one tab, Close Others/Left/Right/All, Ctrl+W, middle-click) pushes one batch of
closed-tab snapshots onto an in-session stack kept per connection, capped at 20 batches (the
oldest is dropped). Query snapshots keep title, text, file path, dirty flag, and the Capi mark;
object tabs keep what identifies them, and a table tab with pending grid changes keeps them
(BASED-TABLE-EDIT-RETAIN). Ctrl+Shift+T, or "Reopen Closed Tab" on the tab context
menu, restores the newest batch whole. Results are not kept. The stack does not survive restart.

**Acceptance criteria (unit — `unit.closedTabs.test.ts`):**
- Push `["a"]`, push `["b","c","d"]` → pop gives `["b","c","d"]`, then `["a"]`, then nothing
- An empty batch adds nothing
- Past the cap, the oldest batch is dropped

**Verification procedure (manual):** open four tabs with text → Close All Tabs → Ctrl+Shift+T →
all four come back with their text; close one table tab → Reopen Closed Tab → it reopens on the
same view.

### BASED-TAB-CLOSE-CONFIRM: Opt-in unsaved-changes confirmation
**Applies to:** based (ui)
**Test category:** manual

Setting `confirmCloseUnsaved` (Settings → General → "Ask before closing tabs with unsaved
changes"), **off by default**. When on, a close action that includes query tabs with unsaved,
non-empty text, or table tabs with pending grid changes, asks once, listing those tabs; Cancel
keeps every tab. When off, tabs close at once
and `BASED-TAB-REOPEN` is the safety net.

**Verification procedure:** with the setting off, close a dirty tab → it closes with no question;
turn the setting on → Close All with two dirty tabs → one dialog lists both → Cancel keeps them →
repeat and confirm → they close and Ctrl+Shift+T restores them.

### BASED-TAB-AUTONAME-DERIVE: Derive tab title from SQL text
**Applies to:** based (ui)
**Test category:** unit

A pure function `deriveTabTitle(sql)` (`ui/src/lib/deriveTabTitle.ts`) shall map SQL text to a deterministic tab title: `"{verb} {object}"` for the first statement (verb lowercased; object = last dotted segment of the target's name, brackets stripped), `"{verb}"` when no object is found, or `null` when the text has no leading keyword (empty / comments only). Derivation reads the tokens of BASED-SQL-LEX rather than parsing an AST — deliberately, so it never fails on valid SQL an AST parser can't handle.

**Acceptance criteria:**
- `SELECT c.Name FROM dbo.Customers c JOIN Orders o ON …` → `select Customers` (first depth-0 `FROM`; a `FROM` inside a subquery in the select list is ignored)
- `WITH cte AS (SELECT … FROM A) SELECT * FROM cte JOIN B …` → `select cte` (CTE list skipped paren-aware; main verb wins, including CTE-prefixed DML)
- `INSERT INTO [dbo].[AuditLog] (…) VALUES (…)` → `insert AuditLog`; `UPDATE TOP (100) Users SET …` → `update Users`; `DELETE FROM #tmp …` → `delete #tmp`
- `EXEC dbo.usp_RebuildIndexes @db = 'x'` → `exec usp_RebuildIndexes` (a `@ret =` assignment is skipped)
- DDL skips object-type keywords: `CREATE TABLE dbo.OrdersArchive (…)` → `create OrdersArchive`; `DROP TABLE IF EXISTS Foo` → `drop Foo`; `TRUNCATE TABLE Foo` → `truncate Foo`; `BACKUP DATABASE x TO …` → `backup x`
- `SELECT 1` → `select`; `''` / whitespace / comment-only → `null`
- Keywords inside string literals or comments never influence the result
- A multi-statement batch is named from the first statement only (depth-0 `;` or `GO` ends it)
- Keyword matching is case-insensitive; identifier case is preserved

### BASED-TAB-AUTONAME-APPLY: Apply derived title on first successful run
**Applies to:** based (ui)
**Test category:** manual

When a query run completes with status `ok` and the tab's title still matches the default `Query N` pattern and the tab is not file-backed, the title shall be replaced by `deriveTabTitle(<the SQL that was executed>)` when non-null. This fires at most once per tab: after the rename the title no longer matches the default pattern, so later runs never rename. Errored/cancelled runs, file-backed tabs, and manually renamed tabs are never renamed. Duplicate titles across tabs are allowed (tabs are keyed by id); the strip tells them apart with a display-only suffix (BASED-TAB-TITLE-DEDUPE). Titles are deliberately sticky: a title that changes under the user confuses them.

**Verification procedure:**
1. New query tab (`Query N`), run `SELECT * FROM dbo.Customers` → tab title becomes `select Customers`
2. Change the SQL to `DELETE FROM Orders` and rerun → title stays `select Customers` (named once)
3. Open a `.sql` file and run it → tab keeps the file name
4. New tab, run invalid SQL (error) → title stays `Query N`; fix the SQL and rerun → now renamed

### BASED-TAB-TITLE-DEDUPE: Tabs with the same title are told apart
**Applies to:** based (ui)
**Test category:** unit (`unit.tabTitleDedupe.test.ts`)

`dedupeTitles(tabs)` (`ui/src/lib/dedupeTitles.ts`) maps each visible tab to its display title. The first tab with a title keeps it; later tabs with the same title get " (2)", " (3)" in tab order. The stored title never changes, and the numbers follow the current tab order.

**Acceptance criteria:**
- Unique titles are unchanged
- `select plain`, `docs`, `select plain`, `select plain` → `select plain`, `docs`, `select plain (2)`, `select plain (3)`
- After the first duplicate closes, the remaining two read `select plain` and `select plain (2)`

### BASED-UI-RESULTS: Results pane
**Applies to:** based (ui)
**Test category:** manual + e2e (`query.e2e.ts`)

At the far left of the results toolbar, Grid/Text (and Plan, when a plan was captured — see BASED-UI-EXEC-PLAN) render as real tabs matching the document tab bar's visual language (border dividers, brass inset-shadow active indicator), not a filled pill. The run's slots (BASED-QUERY-BATCH-FAILURE) follow as a second `Tabs` list ("Result sets"), shown only when there are 2 or more slots: one tab per result set labelled "1 · 40 rows", plus error and skipped slots. Counts say "1 row", never "1 rows". Under 40rem of toolbar width, Fit columns, Copy, and Export fold into one "More actions" (⋯) menu (BASED-UI-NARROW-LAYOUT). A vector column shows `vec[dim]` once, in its header; its cells show only the values. Both grids (query results and the Data tab) use 26px rows and a 30px header, with row numbers in the muted text color at 11px. Text cut at a cell's edge ends with "…" (drawn over the cut; data and copy unchanged). Toolbar: row-count + execution-time stats; Copy cell/row/column/selection; a CSV icon (save via dialog) and an Excel icon (open in Excel), each with a hover tooltip. Row numbers are clickable to multi-select whole rows (shift/ctrl); Copy honors row, column, and range selections. Grid renders NULL, binary, XML, geography safely (placeholder/summary, no crash); truncation notice at the row cap (now the query toolbar's fetch-size input value, not a fixed constant).

**Verification procedure:**
1. Run `SELECT 1 AS a; SELECT 2 AS b GO SELECT 3` → 3 result-set tabs ("1 · 1 row" …); run `SELECT 1` → no result-set tabs
2. Toggle grid/text views (far left of the toolbar, styled as tabs)
3. Run a query with NULL, varbinary, and XML columns → placeholders render
4. Copy a cell-range, click row numbers to select whole rows, and click column headers to select columns → Copy clipboard contents match each selection; click the CSV icon → Save dialog; click the Excel icon → Excel launches with the temp file (no repair prompt, even with control/surrogate chars in the data)
5. Row-cap notice appears once fetched rows exceed the query toolbar's fetch-size value

### BASED-GRID-SORT: Client-side column sort in the query results grid
**Applies to:** based (ui)
**Test category:** unit (`ui/src/gridView.ts` view computation) + manual

The query results grid sorts client-side over the fetched rows (they are fully client-side up to
the row cap — no server round-trip). Clicking a column header cycles ascending → descending → none;
the sorted column's title carries a ` ▲`/` ▼` suffix. Sorting is stable (equal keys keep arrival
order) and type-aware via a pure `computeViewIndex(rows, columns, sort, filters)` in
`ui/src/gridView.ts`: numeric column types compare numerically; temporal values compare by their
SQL-style string form (lexical = chronological); `{$:"vec"/"bin"}` wire objects compare by their
summary text; NULLs sort first ascending / last descending (SQL Server convention). Copy, CSV, and
Excel export are WYSIWYG — they read the sorted/filtered view, not the arrival order. The
truncation banner notes that sort applies to the fetched rows only.

**Acceptance criteria (unit):**
- Numeric column: `[3, 1, NULL, 2]` asc → `[NULL, 1, 2, 3]`; desc → `[3, 2, 1, NULL]`
- Stability: rows with equal keys keep their original relative order
- A `{$:"bin"}`/`{$:"vec"}` cell sorts by its `cellText` summary without throwing

**Manual:** header click cycles the three states with the arrow suffix; Copy/CSV reflect the view.

### BASED-GRID-FILTER: Per-column filters in the query results grid
**Applies to:** based (ui)
**Test category:** unit (filter mini-language) + manual

Each results-grid column header carries a menu (Glide's header menu icon → a DOM popover) with sort
actions and a filter input. The filter mini-language (`compileFilter(colType, expr)` in
`ui/src/gridView.ts`): plain text = case-insensitive contains over the cell's display text; a
leading `=`, `!=`/`<>`, `>`, `>=`, `<`, `<=` = typed compare (numeric on numeric columns or numeric
cells, case-insensitive string otherwise); the literals `NULL` / `NOT NULL` match nullness.
Operator filters never match NULL cells (SQL semantics). While any filter is active a chip row
above the grid shows "N of M rows · Clear filters". Filtering composes with sort (filter first,
then sort) and is WYSIWYG for copy/export (BASED-GRID-SORT).

**Acceptance criteria (unit):**
- `abc` on a text column matches `xABCy` (contains, case-insensitive); does not match NULL
- `= 5` on an int column matches 5, not 50; `> 5` matches 6, not 5, never NULL
- `!= x` matches `y` but not NULL; `NULL` matches only NULL; `NOT NULL` matches everything else
- `computeViewIndex` composes filter-then-sort and returns original row indices

**Manual:** the header menu opens positioned at the header; typing a filter narrows rows live; the
chip row's count is correct and Clear filters restores everything.

### BASED-UI-GRID-COLUMNS: Resizable, auto-fit grid columns with hover tooltip and Data-tab export
**Applies to:** based (ui)
**Test category:** manual

Both the query-results grid (BASED-UI-RESULTS) and the Edit Data grid (BASED-UI-TABLE-EDIT, including read-only LanceDB tables) support: dragging a column border to resize; columns default to a content-fit width (header + currently-loaded cell values, capped so one huge value can't blow out the grid); a "Fit columns" toolbar action resets manually-resized columns back to content-fit; hovering a cell whose text is wider than its column shows a tooltip with the full value. The Edit Data grid additionally gains Copy and CSV/Excel export (previously query-results-only), reflecting any pending in-grid edits.

**Verification procedure:**
1. Run a query returning short and long text columns → columns default to roughly fit content, capped at a max width for very long values
2. Drag a column border → resizes and stays at that width as more rows stream in
3. Hover a cell whose text is cut off → tooltip shows the full value; hover a cell that fits → no tooltip
4. Click "Fit columns" → all columns (including manually-resized ones) snap back to content-fit width
5. Repeat 1-4 in the Edit Data grid (Data tab of an mssql table, and a LanceDB table)
6. Edit a cell in Edit Data, then Copy / export CSV → the edited (uncommitted) value appears, not the stale committed one
7. Open a read-only LanceDB table's Data tab → Copy and CSV/Excel export both work despite the grid being read-only

### BASED-GRID-EXPORT-STANDARD: Standard export/copy action set on every data grid
**Applies to:** based (ui)
**Test category:** manual

Every data grid — the SQL results grid (ResultsPane), the Data tab grid (TableDataGrid), and the
embeddings Selection grid (SelectionGrid) — exposes the same toolbar action set: Fit columns, Copy
(selection-or-all, tab-separated; a `CopyIcon` icon button), and one **Export ▾** menu with Copy as
Markdown (BASED-GRID-COPY-MD), Save as CSV, and Open in Excel; the results grid and the Data tab add
the "All rows" items of BASED-EXPORT-FULL. The results toolbar wraps onto a
second line instead of hiding actions in a narrow pane; only the result-set buttons scroll. The action behavior lives in one shared hook (`useGridExportActions` in
`ui/src/components/GridToolbarActions.tsx`); each host creates a single instance that feeds both
its toolbar buttons and its right-click context menu (BASED-GRID-CONTEXT-MENU), so notices ("Copied",
"Saved …") surface in the toolbar regardless of which surface triggered the action. All toolbar
controls (text and icon buttons) render at the same height.

**Verification procedure:**
1. Lasso a selection in the embeddings view → the Selection tab shows a toolbar with row count +
   Fit columns / Copy / markdown / CSV / Excel; each action works on the lassoed rows
2. The same buttons appear and work in the SQL results toolbar and the Data tab toolbar
3. Visually confirm the Copy icon button and "Export ▾" are the same height as "Fit columns"; Export ▾ opens a menu whose first item has focus, ↑/↓ move, Esc returns focus to the button

### BASED-GRID-COPY-MD: Copy selection as a markdown table
**Applies to:** based (ui)
**Test category:** unit

A "Copy as Markdown" action copies the current selection (falling back to the whole view when
nothing is selected — same slice semantics as Copy, `computeSelectionSlice` in
`ui/src/gridSelectionText.ts`) to the clipboard as a GitHub-flavored markdown table via
`selectionMarkdown`. The table always includes a header row naming the involved columns (markdown
tables require one, even for range copies that TSV-copy without a header). Cell text uses the same
formatting as Copy (NULL renders as `NULL`, vector/binary render their summary); pipes are escaped
as `\|` and embedded newlines become `<br>`.

**Acceptance criteria:**
- Whole grid, columns `a`,`b`: header `| a | b |` + `| --- | --- |` + one line per row
- A 1×1 range copy still yields a 3-line table (header, separator, value)
- Cell `x|y` → `x\|y`; cell `"l1\nl2"` → `l1<br>l2`; NULL cell → `NULL`
- TSV copy behavior is unchanged by the shared-slice refactor (header only for whole-grid and
  column copies; CRLF line joins)

### BASED-GRID-CONTEXT-MENU: Right-click context menu on grid cells and headers
**Applies to:** based (ui)
**Test category:** manual

Right-clicking a cell in any data grid opens a context menu at the mouse position with the shared
action set: Copy, Copy as Markdown, Save as CSV, Open in Excel. Copy actions use the
selection-or-all slice; the file exports are scoped to the current selection when one exists
(falling back to the whole view). Right-clicking a cell outside the current selection first moves
the selection to that cell; right-clicking inside the selection keeps it. Right-clicking a column
header opens the same sort/filter column menu as the header's menu icon (where header interactions
are enabled — the Data tab keeps its pending-edits gate). The menu closes on action, outside click,
or Escape, and clamps to the viewport.

**Verification procedure:**
1. In the SQL results grid, select a 2×2 range, right-click inside it → menu opens, selection kept;
   Copy yields the range, Save as CSV exports just the range
2. Right-click a cell outside the selection → that cell becomes the selection before the menu opens
3. With no selection, right-click → Copy/Save act on the whole view with a header row
4. Right-click a column header → the sort/filter popover opens (results grid and Data tab browse
   mode; gated with pending edits in the Data tab)
5. Repeat 1-3 in the Data tab grid and the embeddings Selection grid

### BASED-FK-NAVIGATION: Follow foreign keys between rows
**Applies to:** based (core, ui)
**Test category:** unit (the link rules) + integration (the keys of one table) + manual + e2e (`tableData.e2e.ts`)

On an engine with `relations`, the cell menu of a table's Data view has links after the shared actions:

- **Go to T row**, when the clicked column belongs to a foreign key.
- **Rows that point here**: each table whose foreign key references this table, with its columns.

A link uses all columns of the key. There is no link when one of its values is NULL, or when the table is in
another MySQL database. The rows open in a new tab beside the source, filtered by the key. A chip shows the
condition, and a click on it shows all rows. A later link to the same table uses that tab again, but never the
source tab or a tab with unsaved edits. The explorer never opens such a tab for a table. The filter survives a restart.

`GET /api/session/table-relations?schema=&table=` returns the foreign keys from and to one table. It returns an
empty list on an engine without `relations`.

**Acceptance criteria:**
- The route returns the same key for the parent table and for the child table
- A key of two columns gives two conditions; a NULL in one of them gives no link

**Verification procedure:** right-click a foreign key cell → "Go to …" opens the one parent row → right-click it
→ choose the child table → its rows show, with the chip → click the chip → all rows show. Double-click the
table in the explorer → a separate tab with all rows opens.

### BASED-UI-EXEC-PLAN: Execution plan & client statistics controls
**Applies to:** based (ui)
**Test category:** manual + e2e (`queryTools.e2e.ts`)

The query toolbar is a size container: below about 36rem of toolbar width, Open…, Save, and Save As… fold into one "More file actions" (⋯) menu and the file path hides; Run, Rows, and Output always stay visible, and no button label wraps. Beside Run in the query toolbar: a compact "Rows" fetch-size number input (max rows to fetch per run — reuses the app's existing `rowPageSize` setting, default 500, persisted; this is now the *only* place that setting is edited, replacing the page-size `<select>` formerly in the Table Data view). Far right of the document tab bar (`TabStrip`): two checkable icon toggles — **Execution Plan** (captures the actual plan, with runtime stats, on the next run) and **Client Statistics** (captures `STATISTICS TIME, IO` output on the next run) — each with a hover tooltip, styled with the tab bar's active-tab look (brass inset-shadow) when checked. Both toggles are global, not per-tab, and apply to whichever run happens next. When a run captured a plan, a **Plan** tab appears in the results toolbar (BASED-UI-RESULTS) showing an interactive `@xyflow/react` operator-tree diagram: pan (drag), zoom (wheel/pinch), and click a node to open a detail panel (physical/logical operator, estimated vs. actual rows, IO/CPU estimates, subtree cost, object accessed, predicate). A multi-statement run shows a small "Statement 1/2/…" picker above the canvas.

**Verification procedure:**
1. Type a fetch size, tab away or press Enter → value persists across a restart (`GET /api/settings`)
2. Toggle Execution Plan on, run a query against a real table → a "Plan" tab appears next to Grid/Text; toggle off and rerun → Plan tab disappears
3. In the Plan view: drag to pan, scroll/pinch to zoom, click an operator node → detail panel shows its stats; click the canvas background → panel closes
4. Run a batch with 2+ statements with Execution Plan on → a Statement 1/Statement 2 picker appears above the canvas
5. Toggle Client Statistics on, run a query → Output pane shows `SQL Server Execution Times`/`logical reads` text
6. Both toggles on simultaneously → both the Plan tab and the stats messages appear from the same run

### BASED-UI-OUTPUT: Output pane & connection state
**Applies to:** based (ui)
**Test category:** manual

Query errors appear in one place: the results pane and editor squiggles (`BASED-UI-QUERY-ERROR`), not Output. Output holds server messages (PRINT, notices, statistics, "(n rows affected)") and errors that never reached the results pane (the run request itself failed), with their line breaks kept. Output is closed on a new query tab. It opens by itself when the last run left an error line, a message other than "(n rows affected)", or a "(n rows affected)" message with no result set to show. When new lines arrive, the pane scrolls to the first new line, so a long entry shows from its start. The Output control is a quiet toggle button (`aria-pressed`, neutral fill when pressed); while closed it shows the message count. The pane has no inner heading, because its tab names it, and no run-status header, because the status bar shows the last run. When the last run failed and Output has no lines, it says "No server messages. Errors are in Results." A dropped connection or expired token shows a visible "reconnecting…" state (status strip), never a silent hang.

**Verification procedure:**
1. Open a new query tab → Output is closed; run `SELECT FROM` → the error shows in the results pane, Output stays closed and gets no error line
2. On SQL Server, run `PRINT 'hi'` → Output opens with "hi"; run `SELECT 1/0` → divide-by-zero message in the results pane
3. Run `UPDATE … ` with no result set → Output opens with "(n rows affected)"; run a `SELECT` → Output does not open
4. Leave the app idle past token expiry (~1 h) then run a query → status shows reconnecting, query then succeeds

### BASED-UI-ERROR-BOUNDARY: A render error replaces one region, never the whole window
**Applies to:** based (ui)
**Test category:** manual

Three React error boundaries (`ui/src/components/ErrorBoundary.tsx`) catch render errors:
- **Table view:** a failed Details/Data/SQL/Embeddings view shows "The <view> view failed to draw.", the error (headline + Full error), and "Switch to Data". The failed view is saved as Data, so a restart never reopens into it.
- **Tab:** a failed tab body shows "This tab failed to draw." with a Close tab button. The rails and the tab strip stay usable.
- **Root:** the last resort shows "based hit an error." with Reload window.

A boundary clears when its key changes (another tab, another view).

**Verification procedure:**
1. In devtools, set a table tab's grid page to an invalid value (`patchTableGrid(id, { page: { columns: 5 } })`) → the Data view shows the fallback; the tab strip and rails still work; "Details" then "Data" with a reset page draws rows again
2. Restart after a view failure → the tab opens on Data
3. Open Embeddings in a window with no WebGL (`--disable-webgl`) → the WebGL message, no fallback and no white screen (BASED-EMBED-UI)

### BASED-UI-QUERY-ERROR: A failed run says why where the results would be
**Applies to:** based (ui, core)
**Test category:** manual (batch-line mapping: unit; DuckDB line mapping: BASED-QUERY-ERROR-LINE) + e2e (`query.e2e.ts`)

A failed run shows its errors in the results pane, never only in Output: alone when nothing else
ran, or as an error slot among the result sets (BASED-QUERY-BATCH-FAILURE). The error uses the
shared error look (`BASED-ERROR-HEADLINE`): the headline, with the full text behind
"Full error". An error with a line has a "Line N · go to line" button that puts the editor cursor
on that line. When the error has a line, the editor marks it with an error squiggle whose hover
shows the message: on the word the engine points at when it gives a column (DuckDB's `^` caret,
BASED-QUERY-ERROR-LINE), else on the whole line. The next run clears the marks. SQL Server reports
lines relative to the GO batch, so core adds `textLine` — the line in the submitted text, from
`splitBatchesWithLines` — and the UI adds the line where the run's text started in the editor
(`BASED-RUN-SCOPE`). Query errors are not repeated in Output (BASED-UI-OUTPUT).
LanceDB SQL (DuckDB) and Snowflake also send `textLine` (BASED-QUERY-ERROR-LINE), so their errors
get the same marks. Capi's view of a query tab (`get_tab`) reads these errors with their statement
or batch and line.

**Acceptance criteria (unit — `unit.batch.test.ts`):** `splitBatchesWithLines` returns each trimmed
batch with the 1-based line of its first non-blank line in the submitted text.

**Verification procedure:**
1. Run `SELECT * FROM no_such_table` → the results pane shows the error text, not "No results"
2. On SQL Server, run three lines, then `GO`, then a line with `SELECT FROM` → the squiggle is on
   the `SELECT FROM` line; hover shows the message; run again after a fix → the squiggle is gone
3. Select only that bad line and press F5 → the squiggle lands on the same editor line
4. On LanceDB, run `select 1;` / `select 2;` / `selec 3 fom t;` on three lines → squiggle under `selec`
   on line 3, the headline in the results pane, and "Line 3 · go to line" moves the cursor there

### BASED-QUERY-BATCH-FAILURE: A run that fails partway looks failed
**Applies to:** based (ui, core)
**Test category:** unit (`unit.resultSlots.test.ts`) + integration (`integration.lanceSql.test.ts`)

A run's results are an ordered list of slots: one per result set, one per failure at the position
where it happened, and one "N skipped" slot when the engine stopped the script. Core tells the UI
where an error happened: the LanceDB SQL bridge sends `statement` and `statementCount` (DuckDB
stops at the first failed statement); SQL Server sends `batch` when the text has more than one GO
batch (later batches still run, so nothing is skipped). `resultSlots(resultSets, errors)`
(`ui/src/lib/resultSlots.ts`) builds the list; repeated messages for one failure share one slot.
When the run ends with an error, the first error slot is selected. While any result set exists
next to an error, the results header shows `batchNote(errors)` in the error color. The skipped slot
says how many statements did not run and which statement stopped them.

**Acceptance criteria:**
- Two clean result sets of 40 and 1 rows → "1 · 40 rows", "2 · 1 row"
- One result set, then a failure at statement 2 of 3 → "1 · 1 row", "Statement 2 failed", "1 skipped"
- A failure at statement 1 of 4 before any result set → "Statement 1 failed", "3 skipped"
- A SQL Server batch-2 error between two result sets → "1 · 2 rows", "Batch 2 failed", "2 · 5 rows"
- Two messages with the same position and label → one slot holding both
- An error with no position → "Error"
- `batchNote`: a stopped script → "Stopped at statement 2 of 3"; one unplaced failure → "Finished with
  an error"; two → "Finished with 2 errors"; none → null
- On LanceDB, `SELECT 1 AS a;` / `-- note` / `SELECT id,` / `  bogus FROM docs;` / `SELECT 3` →
  one result set, then an error with statement 2 of 3, text line 4, column 3

**Verification procedure:** on LanceDB, run `select 1 as a;` / `select bogus from plain;` / `select 3;`
→ tabs "1 · 1 row", "Statement 2 failed" (selected), "1 skipped"; the header reads "Stopped at
statement 2 of 3"; the squiggle is under `bogus`; Output stays closed.

### BASED-QUERY-ERROR-LINE: Query errors carry a text line
**Applies to:** based (core)
**Test category:** unit (`unit.queryErrorLine.test.ts`) + e2e (`servers.e2e.ts`)

`duckErrorPosition(message)` (`core/src/db/errorLine.ts`) reads DuckDB's `LINE n:` suffix and the `^` caret under it; n counts lines of the whole submitted script. The column is the caret's place in that line, or null when DuckDB cut the line short (`...`). Parser errors (raised while the script is split) carry the true column. Errors raised when one statement runs (binder, catalog) carry a caret shifted right by the statement's offset in the script, so the bridge subtracts `statementStarts(script)[i].offset` (the character just after the `;` that ended the statement before); a result below 1 sends no column. When an error has no `LINE n:`, the bridge uses the failed statement's first line from `statementStarts`, but only when that count matches DuckDB's statement count. Otherwise it sends no `textLine`; the error still shows, with no mark. Snowflake runs the editor text as one statement, so its error `line` is already the text line. SQL Server counts lines from the start of its batch, so the `SET` options that based adds stay on the first line of the batch.

**Acceptance criteria:**
- `…Parser Error: syntax error at or near "selec"\n\nLINE 4: selec 3 fom t;` → 4
- A message with no `LINE n:` → null
- `statementStartLines("select 1;\n\n-- note\nselect 2\nfrom t;\nselect\n  3;")` → `[1, 4, 6]`
- A `;` inside a string or a comment does not split; empty statements are dropped
- A parser caret under `selec` in `LINE 2:     selec 3 fom t;` → line 2, column 5
- A cut line (`LINE 1: ...,x,x, from;`) → its line, no column
- SQL Server: an error on line 4, in the second `GO` batch → 4, also with plan or statistics capture on (`integration.mssql.test.ts`)

### BASED-UI-TABLE-TAB-ERROR: An unreadable table tab says so
**Applies to:** based (ui)
**Test category:** manual

When a table or view tab cannot load its columns (dropped, renamed, no permission — typical after
restore), the tab shows "Couldn't open {name}", the error headline (BASED-ERROR-HEADLINE, with
the full text behind a "Full error" disclosure), a short list of likely causes, and **Close tab** /
**Refresh objects**, instead of an empty pane.

**Verification procedure:** open a table, drop or rename it outside based, restart, select the
restored tab → the error state shows; Close tab closes it.


### BASED-ERROR-HEADLINE: Driver errors lead with one readable line
**Applies to:** based (ui)
**Test category:** unit + manual

`errorHeadline(full)` (`ui/src/lib/errorText.ts`) keeps the text before the first line break or
"Caused by:", and drops a trailing Rust source location (`…/file.rs:123:45`). The shared
`ErrorDetail` shows that headline and, when it differs from the full text, a "Full error"
disclosure. It is used by the table-tab error state and by the Data view's load, search, and commit
errors.

**Acceptance criteria (`unit.errorHeadline.test.ts`):**
- A one-line error is unchanged
- A multi-line error keeps its first line
- A LanceDB chain with a source location and "Caused by:" keeps only the readable first clause
- Text that is blank before its first break falls back to the whole text, trimmed

**Verification procedure (manual):** run a text search on a LanceDB table with no full-text index
through the API (the UI disables the mode) or force any search error → the Data view shows one
line, and "Full error" opens the driver text.

### BASED-UI-SESSION-RESUME: Auto-resume a lost server session
**Applies to:** based (ui), based (core)
**Test category:** manual + e2e (`workspace.e2e.ts`)
**External tests:** specs/based/tests/integration.server.test.ts (the 409 `session-lost` signal — `integration`)

The based server keeps each window's session (active connection, adapter, tabs context) in memory; a server restart or crash wipes it while the browser tab stays open. The UI shall detect this and automatically re-establish the session (re-`connect()` to the same connection/database) with bounded exponential backoff, showing "reconnecting…" in the status strip, with open tabs/schema-filter/active-tab preserved throughout. Detection has two independent triggers, so resume fires whether or not the window is actively making requests when the server comes back:

- **Push:** a `connection-status` SSE snapshot for a different/blank session arriving while the window still believes it's connected. A (re)connecting SSE client always receives such a snapshot up front, so a bare restart (which emits no other event) still trips this.
- **Pull:** any session-scoped API request whose session is gone server-side returns **409 with body `{ error: "session-lost" }`** (distinct from a generic 500 and from the agent endpoint's "connect first" 409). The API client drives the same resume and, once reconnected, transparently retries the original request — so an in-flight action that raced the restart heals instead of surfacing "Not connected".

Concurrent triggers collapse to a single in-flight resume attempt. If the backoff cap is exhausted the status settles on "disconnected" with a clear banner, and a **Reconnect** button appears in the status strip to retry on demand; the button never appears before a connection has actually been established (no connection picked yet).

**Acceptance criteria (pull signal, integration-tested):**
- A session-scoped request (e.g. `GET /api/session/objects`) for a sid with no live adapter responds `409` with `{ error: "session-lost" }`.

**Verification procedure:**
1. Connect, open a few tabs. Kill and restart the based server process; take no further action. Within the backoff window, status strip shows "reconnecting…" then "connected" again with no manual action — tabs/schema filter/active tab unchanged (push trigger via the SSE reconnect snapshot).
2. Connect, then restart the server and immediately run a query or open a table. The action succeeds after a brief reconnect rather than erroring with "Not connected" (pull trigger + retry).
3. Same as (1) but leave the server down past the backoff cap → status settles on "disconnected" with a banner, and a Reconnect button appears in the status strip.
4. Bring the server back up, click Reconnect → status returns to "connected", tabs preserved.
5. Fresh boot with no connection ever made → Reconnect button never appears.

### BASED-SAVED-QUERIES: Saved queries
**Applies to:** based (core, ui)
**Test category:** integration + manual + e2e (`queryTools.e2e.ts`)

A saved query is a name, its SQL, and a scope: one connection or all connections. They live in based's own database on
this computer.

- The left rail has a **Saved** tab with a search over names and SQL. A click opens the query in a new tab with
  its name; **Insert** puts it at the cursor. It does not run by itself.
- `+` in the tab, or **Save Query…** in the editor's menu, saves the selection, or the whole tab when nothing is selected.
- The editor's completion offers saved queries by name, after the names of the database, and inserts the SQL.
- When a connection is deleted, its saved queries stay and become visible for all connections.

**Acceptance criteria:**
- A query for connection A shows for A and not for B; one for all connections shows for both, sorted by name
- An edit can change the name, the SQL, and the scope
- An empty name or empty SQL → an error, and nothing is saved
- Delete connection A → its queries show for B

**Verification procedure:**
1. Select one of two statements, right-click → **Save Query…** → the dialog has the selected text; save it as "ann"
2. Type `ann` in the editor → the completion list has it with "saved query"; Enter inserts the SQL
3. Open the **Saved** tab, search for a word of the SQL, click the row → a new tab with the name "ann"

### BASED-HISTORY-UI: Query history panel
**Applies to:** based (ui)
**Test category:** manual

The left rail's lower pane hosts a segmented **Objects | History** toggle (choice persisted in
localStorage). History replaces the object explorer with a panel of two sub-tabs — **Queries**
(BASED-HISTORY, `GET /api/history`) and **Agent** (BASED-AGENT-AUDIT, `GET /api/agent/audit`) —
scoped to the active connection, most-recent-first, fetched on open, again shortly after any query
tab's run finishes, and with a manual refresh button.
Each row shows a status dot (ok / error / cancelled), the first SQL line (mono, truncated), and
a second line: the status as a word (so color is never the only cue), "N statements · failed at K"
for a run of more than one statement, relative time · duration · database. A search box filters client-side (substring over the SQL);
status chips filter by outcome. Clicking a row expands it inline: full SQL, error text if any, and
actions — **Insert** (into the active query tab via the existing `insertSqlIntoEditor`), **Open in
new tab** (a fresh query tab with the SQL, not auto-run), **Copy**. The Agent sub-tab is read-only
(kind read/mutation + approved badges; Copy only — never a re-run affordance, which would bypass
the mutation gate).

**Verification procedure:**
1. Run a few queries (one failing) → History → Queries lists them newest-first with correct status
   dots; the failed row expands to show the error text
2. Search narrows the list; a status chip shows only matching rows
3. Insert appends the SQL to the active editor; Open in new tab creates a tab without running it;
   Copy puts the SQL on the clipboard
4. Ask Capi something that runs a read → Agent sub-tab lists it with kind "read"; no run affordance
5. Switch connections → the panel shows only the new connection's history; toggle back to Objects →
   explorer unchanged; the Objects/History choice survives an app restart

### BASED-CHAT-UI: Ask Capi panel
**Applies to:** based (ui)
**Test category:** manual + e2e (`agent.e2e.ts`)

The right rail hosts the AG-UI chat (`useAgent`/`AgentProvider`), Streamdown-rendered assistant markdown with Shiki SQL highlighting; each SQL block offers **Insert into editor** and **Run** (or **Open** for SQL that is not read-only — `BASED-CHAT-SQL-RUN-GATE`), labeled with the block's leading `--` purpose comment plus its first SQL line (falling back to "sql N" when no comment is present — see `BASED-CHAT-SQL-LABELS`); `run_mutation` renders an approval card (`BASED-UI-APPROVAL-CARD`) whose Approve calls the gated endpoint. Run errors surface in the rail — both mid-stream failures (the server's `RUN_ERROR` events) and pre-stream ones (the endpoint answering with an HTTP error — no AI profile configured, session not connected, 500 — or the server being unreachable), which reject `runAgent` before any event arrives; the send path catches these and renders the reason as an error block in the thread (`describeRunError` extracts the server's JSON `error` body from the transport's wrapper; user-initiated Stop is never reported as a failure). A third shape reaches neither path: a run that completes having emitted no text, no tool calls and no `RUN_ERROR`, and therefore never rejects. A provider that answers an unknown path with HTTP 200 and a JSON error body produces exactly this — every layer below reads 200 as success and the response simply carries no choices, so a typo in a profile's base URL renders as silence plus a turn-duration readout. `classifySettledTurn` detects it from the settled transcript and the rail reuses the `BASED-AGENT-CONTINUE-PROMPT` block to report it. Unit coverage: `unit.uiRunError.test.ts`. A mid-stream provider rejection is described by `describeProviderError` before it becomes a `RUN_ERROR`: the AI SDK's `APICallError` message is little more than the HTTP status (`AI_APICallError: Bad Request`), while the reason the provider gave — an unsupported parameter, an unknown model, a rejected tool schema — sits in `responseBody`/`data`/`cause` and was being discarded. It unwraps the OpenAI-compatible `{"error":{"message":…}}` envelope, appends `param` when the sentence omits it, truncates at 600 chars, and does not repeat a body the message already contains. Unit coverage: `integration.contextRecovery.test.ts`. `CapiAvatar` (full body, ~80 px tall, mood-driven — `BASED-CAPI-AVATAR`) sits at the bottom-left of the prompt input row, stretched to that row's full height; the send control is an icon button positioned inside the textarea's bottom-right corner (Enter also sends). AI provider setup lives in the settings popover's Agent tab (`BASED-AI-PROVIDER-PROFILES`), not in this rail. An empty thread shows one line of intro and three example prompts; a click puts the prompt in the composer and focuses it, and nothing is sent. The prompts follow the active tab: "What is in <table>, and what is it for?" on a table tab, "Explain the last error and fix my query" on a query tab whose last run failed.

**Verification procedure (requires a healthy model backend — LM Studio engine on the configured host):**
1. Connect to a DB → open the Capi rail → ask "what tables are there?" → answer streams
2. Ask for SQL → a highlighted SQL block appears with Insert / Run, labeled with the agent's purpose comment and the first statement line → Run opens a results tab
3. Ask for an update → approval card renders; Reject = nothing runs; Approve = runs via the endpoint and an audit row appears
4. Kill the app mid-thread, reopen, same connection → the window's prior turns are restored from server memory (per-window restore — BASED-AGENT-THREADS)
5. Capi's avatar (full body, reacting to the run per `BASED-CAPI-AVATAR`) renders to the left of the prompt textarea at the textarea's full height; clicking the send icon inside the textarea (or pressing Enter) sends the message; the icon dims while streaming
6. After an answer settles, a subtle wall-clock readout of that turn (send→answer, e.g. `3.1s`) shows at the bottom of the thread; it clears when the next message is sent and is not persisted across reload (front-end only, `performance.now()` bracket around `runAgent`)
7. Ask something that takes several rounds of tool calls ("exercise every query tool and report what breaks") → with the browser console open, no `Encountered two children with the same key` warning and no `Maximum update depth exceeded`; each narration paragraph and each tool card appears exactly once in the transcript. Message ids are not unique — the Mastra bridge pins every post-tool text segment of a run to one `-agui-text` continuation id — so the rail numbers repeated ids into distinct React keys; without that the reconciler mismatches fibers and replays whole blocks on screen
8. With no AI profile configured (Settings → Agent, all profiles removed), send a message → an error block appears in the thread reading "No agent profile configured — add one in Settings → Agent." (not silence, not a raw `HTTP 400: {...}` dump), and the chat stays usable. Same with the model backend down: send → a readable error block, no dead spinner, no unhandled rejection in the console
9. Break the active profile's base URL so it points at a path the backend does not serve but still answers 200 — e.g. `http://localhost:1234/v1a` against LM Studio, which replies `{"error":"Unexpected endpoint or method…"}` with HTTP 200 — then send a message. The console shows `RunStarted` → `RunFinished` with no events between and no `RunError`, and the rail shows the empty-turn prompt (`BASED-AGENT-CONTINUE-PROMPT`) rather than only a duration readout. **Try again** resends the original message. Restore the URL → the same message answers normally
10. On an empty thread, click an example prompt → it fills the composer; nothing is sent until Enter

**Status note:** endpoint wiring, streaming plumbing, and the RUN_ERROR path are verified live (RUN_STARTED streamed; a model-load failure surfaced cleanly). A successful token stream is pending a healthy LM Studio engine on the host. The persona instructs the agent that user-facing results live in tabs (`show_results`), not pasted into chat — BASED-AGENT-TAB-TOOLS, BASED-AGENT-SHOW-RESULTS.

### BASED-CHAT-TRANSCRIPT-UI: Download the conversation from the chat header
**Applies to:** based (ui, core)
**Test category:** manual (endpoint: integration)

The Capi header carries a **Download transcript** `IconButton` (`DownloadIcon`) immediately left of
New chat, both in one `ml-auto` group. It posts the live `agent.messages` to
`POST /api/file/save-transcript`, which renders them with `transcriptMarkdown`
(BASED-AGENT-TRANSCRIPT) and writes them to a path from the native Save As dialog (`filterFor("md")`,
default name `based-chat-<yyyymmddhhmmss>.md`); cancelling returns `{ path: null }` and writes
nothing. The active tab's title becomes the document heading. An explicit `path` in the body skips
the dialog — the same escape hatch as `/api/file/save-sql`, and what makes the route testable. A
body without a `messages` array is a 400.

The client posts messages and the **server** formats them, rather than the UI building the markdown
itself: that keeps one transcript format shared with the `save_chat_transcript` tool, so the file
you get from the button and the file you get by asking Capi are the same document. The button is
disabled while streaming and when the thread is empty. It exists because the user should not have
to ask the agent to save their own conversation — and because `agent.messages` already holds the
reply Mastra has not yet flushed to `agent.db`, which the agent-side tool structurally cannot see.

**Acceptance criteria (endpoint):**
- POST with `messages`, `title`, and an explicit `path` writes `# <title>` + `## You` / `## Capi` sections at that path and echoes it
- Tool and system messages in the payload contribute nothing to the file
- POST without a `messages` array → 400

**Verification procedure (UI):**
1. Open the Capi rail on a fresh thread → the download button is present and disabled
2. Ask a question and let it answer → the button enables; it disables again during the next stream
3. Click it → the native Save As dialog opens with a `based-chat-<timestamp>.md` default name
4. Cancel → no file is written and no error appears in the rail
5. Click it again and save → the `.md` contains every turn **including the most recent reply**, with the tab's title as the heading and no tool-call JSON

### BASED-AGENT-TAB-TOOLS: Tab-aware chat — per-window thread, workspace tools, results in tabs
**Applies to:** based (ui)
**Test category:** manual (pure builders: unit)

The chat is window-scoped and tab-aware:

- **Per-window conversation** (BASED-AGENT-THREADS): the rail's chat session is keyed on the
  window's per-connection thread id (`win:{sid}:{connectionId}`). The `useAgent` mount is
  remounted via a React `key` + `initialThreadId` (the client's thread id is fixed at
  construction), so a remount happens only when the pointer moves — a connection switch, "New
  chat", or a history-picker reactivation — never on a tab switch; a module-level per-thread
  message cache makes in-session switches instant, and a cache miss seeds from the thread-history
  endpoint via `setMessages`. Restored synthetic tool messages (`hist_` ids) are excluded from
  outbound sends via `pruneOutboundMessages`. "New chat" mints a fresh thread and moves the
  pointer — the old conversation becomes history (BASED-CHAT-HISTORY-PICKER), nothing is deleted
  and `endSession()` is never called. A pointer move during a streaming run defers the remount
  until the run finishes, with a banner naming what Capi is finishing.
- **Workspace snapshot**: every send carries `forwardedProps.tabContext` built by a pure
  `buildTabContext(state)` — active tab identity/SQL/result summaries + the open-tab list — which
  the server renders into the instructions (BASED-AGENT-TAB-CONTEXT).
- **Frontend tools** (pattern: `run_mutation`): `list_tabs` (active tab id + per-tab
  id/kind/title/result summaries), `get_tab({ tabId, maxRows? })` (a query tab's SQL, output,
  stats, and serialized result rows — default 50, max 200, cells truncated at 300 chars; table/
  routine tabs return columns/definition; unknown id → `{ error, validTabIds }`), and
  `show_results({ sql?, table?, where?, run?, title? })` (BASED-AGENT-SHOW-RESULTS) — with `sql` it
  opens a real query tab via the store, `run !== false` awaits completion (15 s race; on timeout
  reports `status: "running"` while the tab keeps streaming) and returns
  `{ tabId, title, status, durationMs, resultSets, preview }` (10-row preview); with `table` it
  opens that table's pre-filtered Data tab instead. Agent-opened tabs need no thread bookkeeping —
  the window has one conversation per connection regardless of which tab is active.
  Their schemas and the capability policy live in `capiToolDefs` (React-, store- and monaco-free,
  so they are directly assertable); handlers and approval cards compose onto them in `capiTools`.
  The map is filtered per connection by `capiToolsFor` — see BASED-AGENT-SURFACE-VARIANT.

**Verification procedure (requires a healthy model backend):**
1. Chat, then switch tabs (and open/close tabs) → the conversation stays put; the window shows one chat at a time
2. Restart the app, reconnect → the window's active conversation is restored; a second window (Ctrl+N) starts its own fresh conversation on the same connection (its history picker still lists the shared past conversations)
3. New chat → an empty conversation; the previous one is reachable via the history picker (BASED-CHAT-HISTORY-PICKER), not deleted
4. Ask "show me the customers table" → the agent calls `show_results`; a results tab opens with the grid populated; the chat narrates a short summary instead of dumping rows; switching to/from that tab leaves the chat unchanged
5. Switch connections and back → each connection shows its own conversation, restored intact
6. Switch connections while a run is streaming → a banner names the busy connection; when the run ends the rail follows to the new connection's thread
7. Ask "what's in my other tab?" → the agent calls `list_tabs`/`get_tab` and answers from the other tab's SQL/results

### BASED-AGENT-TAB-MARK: Tabs Capi opened carry a Capi mark
**Applies to:** based (ui)
**Test category:** manual

A query or table tab that `show_results` creates gets `openedBy: "capi"`, saved in the tab's
persisted `meta`. The tab strip shows a small capybara mark before its title (tooltip "Opened by
Capi"). An existing tab that `show_results` reuses keeps its state; it does not get the mark.

**Verification procedure:**
1. Ask Capi to show the top 10 rows of a table → the new tab has the capybara mark
2. Restart the app → the restored tab still has the mark
3. Open a table yourself, then ask Capi to show that table → the reused tab has no mark

### BASED-CHAT-ACTIVITY: Live agent activity feed
**Applies to:** based (ui)
**Test category:** manual

While a Capi run is in flight the rail shows an abbreviated, live feed of the AG-UI event stream so the user can see what the agent is doing, not just a blank wait. The feed is driven by `useAgent`'s `onLifecycleEvent` (the one hook that fires across every run in a chained turn) captured into a small `activityStore`:
- `run_started` → a **Thinking** step; each run resets the live feed so it only ever shows the *current* run (prior runs' calls are already committed to the thread as settled rows, so the two never double-show the same call).
- `tool_used` → a step labeled with the tool name (snake_case rendered as spaced words, never uppercased — project UI rule).
- `message_added` → drops a trailing Thinking placeholder once the answer text begins streaming.

The last step in the feed carries a spinner (busy indicator); settled steps carry a check. When the run is busy but no event has landed yet and no text is streaming, a baseline **Working…** spinner shows, so a busy spinner is always visible during a run. The feed only renders while `isStreaming`; it is cleared when the user sends a new message and on New chat.

Settled tool calls (backend tools, which have no bespoke frontend renderer — only `run_mutation` does) render in the thread as an **expandable** row: collapsed shows the tool name plus a one-line hint (first string argument); opened shows the full JSON arguments and the tool result. `run_mutation` keeps its approval-card renderer.

**Verification procedure (requires a healthy model backend):**
1. Ask Capi something that triggers a backend tool (e.g. "what tables are there?") → while it runs, a spinner + abbreviated steps (Thinking → tool name) appear live in the rail
2. After the answer settles, each backend tool call shows as a collapsed row → click it → full arguments and the tool result expand; click again → collapses
3. During a multi-step turn the live feed shows only the current step's activity (no duplicate of already-settled calls), and a busy spinner is visible the whole time the run is in flight
4. Send a new message (or New chat) → the live feed resets

### BASED-AI-PROVIDER-PROFILES: Named, user-configured AI provider (agent) profiles
**Applies to:** based (core, ui)
**Test category:** integration (CRUD + migration, `specs/based/tests/integration.agent.test.ts`); manual (active-profile switch actually changing which model the agent runs against, needs a live backend)

Users configure one or more named AI provider profiles (`name`, `kind` — openai-compatible/openai/azure-openai/anthropic —, `baseUrl`, `model`, optional `deployment` for Azure, `instructionSetId`, optional API key) CRUD'd via `GET/POST /api/ai-profiles` and `DELETE /api/ai-profiles/:id`, persisted in `ai_profiles` (metadata) + Credential Manager (API key, keyed by profile id, `ai:` prefix — same convention as `BASED-LANCE-EMBED-PROFILES`). Exactly one profile is active at a time, set via `POST /api/ai-profiles/active` and persisted as `activeAiProfileId` in `AppSettings`; the agent resolves and runs against whichever profile is active. Saving a **new** profile activates it immediately (the user who just entered a model almost certainly wants to talk to it next); editing an existing profile never changes which one is active. Each profile carries an `instructionSetId` linking it to a reusable instruction set (`BASED-AGENT-INSTRUCTIONS`, default `"default"`); the running agent resolves its instructions from the **active profile's** linked set (via `AgentInstructionsStore.resolveById`), so selecting a profile selects both the model and its persona. A link to a set that no longer exists falls back to the `"default"` set at resolve time. A fresh install has zero profiles and no built-in default — the list stays genuinely empty until the user adds one, and invoking the agent with none configured fails cleanly with a "no agent profile configured" error rather than a raw connection error. If a *real* legacy single `ai_config` row exists (pre-profiles installs), it's migrated once on first use into a profile named "Default" (linked to `"default"`) and marked active, carrying over its Credential Manager key. Profiles read from the store without a stored `instructionSetId` (legacy rows) default it to `"default"`.

**Acceptance criteria:**
- A fresh install with no legacy `ai_config` row and no profiles → `GET /api/ai-profiles` returns `[]`
- A real legacy `ai_config` row migrates into a profile named "Default" with `instructionSetId: "default"`, on first read
- Invoking the agent (or `label-clusters`) with zero profiles configured → `400` with an error naming the missing configuration, not a raw fetch/connection error
- A profile saved with an explicit `instructionSetId` persists and round-trips via `GET`
- A profile saved with no `instructionSetId` reads back as `"default"`

**Verification procedure:**
1. Settings (gear icon) → Agent tab → on a fresh install, see an empty list (or the migrated "Default" profile, for an install with pre-existing single-config data) → Add a profile (the form takes over the tab; see `BASED-AGENT-INSTRUCTIONS-UI`) pointing at a local model, choose its Instructions set → Save returns to the list with the new profile already active (✓ next to its name)
2. Click another profile row to mark it active (✓ moves to it) → ask Capi something → the request runs against the newly active profile's endpoint using that profile's linked instruction set; editing a non-active profile and saving does not move the ✓
3. Editing a profile with a blank API key field keeps the previously stored key; deleting a non-active profile removes it from the list and Credential Manager; deleting the active profile clears the active selection
4. Point a profile's Instructions at a custom set, make it active → the agent's behavior reflects that persona; delete that set → the agent falls back to the Default persona instead of erroring
5. With zero profiles configured, ask Capi something → a clear "No agent profile configured — add one in Settings → Agent." message appears in the chat rail instead of a raw error

### BASED-AGENT-READY: Capi says early when it cannot answer
**Applies to:** based (core, ui)
**Test category:** manual

`GET /api/ai-profiles/active/status` returns `{ state, profileName?, detail? }`:
- `none`: no profile is configured.
- `no-key`: a hosted kind (openai, azure-openai, anthropic) with no stored key. Hosted kinds get no network check, so the check costs nothing and adds no delay.
- `unreachable`: an openai-compatible profile whose `GET {baseUrl}/models` fails or takes more than 3 s.
- `ok`: none of the above.

The UI checks when the rail opens, when the active profile or the profile list changes, and after a failed send; it does not poll. For any state except `ok`, one line above the composer says why, with "Settings → Agent" and "Check again". Sending is never blocked. The collapsed rail (36px, Capi mark, "Capi" label) shows a red dot, with the same text in its tooltip.

**Verification procedure:**
1. With no AI profile → the line "No agent profile yet, so Capi cannot answer." and a dot on the collapsed rail
2. An openai-compatible profile pointing at a closed port → "The model server is not answering." with the URL and the error; start the server and press Check again → the line goes away
3. A hosted profile with no key → "The <name> profile has no API key."; no request leaves the machine

### BASED-AI-PROVIDER-WIRED: Native openai / azure-openai / anthropic providers
**Applies to:** based (core, ui)
**Test category:** unit (branch resolution); manual (live round-trip)

`resolveModel` shall construct a real AI SDK model for every `ProviderKind`: `openai` via `@ai-sdk/openai` (`createOpenAI`, optional custom base URL), `azure-openai` via `@ai-sdk/azure` (`createAzure` with `baseURL` = the full resource endpoint; the model that runs is the profile's `deployment`, which is required), and `anthropic` via `@ai-sdk/anthropic` (`createAnthropic`, optional custom base URL). These three kinds require a stored API key — a missing key throws an actionable error naming the provider (never the openai-compatible "not-needed" placeholder). The `openai-compatible` branch is unchanged except its provider instance name becomes the stable string `"openai-compatible"` so provider options have a predictable namespace (BASED-AI-PROFILE-PARAMS). All three packages ride the app's `ai@7` generation (`@ai-sdk/provider@4.x`); the Mastra (`ai@6`) transitive copies stay untouched.

**Acceptance criteria:**
- `openai` / `anthropic` with a key → a model whose `modelId` equals the profile's `model`; `azure-openai` → `modelId` equals the profile's `deployment`
- `azure-openai` without `deployment` throws an error mentioning "deployment"
- `openai` / `azure-openai` / `anthropic` with no key throw an error naming the provider kind
- `openai-compatible` with no key still resolves (local LM Studio path unchanged)
- `openai-compatible` with a blank model still resolves, and the outgoing request body carries no `model` key: `sanitizeRequestBody` removes an empty/whitespace-only `model` from a JSON body and leaves any other body (non-JSON, or a real model id) untouched. Blank means "the server's loaded/default model" — single-model servers (LM Studio, llama.cpp) only apply their default when the key is *absent*, so `model: ""` must never be sent.
- `sanitizeRequestBody` also deletes `reasoning_content` from every `assistant` message and leaves the same key on other roles alone. A reasoning model returns its thinking as `reasoning_content` and the SDK serializes it back on the next turn; Cerebras rejects the whole request for it (HTTP 400 `property 'messages.N.assistant.reasoning_content' is unsupported`) and DeepSeek documents the same, so a conversation succeeded on turn 1 and died on turn 2. It is the model's own scratch work, so dropping it is unconditional. The sanitizing `fetch` is installed on every `openai-compatible` provider, not only blank-model ones.

**UI (manual):** the profile form's field requirements are per-kind — base URL required for `openai-compatible` and `azure-openai` (labeled "Endpoint" for Azure, placeholder showing the resource-URL shape), optional for `openai`/`anthropic` (blank = provider default); `deployment` required for `azure-openai`; model required for `openai`/`anthropic` (their APIs reject a request without one), optional for `openai-compatible` (blank = server's loaded model — cloud-style compatible backends like Ollama/vLLM/OpenRouter still need it filled in) and `azure-openai` (the deployment is what runs). A profile pointed at a live provider with a real key streams a chat turn. The model field can also be filled from the endpoint's own list (`BASED-AI-MODEL-PICKER`).

### BASED-AI-MODEL-PICKER: Pick an AI profile's model from the endpoint's list
**Applies to:** based (core, ui)
**Test category:** integration (`specs/based/tests/integration.aiModelPicker.test.ts`); manual (the form control)

`POST /api/ai-profiles/models` with `{ kind, baseUrl, apiKey?, profileId? }` returns `{ models: string[] }`: the ids the endpoint serves, sorted and de-duplicated. `openai-compatible` and `openai` use `GET {baseUrl}/models` with a bearer key; `anthropic` uses `GET {baseUrl}/models` with `x-api-key` and `anthropic-version`. A blank base URL uses the provider default (`https://api.openai.com/v1`, `https://api.anthropic.com/v1`). `azure-openai` returns `[]` without a request, because its inference endpoint has no listing. A blank `apiKey` with a `profileId` uses that profile's stored key. A failed listing returns `{ models: [], error }` with HTTP 200, never a 500. The route is POST so a typed key never goes in a URL.

In the AI provider form, the model input stays free text and blank stays valid (per `BASED-AI-PROVIDER-WIRED`). A chevron icon button beside it, hidden for `azure-openai`, fetches the list and opens a dropdown; picking an id fills the field. The dropdown is not a `<datalist>`, because Chromium filters a datalist by the current value and would show only the id already typed.

**Acceptance criteria:**
- Fixture listing `zeta-7b, alpha-1b, zeta-7b` → `{ models: ["alpha-1b", "zeta-7b"] }`; a trailing `/` on the base URL is tolerated
- `anthropic` sends `x-api-key` and `anthropic-version`
- `azure-openai` → `{ models: [] }`
- Unreachable base URL → HTTP 200, `models: []`, non-empty `error`
- Blank `apiKey` + `profileId` of a profile with a stored key → a key-requiring endpoint lists successfully

**Verification procedure:**
1. Settings → Agent → add or edit a profile pointed at a running LM Studio → press the chevron → the server's model ids appear; the current id is highlighted
2. Arrow keys move through the list; Enter or a click fills the field; Escape closes only the list, not the settings dialog
3. Clear the field → Save still works and the profile keeps a blank model
4. Point the base URL at a closed port → press the chevron → one line under the field says the models could not be listed; Save still works
5. Switch the kind to Azure OpenAI → the chevron is gone

### BASED-AI-PROFILE-PARAMS: Per-profile model parameter JSON
**Applies to:** based (core, ui)
**Test category:** unit (split logic); integration (persistence); manual (params observably reach the endpoint)

`AiProfile` gains an optional `params` object (arbitrary JSON, persisted in the profile metadata store — it contains no secrets). A pure `resolveExecutionDefaults(kind, params)` splits it into Mastra execution defaults: recognized AI SDK call-settings keys (`temperature`, `topP`, `topK`, `maxOutputTokens`, `presencePenalty`, `frequencyPenalty`, `stopSequences`, `seed`, `maxRetries`) become `modelSettings`; an explicit `providerOptions` key is taken verbatim and deep-merged; every other key lands under the kind's provider-options namespace — `"openai-compatible"` for openai-compatible, `"openai"` for both `openai` and `azure-openai` (the Azure provider rides the OpenAI models), `"anthropic"` for anthropic. The agent endpoint applies the result to the built agent's default options, so every run of the active profile carries its params (e.g. `reasoning_effort` for LM Studio / OpenAI-compatible gateways, which spread the namespace object into the request body).

**Acceptance criteria:**
- `{ temperature: 0.2, reasoning_effort: "low" }` with kind `openai-compatible` → `modelSettings: { temperature: 0.2 }`, `providerOptions: { "openai-compatible": { reasoning_effort: "low" } }`
- Explicit + implicit merge: `{ providerOptions: { openai: { a: 1 } }, reasoning_effort: "low" }` with kind `openai` → `providerOptions.openai` carries both `a` and `reasoning_effort`
- Empty/absent params → no `modelSettings`, no `providerOptions` (undefined, not `{}`)
- A profile saved with `params` round-trips through the ai-profiles API and store reopen (integration)

**UI (manual):** the profile Add/Edit form gains a "Model parameters (JSON)" textarea; invalid JSON blocks Save with an inline error; clearing it removes the params. A `reasoning_effort` value observably changes the request the model backend receives.

### BASED-AI-PROFILE-TIMEOUT: Per-profile AI response timeout
**Applies to:** based (core, ui)
**Test category:** unit (resolution); integration (persistence); manual (a stalled model prompts instead of being cut off)

`AiProfile` gains an optional `timeoutSeconds` — the no-activity window for requests made with that profile, configurable per profile in the settings Agent tab. A pure `resolveAiTimeouts(timeoutSeconds)` resolves it into `{ idleMs, runMs }`: `idleMs` is the window in ms, `runMs` is `idleMs × AI_RUN_TIMEOUT_MULTIPLIER` (15) — the wall-clock cap for runs with no user in the loop (each subagent task, `BASED-AGENT-DELEGATE`). Absent, non-finite or non-positive values resolve to `DEFAULT_AI_TIMEOUT_SECONDS` (120 s), so a blank field means "default", never "no timeout". In the chat, `idleMs` drives the ask-to-keep-waiting stall prompt (`BASED-AGENT-CONTINUE-PROMPT`) rather than a kill; the vendored library's own watchdog — whose expiry hard-codes an abort with "The request timed out." — is demoted to a 6 h leak-guard backstop (`WATCHDOG_BACKSTOP_MS` passed as both `idleTimeoutMs` and `safetyTimeoutMs`). The one-shot cluster-labeling call (`BASED-EMBED-LABELS-AI`) still aborts on `idleMs`. The UI resolves the timeout from the **active** profile, falling back to the first profile the same way the server's `activeAiProfile()` does; because the stall timer reads the live value, editing the active profile takes effect without a chat remount.

**Acceptance criteria:**
- `resolveAiTimeouts(1800)` → `{ idleMs: 1_800_000, runMs: 1_800_000 × 15 }`
- `resolveAiTimeouts` of `undefined` / `null` / `0` / a negative / `NaN` / `Infinity` → `idleMs` = `DEFAULT_AI_TIMEOUT_SECONDS × 1000`
- Fractional seconds floor to whole seconds (`90.7` → `90_000` ms)
- `DEFAULT_AI_TIMEOUT_SECONDS` = 120, `AI_RUN_TIMEOUT_MULTIPLIER` = 15
- A profile saved with `timeoutSeconds` round-trips through the ai-profiles API; re-saving without it clears the value (integration)

**UI (manual):** the profile Add/Edit form has a "Response timeout (seconds)" number field with helper text; blank shows the default in the placeholder. Set a small value (e.g. 5) on the active profile, ask Capi something a slow model can't start answering in time → the stall prompt appears (see `BASED-AGENT-CONTINUE-PROMPT`); the run itself is not aborted.

### BASED-AI-PROFILE-STEPCAP: Per-profile tool call limit
**Applies to:** based (core, ui)
**Test category:** unit (buildAgent option); integration (persistence); manual (form field)

`AiProfile` gains an optional `maxToolSteps` — the tool-step budget for one agent run with that profile. `buildAgent` accepts a `maxSteps` option: a finite positive value (floored) becomes `defaultOptions.maxSteps`; absent or invalid falls back to `AGENT_MAX_STEPS` (30, `BASED-AGENT-MULTISTEP`). The chat endpoint passes the active profile's `maxToolSteps` through; subagents keep their own `SUBAGENT_MAX_STEPS`. The UI mirrors the default as `DEFAULT_AGENT_MAX_STEPS` and resolves the active profile's value for the continue prompt's message.

**Acceptance criteria:**
- `buildAgent({ ..., maxSteps: 60 })` → resolved default options have `maxSteps` 60; omitted → 30
- A profile saved with `maxToolSteps` round-trips through the ai-profiles API; re-saving without it clears the value (integration)

**UI (manual):** the profile Add/Edit form gains a "Tool call limit" number field next to Response timeout; blank shows the default (30) in the placeholder.

### BASED-AGENT-CONTINUE-PROMPT: Caps ask to continue instead of killing the run
**Applies to:** based (ui)
**Test category:** manual

No agent run ends the chat silently — every way a turn can settle without an answer surfaces an
in-chat prompt:

- **Stall prompt:** while a run is streaming, a timer of the active profile's `idleMs` resets on any visible progress (streamed text, finalized messages, activity steps). When it lapses, the chat shows "No response from the model for …" with **Keep waiting** (re-arms a fresh window, as if from 0) and **Stop** (`terminateRun()`). Progress arriving while the prompt is up dismisses it automatically.
- **Continue prompt:** a run that ends tool-calls-last with no final assistant text (the shape of an exhausted step budget) shows "Capi stopped without a final answer — it may have hit the tool call limit (N)." with **Keep going** (sends a "Continue." user turn through the normal send path — the fresh run gets a fresh step budget) and **Dismiss**. A model that deliberately ended on a tool call produces the same shape; offering to continue is correct there too.
- **Empty-turn prompt:** a run that settles having produced nothing at all — no text, no tool calls, and neither a `RUN_ERROR` nor a rejection, so no error path fires (see `BASED-CHAT-UI`) — reuses the same block, worded "Capi returned nothing — the model replied with no content. Check the AI profile's base URL and that the model backend is reachable (Settings → Agent)." with **Try again** (resends the user's last message, not a bare "Continue.") and **Dismiss**. Shown only once the send has resolved, since the transcript has this exact shape for an instant between the user's message being appended and streaming starting.

`classifySettledTurn` (`ui/src/agent/runError.ts`) makes the three-way distinction from the settled transcript alone; the component only renders it. Unit coverage: `unit.uiRunError.test.ts`.

**Acceptance criteria (manual, see `specs/based/tests/manual.ui.test.ts`):**
- Response timeout 5 on the active profile → stall prompt after ~5 s of silence; Keep waiting re-arms; Stop aborts; streaming progress auto-dismisses
- Tool call limit 2 → tool-heavy question ends after 2 rounds → continue prompt; Keep going sends "Continue." and the new run has a fresh budget; Dismiss hides the prompt for that ending
- Tool call limit 30 → the same question completes with a final assistant summary and no prompt
- Active profile's base URL pointed at a path the backend does not serve → send → empty-turn prompt, not silence; Try again resends the original message; Dismiss hides it

### BASED-CAPI-MOOD: Avatar mood derived from chat state
**Applies to:** based (ui)
**Test category:** unit

The Capi avatar's mood is a pure function of signals the chat rail already tracks — never chosen at random. `deriveMood(signals)` (`ui/src/agent/capiMood.ts`) maps `{ isStreaming, streamingText, lastStepKind, lastStepTool, hasError, stalled, needsContinue, justAnswered, inputFocused, inputText, idleMs }` to one of `idle | sleepy | listening | thinking | working | waiting | talking | happy | concerned`, first match wins:

1. `hasError`, `stalled` or `needsContinue` → **concerned**
2. streaming with text on screen → **talking**
3. streaming, last activity step is a tool → **waiting** when that tool is `run_mutation` (the approval card is up), else **working**
4. streaming otherwise → **thinking**
5. `justAnswered` (a turn settled with an answer within `HAPPY_WINDOW_MS`, 4 s) → **happy**
6. textarea focused with non-blank text → **listening**
7. not focused and `idleMs ≥ SLEEPY_AFTER_MS` (3 min) → **sleepy**
8. else **idle**

**Acceptance criteria (`unit.capiMood.test.ts`):**
- streaming + tool step `run_mutation` → `waiting`; any other tool → `working`
- streaming + thinking step (or no step yet) + no text → `thinking`; with text → `talking`, regardless of the step
- `hasError` / `stalled` / `needsContinue` → `concerned` even while streaming or just answered
- `justAnswered` and not streaming → `happy`, even with the textarea focused and filled
- focused + non-blank text → `listening`; focused + whitespace, or text without focus → `idle`
- `idleMs` at the threshold → `sleepy`; one below → `idle`; focus or streaming blocks sleepy

### BASED-CAPI-AVATAR: Reactive capybara avatar
**Applies to:** based (ui)
**Test category:** manual

`CapiAvatar` (`ui/src/components/CapiAvatar.tsx`) is a layered SVG capybara — shaded fur, large highlighted eyes with separate eyelids, muzzle, whiskers, ears on their own pivots, and an orange on his head (`orange` prop, default on). It takes a `mood` (`BASED-CAPI-MOOD`), a `speaking` flag, and a `variant`: `full` (whole body — the chat prompt row at 80 px and the disconnected rail at 144 px) or `bust` (head and shoulders; gallery only). Every moving part is a `<g>` with a fill-box transform origin animated from `index.css` ("Capi avatar"); poses crossfade in 220 ms.

Behaviour per mood (transforms in SVG user units; the drawing is 520 units tall, so at 80 px one unit is about a sixth of a pixel):
- **idle** — breathing (`scaleY` 3 %) and a head bob (8 units, ±2.5°); pupils follow the cursor anywhere on the page, saturating at ~250 px; blinks every 2.5–6 s (20 % double); one ear flicks every 5–12 s.
- **sleepy** — lids at 62 %, head drooped, breathing slowed to 6.5 s, floating "z z z".
- **listening** — brows raised, small smile, head tilted 5° toward the textarea, ears perked, gaze right.
- **thinking** — one brow raised, small "o" mouth, gaze up-left, head sways, three pulsing thought dots above the head.
- **working** — lids at 32 % (focused squint), gaze down, quick nod loop (0.75 s), ears back.
- **waiting** — brows raised, eyes wide, leaning forward (`scale` 1.04), gaze straight at the user.
- **talking** — smile, faster head bob; while `speaking` the open-mouth pose flaps at ~270 ms. `speaking` is true while `currentMessage` is growing and clears 250 ms after the last delta (`useSpeaking` in `CapiChat`).
- **happy** — arched happy eyes, big smile, ears wiggle four times, and a one-shot hop (34 units) on entry.
- **concerned** — concerned brows, frown, lids at 15 %, ears drooped 20°, head lowered, one-shot head shake (±5°, 600 ms) on entry; the mouth never flaps in this mood.

`prefers-reduced-motion: reduce` disables breathing, bobbing, sway/nod, hop, shake, ear animation, the mouth flap and the dot/zzz loops; expressions, eyelids and gaze still change. The sleepy clock (`useIdleMs`) resets on pointer or keyboard activity inside the rail and on any thread/run-state change; it samples every 15 s. A dev gallery of every mood renders at `/?capi` (`CapiGallery`, mounted by `main.tsx`; not reachable from the app UI).

**Verification procedure (requires a healthy model backend):**
1. Open `http://localhost:5183/?capi` → nine avatars, one per mood, labelled; each blinks on its own schedule and an ear flicks now and then; the idle one's pupils follow the mouse; "replay entry" makes happy hop and concerned shake; the speaking toggle flaps every mouth except concerned's; variant "full" shows the body, "bust" the head
2. In the app, open the rail before connecting → full-body Capi; leave the pointer outside the rail 3 min → lids half-close and "z"s float
3. Connect, open the rail → full-body Capi, about 80 px tall, to the left of the textarea, not clipped; move the mouse around the window → pupils follow
4. Focus the textarea and type → head tilts toward the textarea, brows up, ears up; clear the text → back to idle
5. Send a question that needs a tool → thought dots and up-left gaze, then a squint and nod while the tool runs, then a flapping mouth while the answer streams, then a hop and smile that fades within ~4 s
6. Ask for an update → approval card → Capi leans in wide-eyed until Approve/Reject
7. Point the active profile at an unreachable URL and send → head shake, frown, drooped ears; stays until the next send
8. Set the profile's response timeout to 5 s and ask a slow question → concerned when the stall prompt appears; Keep waiting → back to the run's mood
9. OS reduced-motion on → no bob/hop/shake/flap, but expressions still change through the flow above

### BASED-CHAT-SQL-LABELS: Purpose-comment labels on SQL blocks
**Applies to:** based (ui + core)
**Test category:** unit

The MSSQL persona shall instruct the model to make the first line of every ```sql fence a single-line comment (`-- ...`) briefly stating what the statement does. The chat UI shall parse each fence (`parseSqlBlocks` in `ui/src/lib/sqlBlocks.ts`) into `{sql, label, firstLine}`: `label` is the text of a leading `--` comment (or null), `firstLine` is the first non-empty non-comment line, and `sql` is the full fence content including the comment (what Insert/Run receive).

**Acceptance criteria:**
- Fence `-- Add covering index\nCREATE INDEX ...` → `label: "Add covering index"`, `firstLine: "CREATE INDEX ..."`, `sql` retains the comment line
- Fence with no leading comment → `label: null`, `firstLine` = first non-empty line
- Multiple leading comments → only the first becomes `label`; the rest stay in `sql`
- Multiple fences → one block each, order preserved; empty and non-`sql` fences ignored
- All-comment fence → `firstLine` falls back to the raw first line
- `MSSQL_PERSONA` contains the leading-comment instruction

### BASED-CHAT-SQL-RUN-GATE: Chat SQL that may write never runs on one click
**Applies to:** based (ui)
**Test category:** manual

Each SQL block in a Capi answer offers **Insert** and one run action chosen by the same
`isReadOnly` check as the agent's `run_query` (`BASED-AGENT-RUNQUERY`). Read-only SQL gets **Run** (new tab, runs at once). Any other SQL gets
**Open**: a new query tab with the SQL, not run, tooltip "Opens in a new tab without running —
review, then F5". No confirmation dialog is shown.

**Verification procedure:**
1. Ask Capi for a `SELECT` → the block shows Insert / Run → Run opens a tab and results appear
2. Ask Capi for an `UPDATE` (as a fenced block, not a `run_mutation` call) → the block shows
   Insert / Open → Open creates a new tab holding the SQL, nothing runs, History shows no new entry
3. A block that starts with a CTE and ends in `DELETE` → Open, not Run

### BASED-UI-APPROVAL-CARD: Approval cards name the target and show the whole statement
**Applies to:** based (ui)
**Test category:** manual

The `run_mutation`, `import_csv`, and `create_table` cards share one frame:
- A bold target line, `{connection name} · {database}`, under the card title. The name is the
  user's own connection name (`BASED-WINDOW-IDENTITY`).
- Statement text wraps; long text scrolls vertically (max height), never sideways.
- **Approve** keeps the primary style, except that it uses the error color when the statement
  removes data or objects (BASED-APPROVAL-RISK); **Reject** is a neutral secondary button.
- The outcome is colored by status: success in the ok color; failure in the error color with a
  "Failed:" / "Import failed:" prefix; rejection in the muted color.

**Verification procedure:**
1. Ask Capi to update a row with a long `WHERE` clause → the card shows the connection name and
   database in bold, and the whole `WHERE` clause is visible without sideways scroll
2. Approve a statement that fails (e.g. a unique-key violation) → the outcome is red and starts
   with "Failed:"
3. Reject → "Rejected — nothing ran." in the muted color
4. Ask for an import of a CSV with a bad row and skip off → a failed import is red, not green


### BASED-APPROVAL-RISK: The mutation card flags statements that remove data
**Applies to:** based (ui)
**Test category:** unit + manual

`describeStatements(sql, dialect)` (`@based/sql`) returns one entry per statement: its kind
(SELECT, INSERT, UPDATE, DELETE, MERGE, TRUNCATE, DROP, ALTER, CREATE, EXEC, or OTHER), the target
object when it parses, and `noWhere` for an UPDATE or DELETE with no top-level WHERE, TOP, or LIMIT.
Statements split by the dialect's rules (BASED-SQL-LEX), and in T-SQL also at a new top-level verb
with no separator. A CTE that writes gets its own entry; a WITH-led
statement takes the first verb after its CTE list; MERGE, CREATE, and ALTER keep their inner verbs.
Strings, comments, and parenthesized subqueries do not count.

The `run_mutation` card shows one badge per kind ("DELETE · 2"); a kind that removes data is in the
error color. Each UPDATE/DELETE with no WHERE adds the line "No WHERE — changes/deletes every row in
{table}", and TRUNCATE adds "TRUNCATE removes every row in {table}". Approve uses the error color
when any statement is DROP, TRUNCATE, DELETE, or an UPDATE with no WHERE. There is no extra dialog.

**Acceptance criteria (`unit.approvalRisk.test.ts`):**
- `UPDATE dbo.Orders SET … WHERE id = 1` → UPDATE, `dbo.Orders`, `noWhere` false; without WHERE → true
- WHERE only inside a string, comment, or subquery → `noWhere` true
- `WITH c AS (…) DELETE FROM t WHERE …` → one DELETE on `t`
- `INSERT …; GO UPDATE … WHERE … DELETE FROM c` → INSERT, UPDATE, DELETE (no WHERE)
- `INSERT … SELECT`, a MERGE with UPDATE/DELETE branches, and `ALTER TABLE … DROP COLUMN` → one statement each
- `TRUNCATE TABLE`, `DROP TABLE IF EXISTS`, `DELETE TOP (10)`, `UPDATE STATISTICS` → TRUNCATE, DROP, DELETE without the flag, OTHER
- `INSERT … ON CONFLICT DO UPDATE` in Postgres → one INSERT; `WITH d AS (DELETE FROM t …) SELECT …` → DELETE and SELECT
- `isDestructive` is true for DROP, TRUNCATE, any DELETE, and an UPDATE with no WHERE; false otherwise

**Verification procedure (manual):** ask Capi to delete every row of a scratch table → the card
shows a red DELETE badge, the no-WHERE line, and a red Approve; ask for a single-row UPDATE with a
WHERE → a muted UPDATE badge and the usual green Approve.

### BASED-CHAT-CODE-THEME: Chat code is legible in every theme
**Applies to:** based (ui)
**Test category:** manual

The theme sets `data-mode` (`dark` | `light`) on the root element, and Tailwind's `dark:` variant
keys on it, not on the OS color scheme. Streamdown's Shiki highlighting therefore uses its dark
palette under dark and midtone themes and its light palette under light themes. Chat code blocks
use the editor surface color (`--color-ink-950`) as background.

**Verification procedure:** with the OS in light mode, ask Capi for a SQL block under a dark theme
(Ledger), a midtone theme, and a light theme → in each, strings, keywords, and identifiers are
easy to read and the block background matches the editor.

### BASED-UI-SHORTCUTS: Global keyboard shortcuts, discoverable from the UI
**Applies to:** based (ui)
**Test category:** manual

The canonical binding table. The global keydown handler (`App.tsx`) and the per-editor Monaco
registrations (`EditorPane.tsx`) implement it; the help tab (BASED-HELP-DOCS) renders it; adding,
removing, or changing a binding is a spec change to this table.

The platform modifier is Ctrl on Windows and ⌘ on macOS, with one definition of both the check
(`isAccel`) and the label (`accel`) in `ui/src/platform.ts` (Monaco bindings use `KeyMod.CtrlCmd`,
which is the same mapping). Deliberate exceptions, called out per row: tab cycling stays Ctrl-based
on macOS (the browser convention, and ⌘PageUp has no OS meaning to honor), and macOS has no
Pause/Break key so cancel is the macOS-conventional ⌘. instead.

| Windows | macOS | Action |
|---|---|---|
| F5 | F5 | Run the selection, or the whole query tab when nothing is selected (BASED-RUN-SCOPE) |
| Ctrl+Enter | ⌘Enter | Run the selection, or the statement at the cursor (BASED-RUN-SCOPE) |
| Ctrl+L | ⌘L | Show the estimated plan of the selection or the whole query tab (BASED-ESTIMATED-PLAN) |
| Ctrl+Break | ⌘. | Cancel the running query |
| Shift+Alt+F | ⇧⌥F | In the editor: format the selection, or the whole query tab when nothing is selected (BASED-SQL-FORMAT) |
| Ctrl+S | ⌘S | Save tab to `.sql` (overwrites in place when file-backed) |
| Ctrl+Shift+S | ⇧⌘S | Save to a new `.sql` file |
| Ctrl+O | ⌘O | Open a `.sql` file |
| Ctrl+P | ⌘P | Go to an object by name (BASED-GO-TO-OBJECT) |
| Ctrl+T | ⌘T | New query tab |
| Ctrl+W | ⌘W | Close the active tab (⌘W deliberately shadows the OS close-window meaning — tabs behave like browser tabs; the menu's Close Window is ⇧⌘W) |
| Ctrl+Shift+T | ⇧⌘T | Reopen the last closed batch of tabs (BASED-TAB-REOPEN) |
| Ctrl+PageUp / Ctrl+PageDown | same (Ctrl, not ⌘) | Previous / next tab |
| Ctrl+J | ⌘J | Toggle the Capi rail |
| Ctrl+N | ⌘N | New window (on macOS the menu's New Window item owns the ⌘N accelerator; same action) |
| Ctrl+Scroll, Ctrl+= / Ctrl+- | Pinch, ⌘= / ⌘- | Zoom the app text size in / out |
| Ctrl+0 | ⌘0 | Reset the text size to 100% |

**Discoverability rule:** every visible control whose action is also bound to a shortcut
advertises that shortcut in its hover tooltip, in the *platform-correct* form — e.g. "New query
tab (Ctrl+T)" / "New query tab (⌘T)". Shortcuts with no corresponding control (new window, tab
cycling) are discoverable via the help tab, which likewise renders platform-correct labels.

The *behavior* behind each binding stays specified by its own requirement (BASED-UI-TABS,
BASED-CANCEL, BASED-FILE-OPEN-SQL, BASED-CHAT-UI, BASED-WINDOW-RESTORE, BASED-UI-FONT-ZOOM…) — this
requirement owns only the key assignments and their discoverability.

**Verification procedure:**
1. Spot-check bindings against the table: Ctrl+T opens a tab, Ctrl+W closes it, Ctrl+J toggles
   the Capi rail, F5 runs, Ctrl+Break cancels
2. Hover the tab-strip `+` and `✕`, the Capi rail collapse/expand toggles, and the query toolbar
   Run/Cancel/Open/Save/Save As → each tooltip names its shortcut
3. Confirm the table here, the tooltips, and the help tab's shortcut list agree

### BASED-HELP-DOCS: In-app help documentation tab
**Applies to:** based (ui + core)
**Test category:** manual + e2e (`workspace.e2e.ts`)

The help tab's shortcut table includes Ctrl+M (⌃⇧M on macOS), Monaco's switch that makes Tab move focus out of the editor (`BASED-UI-A11Y-KEYBOARD`).

A `?` icon button next to the theme picker in the left-rail header opens the help documentation as
a **tab** (`kind: "docs"`), rendered by the app like any other tab kind. There is at most one help
tab per window: clicking `?` again focuses the existing one rather than opening a second.

The help tab persists with the connection whose tab set it was opened in (BASED-TABSTORE) and
comes back on relaunch — so it is present under the connection where you opened it and absent
under one where you didn't. It carries no metadata and fetches nothing.

It is the one tab that renders with **no connection active** — help matters most before a
connection is set up. In that state the tab strip shows only the help tab and hides its
connection-scoped controls (new query tab, fetch size, plan/statistics capture), since those act on
a session that doesn't exist. A help tab opened with no connection carries forward into the first
connection made from that window (and persists there from then on) rather than being discarded;
switching between two existing connections does not drag it along.

Content, at minimum: the keyboard-shortcut table from BASED-UI-SHORTCUTS, a vim-mode section
(how to enable the keymap, `:w` / `:q` / `:wq`, and the note that app shortcuts keep working in
every vim mode — see BASED-EDITOR-VIM), "Searching a table" (the three modes, each Tuning
control, and what the score columns mean), and "Embeddings map" (what the map, colors, names and
toolbar controls do). `openDocsTab(section)` opens or focuses the tab and scrolls it to that section;
the ? buttons in the search row and the Embeddings toolbar use it.

**Verification procedure:**
1. Click `?` → a help tab opens and activates; click `?` again → it focuses, no second tab. Close
   it with `✕` or Ctrl+W like any tab
2. Restart with the help tab open → it comes back on that connection; switch to a connection that
   never had it open → no help tab there
3. With no connection (fresh profile, or after disconnect) → click `?` → the help tab renders; the
   strip shows no `+`, no Rows field, no plan/statistics toggles. Then connect → the help tab is
   still open and stays active
4. The shortcut list matches the BASED-UI-SHORTCUTS table; the vim section matches
   BASED-EDITOR-VIM; no uppercase labels; the page recolors with the app on a theme switch
5. In a LanceDB Data tab's search row, click ? → the help tab opens at "Searching a table";
   on the Embeddings toolbar, ? opens it at "Embeddings map"

---

## LanceDB engine (Phase 3 — workstream D)

A second database engine behind the `DatabaseAdapter` interface: LanceDB, both **cloud** (`db://slug` + API key + region) and **file-based** (a local directory). The engine is a property of the connection: each adapter declares its `capabilities` and exposes its own agent toolset + persona — the SQL Server and LanceDB toolsets deliberately do not match. `@lancedb/lancedb` is a napi module; loading it under Bun is the go/no-go gate (`BASED-LANCE-SPIKE`).

### BASED-LANCE-SPIKE: napi go/no-go under Bun
**Applies to:** based (core)
**Test category:** manual

`@lancedb/lancedb` shall load and run under Bun on Windows: open a table, create a fixed-size vector column, run a vector search and a full-text search. Failure blocks the whole workstream (fallback: a Node sidecar).

**Verification procedure:** create a table, vector-search, filter, under `bun run` on Windows. **Result: PASS under bun 1.3.14** (NAPI_LOAD_OK, CREATE_TABLE_OK, VECTOR_SEARCH_OK, FILTER_QUERY_OK); FTS + hybrid + Arrow schema introspection separately verified. The Electrobun pinned-Bun packaged load remains a later manual check under workstream E's shell gate.

### BASED-LANCE-ENGINE: Engine discriminator + adapter factory
**Applies to:** based (core)
**Test category:** integration

`ConnectionConfig` carries an optional `engine` discriminator; `engineOf(cfg)` defaults an absent value to `"mssql"` so every legacy config stays valid with no migration. `createAdapter(cfg, getSecret, opts)` is **async** (BASED-LAZY-ENGINES: each descriptor's `loadAdapter` dynamic-imports its adapter module) and resolves to a `DatabaseAdapter` chosen by engine; `testConnection` is engine-agnostic (builds the adapter, runs its `probe()`). Session/tool code holds the interface, not a concrete class.

Adapter selection resolves through the engine registry (BASED-ENGINE-REGISTRY) rather than a switch in the factory, so adding an engine adds a descriptor rather than editing this seam.

**Acceptance criteria:**
- A config with no `engine` resolves to the MSSQL adapter; the full existing suite stays green (behaviour-preserving)
- A config with `engine: "lancedb"` resolves to the LanceDB adapter
- A config with `engine: "snowflake"` resolves to the Snowflake adapter

### BASED-LANCE-CONNECT: Cloud + local connect and probe
**Applies to:** based (core)
**Test category:** integration

The LanceDB adapter shall connect file-based (uri = a directory) and cloud (`db://slug` + API key from the secret channel + region), and `probe()` reports ok with a LanceDB server string or an error.

A local path that does not exist fails with `Folder not found: "<path>"` and creates nothing, so a typo never becomes a new, empty database. A local directory that exists but contains no entries at all connects as an empty single-db database (the bootstrap path for creating a brand-new database from nothing, BASED-LANCE-CREATE-TABLE). A directory with content but no LanceDB tables anywhere still errors — pointing a connection at an arbitrary populated folder stays a mistake, not an empty database.

**Acceptance criteria:**
- A local dir probe returns `ok: true` with a `serverVersion` matching `/LanceDB/`
- An existing directory with zero entries connects; `listObjects()` returns `[]`
- A path that does not exist → probe `ok: false`, error matches `Folder not found`, and no directory is created
- Cloud connect (opt-in, env-gated `BASED_LANCE_CLOUD_URI`/`_KEY`; self-skips otherwise) connects and lists tables

### BASED-LANCE-BROWSE: List tables, columns (incl. vectors), page rows
**Applies to:** based (core)
**Test category:** integration

The adapter shall list tables (flat, no schemas), map the Arrow schema to `TableColumn` — flagging a `FixedSizeList` column as a vector with its dimension and element type, and every column `isPrimaryKey: false` — and read a page of rows (offset/limit, `orderBy: []` since LanceDB is unordered).

**Acceptance criteria:**
- `listObjects()` returns the seeded table with `type: "table"`; `listSchemas()` is empty
- `getTableColumns` marks the vector column `isVector` with the right `vectorDimension`; no column is a PK
- `readTablePage` returns ≤ pageSize rows; a second page differs

### BASED-LANCE-WIRE: Vector wire summary + column metadata
**Applies to:** based (core)
**Test category:** unit

A vector cell serializes to `{$:"vec", dim, preview}` (a short leading slice) rather than a full embedding, keeping rows small for the grid and the model. `TableColumn` gains optional `isVector`/`vectorDimension`/`vectorMetric`/`elementType`; MSSQL never sets them and its wire format is unchanged.

**Acceptance criteria:**
- A vector value (array, TypedArray, or Arrow `Vector`) → `{$:"vec"}` with `dim` = length and a bounded `preview`
- A scalar value serializes exactly as before

### BASED-LANCE-VECTOR-SEARCH / BASED-LANCE-FTS / BASED-LANCE-HYBRID: Search
**Applies to:** based (core)
**Test category:** integration

The adapter's `search()` method (BASED-LANCE-SEARCH-UNIFIED) supports three modes through one call: nearest-neighbour vector search (`.vectorSearch`, a raw vector or a text query embedded via a configured embedding profile — BASED-LANCE-EMBED-COMPUTE), full-text search over an FTS index (`.fullTextSearch`), and hybrid search (both, fused internally with reciprocal rank fusion). A `where` prefilter predicate is supported uniformly on all three modes. Score columns (`_distance`/`_relevance_score`) come back as ordinary numeric columns.

**Acceptance criteria:**
- Vector search for a row's own vector returns that row first, with a distance column
- Text search returns rows containing the keyword
- Hybrid search returns fused rows with a relevance/score column
- `where` narrows results on all three modes

### BASED-LANCE-SEARCH-UNIFIED: One search pipeline for vector/keyword/hybrid, with optional rerank and score thresholds
**Applies to:** based (core)
**Test category:** integration

`DatabaseAdapter.search(params: SearchParams)` is the single entry point for vector/text/hybrid search, replacing three separate methods. Pipeline: resolve `vector` from `query` via the selected embedding profile if needed (vector/hybrid modes) → fetch `candidatePool` native candidates for the chosen mode (prefiltered by `where`) → if a reranker profile is given, call it with the candidate documents and keep its scores as `_rerank_score`; otherwise sort by whichever native score column is present (`_distance` ascending, anything else descending) → apply `minScore` (drop results scoring worse than a threshold, direction-aware) and `maxScoreGapFromTop` (drop results trailing the #1 result's score by more than this) against the active score column → truncate to `keepSize` (BASED-SEARCH-PARAM-NAMES). `EngineCapabilities.search` (replacing the old `vectorSearch`/`fullTextSearch`/`hybridSearch` flags) gates whether an engine exposes this at all.

**Acceptance criteria:**
- `search({mode:"vector", vector, candidatePool, keepSize})` returns at most `keepSize` rows sorted by ascending `_distance`
- `maxScoreGapFromTop` drops rows whose `_distance` exceeds the top result's by more than the given gap
- `minScore` drops rows scoring worse than the threshold — for `_distance`, where lower is better, that means an upper bound
- A configured reranker profile reorders and truncates results to `keepSize` by `_rerank_score`, independent of the native score order
- `mssqlAdapter.capabilities.search` is `false`; `lanceAdapter.capabilities.search` is `true`
- With `columns`, the result has those columns and the score columns only

### BASED-LANCE-AGENT-SURFACE: Per-connection agent tools + persona + skills
**Applies to:** based (core)
**Test category:** unit + integration

The agent surface is a property of the **connection**, not just the engine.
`agentSurfaceFor(capabilities, deps)` takes the live adapter's `EngineCapabilities` — the only thing
that distinguishes cloud from local from base-folder — and returns the tools, persona fragment, and
skill tags for that connection. `buildAgent` passes `requireAdapter(sid).capabilities`; callers with
no live adapter use `defaultCapabilitiesFor(engine)`.

Two rules govern the surface, and they pull in opposite directions on purpose (see
BASED-AGENT-SURFACE-VARIANT for the variant matrix):

1. **Names are stable.** `read_table`, `count_rows`, `describe_table`, `list_objects`,
   `get_indexes`, `run_query`, `export_data`, `get_connection_info` carry the same name on every
   engine. A chat thread stays coherent when the user switches connections mid-conversation, and the
   model never learns three names for one concept.
2. **Availability and parameters vary, and absence is total.** A capability the connection lacks
   means the tool or parameter is omitted from the schema, never present-and-refusing.

Engine-specific tools remain: LanceDB adds `vector_search`/`text_search`/`hybrid_search` (thin
wrappers over the adapter's unified `search()`) plus `list_search_profiles` and `take_rows`.

`agentSurfaceFor` returns `{tools, briefing, persona, skillTags}`. The system prompt composes as
core + **briefing** (generated, not editable) + persona (editable) + the engine-filtered skill
catalog — see BASED-AGENT-INSTRUCTIONS for why those last two are separate.

**Acceptance criteria:**
- Every variant's surface contains `get_connection_info`, `list_objects`, `describe_table`,
  `read_table`, `count_rows`, `get_indexes`, `export_data`, `load_skill`
- The MSSQL surface has no `vector_search`, no `list_search_profiles`, no `take_rows`; the LanceDB
  surfaces have all three
- No variant's backend surface contains `run_mutation`
- The LanceDB surface carries `skillTags: ["lancedb"]`; `lance-search` appears only in a LanceDB catalog
- The `vector_search` tool runs end-to-end against a live LanceDB table
- The search tools accept `embeddingProfileId`/`rerankerProfileId`/`minScore`/`maxScoreGapFromTop`/
  `candidatePool`/`vectorColumn` and pass them through to `search()`; the vector/hybrid tools carry
  the tuning knobs of BASED-LANCE-SEARCH-KNOBS under one nested `tuning` object

### BASED-AGENT-SURFACE-VARIANT: Tools, parameters, and prose generated from capabilities
**Applies to:** based (core, ui)
**Test category:** unit

`EngineCapabilities` gains everything needed to *generate* the surface rather than describe it in
prose the model must evaluate against a variant it cannot see: `engine`, `variant`
(`mssql` | `lancedb-local` | `lancedb-basefolder` | `lancedb-cloud`), `containers` (base-folder
names), `wherePredicate`, `structuredFilters`, `countRows`, `takeByKey`, `indexIntrospect`. It rides
`/api/session/state` and `/api/session/connect` like the rest of BASED-CAPABILITIES-WIRE.

Every tool description and **capability-briefing** line is generated from that object and must be
**unconditionally true for the connection it was generated for** — no "on local connections…", and
no naming a tool the surface lacks (naming it is itself a suggestion). The briefing is the half of
the prompt that adapts; the persona beside it is fixed and variant-neutral, which is what keeps a
user's custom persona from going stale (BASED-AGENT-INSTRUCTIONS). The `schema` parameter, which
meant either a SQL schema or a base-folder name depending on engine, splits: schema-namespaced
engines (mssql, snowflake) take `schema`, base-folder connections take `folder` (whose description
lists the real folder names), and the other two LanceDB variants take neither.

The engine-varying half of that prose is **data on the engine descriptor**, not a conditional at the
tool site (BASED-ENGINE-REGISTRY): `agentProse` supplies the namespace parameter, the object summary,
the `describe_table` formats and description, the `table` parameter text, the `run_query` prose, and
the index prose. Assembly reads the descriptor rather than comparing an engine id, so an engine
without a descriptor is a compile error instead of silently inheriting LanceDB's tools and persona.

The **frontend** tool map is filtered the same way (`capiToolsFor`): `run_mutation` and `import_csv`
are dropped when `!capabilities.write`. This half was previously unfiltered, and the backend surface
test asserting `not.toContain("run_mutation")` passed while the model was being handed it on every
connection — a test covering half a surface is not covering the surface.

**Acceptance criteria:**
- `run_query` is absent on `lancedb-cloud` and present on the other three variants
- `folder` is a parameter only on `lancedb-basefolder`, on the shared tools *and* the search tools
  (a table name present in two folders was previously unreachable, with no way to disambiguate)
- `read_table` exposes `orderBy`/`filters` only where `structuredFilters`, `where` only where
  `wherePredicate`, and never both
- `export_data` exposes a `sql` source only where `caps.sql`
- The shared tool names are identical across engines (no per-engine aliases)
- No briefing, persona, or tool description names a tool absent from its own surface, for any variant
- Only a base-folder session's briefing mentions `folder.main.table`, and it names the real folders
- The frontend map drops `run_mutation`/`import_csv` when `!write` and keeps them when `write`

### BASED-AGENT-CAPABILITY-DISCOVERY: `get_connection_info` tool
**Applies to:** based (core)
**Test category:** unit

A shared `get_connection_info()` tool reports what the connection is and what it can do: engine,
variant, read-only status, each capability flag, which filtering style applies, the folder namespace
and its qualification rule, the row caps, and the connection's default embedding/reranker profiles
with the embedding dimension. On search-capable connections it also states the search pipeline order.

Without it the agent could only infer its column of the capability matrix from the *shape* of other
tools' output, which meant discovering a limit by hitting it: offering a fix on a read-only
connection, or reaching for SQL on Cloud.

**Acceptance criteria:**
- Present on every variant
- Reports `variant`, `readOnly`, and the capability flags matching the live adapter
- Reports the base folders on a base-folder connection and `null` elsewhere
- Reports the default embedding profile's model and dimension when one is configured

### BASED-INDEX-INTROSPECT: Index metadata on every engine that has it
**Applies to:** based (core, ui)
**Test category:** integration + manual

`DatabaseAdapter.getIndexes?(schema, table)` returns `TableIndex[]` wherever
`capabilities.indexIntrospect` is set, surfaced by `GET /api/session/indexes` — deliberately **not**
gated on `capabilities.script` the way `/table-details` is, because LanceDB has no DDL to script but
very much has indexes. `TableIndex` gains optional vector-engine fields: `distanceType`,
`numIndexedRows`, `numUnindexedRows`, `numIndices`.

On LanceDB these come from `listIndices()` + `indexStats()` — the same round-trip `vectorMetricsFor`
already made for BASED-LANCE-VECTOR-METRIC and from which everything except `distanceType` was
discarded. The cache is now keyed on the whole `TableIndex[]`, so the per-column metric lookup and
the index panel share one memoized call. On SQL Server the index recordset inside `getTableDetails`
is extracted into a shared query + assembler, so the Details panel and the standalone route can never
disagree.

The agent gets a `get_indexes` tool. This is what makes "IVF or HNSW?" a lookup instead of a guess:
`nprobes` only applies to an IVF index and `ef` only to HNSW, so without it the agent sets both and
concludes the knob does nothing. An empty result is reported explicitly, with what it means —
`text_search`/`hybrid_search` cannot run at all without a full-text index — and a non-zero
`numUnindexedRows` is surfaced as a warning, being the usual explanation for "search got slow" or
"search can't find a row I just added".

The Details tab renders the panel for **both** engines (it previously lived inside the mssql-only
`DetailSections`), with vector columns shown when the engine is search-capable, and renders
"no indexes" explicitly rather than hiding the section.

**Acceptance criteria:**
- `getIndexes` reports the seeded FTS index's type and row coverage on a live LanceDB table
- A table with no indexes returns `[]`, not an error
- A second call for the same table is served from the memoized result
- `get_indexes` returns a note explaining the search consequence when the list is empty
- `GET /api/session/indexes` answers 200 on LanceDB (an engine with `script: false`)
- mssql `getIndexes` matches the `indexes` array inside `getTableDetails` for the same table

**Verification procedure (UI):**
1. Open a LanceDB table → Details → the Indexes panel lists type / metric / indexed / unindexed
2. A table with no index shows the explicit "None." line naming the search consequence
3. Open a SQL Server table → Details → the existing Indexes section is unchanged
4. Both show the exact row count in the header next to the column count

### BASED-LANCE-SCAN: Filtered scan, counting, and take-by-key
**Applies to:** based (core, ui)
**Test category:** integration

`readTablePage` accepts a `where` predicate on engines with `capabilities.wherePredicate`;
`countRows(schema, table, {where|filters})` and `takeRows(schema, table, {keyColumn, keys, columns})`
join the adapter interface, surfaced as the `count_rows` and `take_rows` agent tools and the
`/api/session/row-count` route.

This closes the sharpest gap on a LanceDB Cloud connection: with no SQL and no structured filters,
"show me rows where source = 'discord'" had no path except abusing `vector_search` with a throwaway
query — which returns ANN-ordered results, not the rows. `hasMore` also told the agent nothing about
scale, so it could not choose between paging and aggregating or tell the user how large an answer was.

`take_rows` escapes its key literals server-side rather than having the agent write them into a
`where`. Lance predicates are DataFusion-flavoured: a double-quoted name parses as a **string
literal**, not an identifier, so the key column goes bare when it is a plain name and backtick-quoted
otherwise.

**Acceptance criteria:**
- `readTablePage` with `where` returns the matching rows in table order
- `countRows` returns the table total and honours the same predicate
- `takeRows` fetches by key; a quote inside a string key is data, never syntax
- An unknown key column is rejected by name; an empty key list is a no-op, not a full scan
- `take_rows` and the search tools size-bound their rows before returning them
  (BASED-AGENT-TOOL-PAYLOAD-CAP) — document chunks are exactly the wide-text case a row cap misses
- `GET /api/session/row-count` and `table-data?where=` honour the predicate over HTTP

### BASED-LANCE-VECTOR-COLUMN: Targeting one of several embeddings
**Applies to:** based (core, ui)
**Test category:** integration

`SearchRequest.vectorColumn` selects which vector column a vector/hybrid search runs against,
applied via the SDK's `.column()`. Without it LanceDB picks a column itself, so a table with two
embeddings was only reachable through whichever one it happened to pick. The dimension guard
(BASED-LANCE-EMBED-DIM-GUARD) checks the **named** column when one is given — otherwise a query
vector sized for one embedding passes because the other column happens to match. The Data tab's
search controls show a column picker when a table has more than one vector column.

**Acceptance criteria:**
- Naming a vector column searches that column (its own nearest neighbour ranks first)
- A vector sized for a different column fails against the named column's dimension
- Naming a non-vector column fails by name, listing the real vector columns

### BASED-LANCE-EMBED-DIM: Embedding profiles learn their own dimension
**Applies to:** based (core)
**Test category:** integration

`EmbeddingProfile` gains an optional `dimension`, back-filled from the first successful embed:
`resolveEmbeddingProfile` wires an `onDimension` callback that `embedQuery` invokes with the real
output size, and `EmbeddingProfileStore.recordDimension` persists it (idempotent, never throwing — a
failed metadata write must not fail a search). `list_search_profiles` reports it.

Before this the agent had to reason across two tools plus knowledge of model dimensions to avoid a
mismatch: `list_search_profiles` gave the model name, `describe_table` gave the column dimension.
The runtime guard (BASED-LANCE-EMBED-DIM-GUARD) remains the backstop — it catches the mismatch this
lets the agent avoid, and a same-dimension mismatch between different models still cannot be caught
by any check.

**Acceptance criteria:**
- A profile used for a search reports its dimension on the next `list_search_profiles`
- A profile never used reports `dimension: null` rather than a guess

### BASED-SEARCH-PARAM-NAMES: Search parameters named for what they do
**Applies to:** based (core, ui)
**Test category:** unit + integration

`sampleSize` → `candidatePool`, `floor` → `minScore`, `delta` → `maxScoreGapFromTop`, everywhere:
wire type, adapter, server route, agent tools, UI controls, skill, tests. A breaking change to
`/api/session/search`.

The old names misdescribed the behaviour rather than the behaviour being wrong. `sampleSize` reads as
row sampling — with `sample_rows` two tools away — but means a candidate over-fetch pool. `floor`
reads as a lower bound while, for `_distance` where lower is better, it correctly functions as an
upper one; the filtering was always direction-aware, so the parameter was used backwards by anyone
who trusted its name. The vector tuning knobs additionally move under one nested `tuning` object:
Mastra's OpenAI schema-compat layer marks every top-level property required with
`anyOf: [..., null]` (it matches on `provider.includes("openai")`, which the default
`openai-compatible` provider satisfies), and a model under that pressure fills plausible values
rather than nulls — so eight flat knobs produced eight spurious values on tables with no index.

Every search tool states the pipeline order verbatim:
`probe (nprobes/ef) → prefilter (where, unless postfilter) → candidatePool → rerank (rerankTopN) →
threshold (minScore/maxScoreGapFromTop) → k`, with `k` clamped to `candidatePool`.

**Acceptance criteria:**
- The search tools offer `candidatePool`/`minScore`/`maxScoreGapFromTop` and none of the old names
- The tuning knobs are absent from the top level and present under `tuning`; `text_search` has no
  `tuning` object at all
- Filtering behaviour is unchanged by the rename (same rows kept for the same thresholds)

### BASED-AGENT-SHOW-RESULTS: `show_results` on every connection
**Applies to:** based (ui)
**Test category:** unit + manual

The frontend `open_query_tab` becomes `show_results`, present on every variant and dispatching on
capability: with `sql` it opens a query tab and runs it; with `table` (and optional `where`) it opens
that table's Data tab through `openTableTabWithQuery`, pre-filtered, with the predicate shown as a
clearable chip so a filtered grid never looks like the whole table.

It must not simply disappear on SQL-less connections. Dropping it there would strip the "rows land in
a real grid, don't paste them into chat" norm from `GENERIC_CORE` exactly where the agent also cannot
aggregate — every Cloud answer would degrade to rows in chat.

**Acceptance criteria:**
- Present on both a writable SQL connection and a read-only SQL-less one
- Accepts both a `sql` source and a `table`+`where` source; neither is required
- `open_query_tab` no longer exists

**Verification procedure:**
1. On a LanceDB Cloud connection ask "show me rows where source = 'discord'" → the rows land in a
   Data-tab grid with a `where …` chip, not in chat
2. Clear the chip → the unfiltered page returns
3. On a SQL connection the same request still opens and runs a query tab

### BASED-LANCE-UI: Engine selector, vector display, read-only browse, SQL gating
**Applies to:** based (ui)
**Test category:** manual

The connection dialog gains an Engine selector (SQL Server / LanceDB); LanceDB shows a Cloud/Local mode with URI/region/API-key or a directory path (SQL fields hidden), plus the connection's embedding/reranker profile pickers (BASED-LANCE-CONN-DEFAULT-PROFILES). Vector columns render as `vector[dim] type`; vector cells render as `vec[dim] [v0, v1, …]`. LanceDB tables (no PK) browse read-only. The SQL editor / new-query affordance is hidden for LanceDB **Cloud** connections only — local connections have a SQL editor via the embedded DuckDB (BASED-LANCE-SQL / BASED-LANCE-SQL-GATING). SQL-tab and Data-tab-search gating are both driven by the real `EngineCapabilities` from the connection response (BASED-CAPABILITIES-WIRE), not a hardcoded `engine === "mssql"` check.

**Verification procedure:**
1. New connection → Engine: LanceDB → Local → set a directory with a LanceDB table → Test → ok → Save
2. Connect → object tree lists tables (no schemas/procs) → open one → the vector column shows `vector[dim]`; the grid is read-only; cells show `vec[dim] […]`
3. The "+" new-query button is present for a local LanceDB connection and absent for a Cloud one (BASED-LANCE-SQL-GATING)
4. Open the Capi rail → "find rows similar to X" → the agent calls `vector_search`/`hybrid_search` with no `embeddingProfileId` (the connection's profile supplies it) and renders results (needs a healthy model backend); "what rerankers do I have?" → it calls `list_search_profiles` and names them without inventing ids

### BASED-CAPABILITIES-WIRE: Real EngineCapabilities exposed end-to-end
**Applies to:** based (core, ui)
**Test category:** manual

`GET /api/session/state` and `POST /api/session/connect`'s responses both carry `capabilities: EngineCapabilities | null` — the live adapter's full capability object, or `null` when disconnected. Alongside `{sql, search, write, orderedBrowse, script, relations}` it carries the fields BASED-AGENT-SURFACE-VARIANT generates the agent surface from (`engine`, `variant`, `containers`, `wherePredicate`, `structuredFilters`, `countRows`, `takeByKey`, `transactions`, `indexIntrospect`), so the UI, the server routes, and the agent all gate on one object rather than three parallel notions of what an engine can do. The frontend store keeps a `capabilities` field set from every connect response and resets it to `null` on disconnect; `TableDetailsView`'s SQL-tab gate and index panel, `TableDataGrid`'s Browse/Search toggle, `TabStrip`'s "+" new-query button, the store's `newQueryTab` guard and its index/row-count fetches, and the frontend agent tool map (`capiToolsFor`) all read it instead of hand-rolling `engineOf(conn) === "mssql"`. (Capabilities may be **dynamic per config**: the Lance adapter reports `sql: true` locally and `false` on Cloud.)

**Verification procedure:**
1. Connect to a SQL Server connection → the SQL tab is visible, no Search toggle appears in the Data tab
2. Connect to a LanceDB Cloud connection → the SQL tab is hidden, a Browse/Search toggle appears in the Data tab; a local LanceDB connection shows both
3. Disconnect → reconnecting to either engine re-derives the gating correctly (no stale capabilities from the prior connection)
4. On a read-only connection, ask the agent to change a row → it says the connection is read-only without proposing a mutation card (BASED-AGENT-SURFACE-VARIANT)

### BASED-LANCE-EMBED-PROFILES: Named, user-configured embedding profiles
**Applies to:** based (core, ui)
**Test category:** manual

Users configure one or more named embedding profiles (`name`, `baseUrl`, `model`, optional API key) pointing at any OpenAI-compatible `/v1/embeddings` endpoint (LM Studio, OpenAI, etc.), CRUD'd via `GET/POST /api/embedding-profiles` and `DELETE /api/embedding-profiles/:id`, persisted in `embedding_profiles` (metadata) + Credential Manager (API key, keyed by profile id, `embed:` prefix). A search picks one via `embeddingProfileId`, or inherits the connection's (BASED-LANCE-CONN-DEFAULT-PROFILES). The Search settings tab is CRUD only — it has no "default" affordance, because the default belongs to a connection. Deleting a profile also clears it from every connection that named it.

**Verification procedure:**
1. Settings (gear icon) → Search tab → Embedding profiles → Add → name it, point `baseUrl` at a running LM Studio embeddings endpoint, set the model id → Save
2. The profile appears in the Data tab's Search toolbar's embedding-profile dropdown for a LanceDB table, and in the connection dialog's "Embedding profile" picker
3. Editing the profile with a blank API key field keeps the previously stored key; Delete removes it from both the list and Credential Manager
4. Delete a profile that a connection used as its default → editing that connection shows "None" for it

### BASED-LANCE-RERANK-PROFILES: Named, user-configured reranker profiles
**Applies to:** based (core, ui)
**Test category:** manual

Users configure one or more named reranker profiles (`name`, `baseUrl`, optional `model`, optional API key, optional `api`, optional `instruction`), CRUD'd via `GET/POST /api/reranker-profiles` and `DELETE /api/reranker-profiles/:id`, persisted the same way as embedding profiles (`reranker_profiles` table + Credential Manager `rerank:` prefix). `api` selects the endpoint shape: `"rerank"` (default, and what legacy api-less rows mean) is a generic Cohere/TEI-shape rerank endpoint (`POST {baseUrl}/rerank {query, documents, top_n?} -> [{index, relevance_score}]`); `"openai"` is an OpenAI-compatible chat-completions endpoint scored via yes/no logprobs (BASED-LANCE-RERANK-OPENAI), for which the profile form requires `model` and offers the `instruction` override. A search picks a profile via `rerankerProfileId` plus optional `rerankerOptions` (`topN`, `temperature`). A connection may name a reranker as its default (BASED-LANCE-CONN-DEFAULT-PROFILES); that seeds the Data tab's picker but is never auto-applied to an agent search. Deleting a profile also clears it from every connection that named it.

**Verification procedure:**
1. Settings → Search tab → Reranker profiles → Add a profile pointing at a running rerank server → Save
2. Run a search in the Data tab with that reranker selected → results are reordered/truncated by `_rerank_score` instead of the native distance/relevance score
3. Add a second profile with API = "OpenAI chat completions (yes/no logprobs)", Base URL = an LM Studio `…/v1` running a non-thinking Qwen3-Reranker GGUF, Model = its LM Studio identifier → run the same search with this profile → rows carry `_rerank_score` in (0,1) and the order changes vs. the native score
4. Editing either profile with a blank API key keeps the stored key; a legacy profile (saved before `api` existed) still calls `POST {baseUrl}/rerank`
5. With a reranker selected, the search toolbar shows a "Rerank col" picker listing the table's string columns (default "auto" = the content-column heuristic); picking one sends it as `rerankTextColumn` and the rerank documents come from that column

### BASED-LANCE-CONN-DEFAULT-PROFILES: Per-connection default search profiles
**Applies to:** based (core, ui)
**Test category:** integration (resolution, persistence, delete sweep, route fallback); manual (connection dialog pickers + prefill, Data-tab preselect)

A LanceDB connection carries an optional default embedding profile and default reranker profile (`ConnectionConfig.defaultEmbeddingProfileId` / `defaultRerankerProfileId`, set in the connection dialog). The scope is deliberately the **connection**, not app-wide settings: which embedding model to use is a property of how that dataset's vectors were built, and a global default would silently reuse one model across datasets built by different pipelines — where a *same-dimension* mismatch returns plausible garbage that no dimension check can catch. There is no app-level default; instead a **new** connection prefills the embedding picker when exactly one embedding profile exists (the single-endpoint case), and never prefills on edit.

Resolution, in both the agent tools and `POST /api/session/search`, is: explicit id from the caller → the connected connection's default → none. The connection is re-read per call, so editing it applies without reconnecting and a mid-session connection switch never carries the previous default over. The two ids fail differently on purpose: an explicit unknown id throws `Unknown embedding profile: <id>` (a caller naming something that doesn't exist, usually the model), while a **dangling** default resolves to no profile so the caller gets the actionable "configure one" guidance. Deleting a profile sweeps it off every connection that named it (`ConnectionStore.clearSearchProfileRefs`).

The embedding default is applied automatically; the reranker default is **not** applied to an agent search — on the `openai` api it costs one chat completion per candidate (up to `candidatePool` per search), so the agent must pass `rerankerProfileId` explicitly (it learns the id from BASED-LANCE-PROFILE-DISCOVERY). The Data tab seeds both of its pickers from the connection's defaults, so an absent id on the route means the user chose "None" and is honored; that panel never re-seeds once the user has touched either dropdown.

**Acceptance criteria:**
- Agent `vector_search` with `query` and no `embeddingProfileId`, connection default set → results ranked by that profile's embedding
- Connection default pointing at a deleted profile → the "no embedding profile" guidance, not `Unknown embedding profile`; an explicitly-passed unknown id still throws by name
- After `DELETE /api/embedding-profiles/:id` (or the reranker equivalent), no connection JSON still names it; other connections' unrelated references are untouched
- Connection reranker set, no `rerankerProfileId` passed → the result carries no `_rerank_score` and the rerank endpoint is never called; passing the id explicitly does rerank
- `POST /api/session/search` with no `embeddingProfileId` embeds via the connected connection's default

**Verification procedure (UI half):**
1. Settings → Search → add one embedding profile → New connection → Engine: LanceDB → the "Embedding profile" picker is prefilled with it; add a second profile and create another connection → no prefill
2. Edit an existing LanceDB connection → pick an embedding profile and a reranker → Save → reopen → both persisted; switch Engine to SQL Server and back → the pickers are absent for SQL Server
3. Connect → open a table with a vector column → Data tab → Search → both dropdowns are seeded from the connection; set the reranker to "Reranker: none" and run → no `_rerank_score` column appears (the connection default does not come back)
4. Edit the connection to a different embedding profile while the Data tab stays open → a fresh search in an untouched panel picks it up without reconnecting

### BASED-LANCE-PROFILE-DISCOVERY: The agent can enumerate search profiles
**Applies to:** based (core)
**Test category:** unit (surface membership) + integration (output shape)

The LanceDB agent surface exposes `list_search_profiles` (no input), returning `{embedding: [{id, name, model, isConnectionDefault}], reranker: [{id, name, model, api, isConnectionDefault}]}`. It exists because profile ids are uuids the model cannot guess and the persona tells it to ask rather than assume a reranker exists — without it, it can do neither. No API key material is returned in any form. Absent from the MSSQL surface (no search there).

**Acceptance criteria:**
- Present in the LanceDB toolset, absent from the MSSQL toolset
- With two embedding profiles and one reranker configured, all three are returned, with the connection's defaults flagged `isConnectionDefault: true` and the others `false`
- The serialized result contains no API key and no `apiKey` field
- A reranker profile saved before `api` existed reports `api: "rerank"`

### BASED-LANCE-EMBED-DIM-GUARD: Query-vector dimension checked against the column
**Applies to:** based (core)
**Test category:** integration

Before querying, `search()` compares the query vector's length against the table's vector columns' `vectorDimension` (already known from BASED-LANCE-BROWSE) and throws if it matches none: `Query vector has N dimensions but the "<col>" column of <table> holds M.`, naming the embedding profile's model when the vector came from one. This replaces LanceDB's own `No vector column found to match with the query vector dimension: N`, which names neither the column nor the model — exactly what you need when a connection's default profile points at the wrong model. Applies equally to a caller-supplied raw vector. A table with no vector column is left to LanceDB (nothing to compare against).

**Acceptance criteria:**
- A raw `vector` whose length matches no vector column throws, naming the column, its dimension, and the produced dimension
- An embedded query of the wrong size additionally names the profile's `model`
- A correctly-sized vector behaves exactly as before
- A table with no vector column produces LanceDB's own error, not the guard's

### BASED-LANCE-RERANK-OPENAI: OpenAI chat-completions scoring mode (yes/no logprobs)
**Applies to:** based (core)
**Test category:** integration

When a resolved reranker profile has `api: "openai"`, the rerank step scores each candidate with one `POST {baseUrl}/chat/completions` request instead of a single `/rerank` call — the Qwen3-Reranker scheme: the model judges yes/no and relevance is the two-token softmax over the yes/no logprobs of the first generated token. Requests carry the Qwen judge system prompt, a user message `<Instruct>: {instruction}\n<Query>: {query}\n<Document>: {document}` (instruction defaults to "Given a web search query, retrieve relevant passages that answer the query", overridable per profile), `model`, `max_tokens: 1`, `temperature: 0`, `logprobs: true`, `top_logprobs: 20`, and `authorization: Bearer` when the profile has a key. Calls are bounded to 8 concurrent. The result shape is identical to the `rerank` api (same `RerankResult[]`, same `_rerank_score` pipeline); `rerankerOptions.topN` is applied based-side (sort desc, slice) mirroring Cohere `top_n`; `rerankerOptions.temperature` is a documented no-op in this mode. Transient per-document failures (5xx, network error, or a 200 response missing `logprobs` — all observed intermittently from LM Studio under concurrent load) get one retry after a short backoff; if the retry also fails transiently, that document scores 0 and the search still completes. 4xx responses are misconfiguration and fail the rerank immediately, with any HTML error body stripped to text and truncated before it reaches the error message (both api paths).

**Acceptance criteria:**
- One chat-completions request per candidate document, each with the prompt/body shape above; results reorder by `_rerank_score`
- Score = `pYes / (pYes + pNo)`, summing probability over all case/whitespace token variants of "yes"/"no" in `top_logprobs`; "no" absent from the returned top-k → score falls back to raw `pYes`; neither present → that document scores 0
- `rerankerOptions.topN` truncates the scored set to the top N even when `keepSize` is larger
- A missing-logprobs or 5xx response for a single document is retried once, then degrades that document to score 0 without aborting the search; healthy documents are not retried
- Only when **no** document could be scored does the search fail: a server that never returns logprobs → descriptive error mentioning logprobs support
- Every document scoring neither yes nor no (e.g. a thinking-enabled chat template emitting `<think>`) → descriptive error suggesting a non-thinking template
- A 4xx response fails immediately (no retry/degrade) on both api paths, with HTML error bodies reduced to their text in the message

### BASED-LANCE-RERANK-PIPELINE: External rerank is a separate, optional step from LanceDB's internal RRF
**Applies to:** based (core)
**Test category:** integration

`search()`'s reranker profile step is a based-side, always-optional, always-external post-processing pass — distinct from the `RRFReranker` LanceDB's own `hybrid` mode uses internally to fuse vector+FTS candidates (which is never itself user-configured). When a reranker profile is given: build one "document" string per candidate — from `rerankTextColumn` when supplied, else a heuristic: a conventionally-named content column (`text`, `content`, `body`, `document`, `chunk`, `passage`, `summary`, `description`, `message`, case-insensitive) if present, else the string column with the longest values across the sampled candidates (so an id/ref column that happens to sort first can't win), else the first non-vector column. Document text is capped at 6000 characters before sending (over-long documents overflow small local rerankers' context windows, which then silently return no logprobs). POST the documents to the profile's rerank endpoint, attach the returned scores as `_rerank_score`, and resort/truncate by that score — for any of the three search modes, not just hybrid.

**Acceptance criteria:**
- A reranker profile applied to a plain `text` or `vector` search (not just `hybrid`) reorders results by `_rerank_score`
- With no reranker profile, `hybrid` mode still fuses vector+FTS via LanceDB's internal RRF exactly as before
- The rerank HTTP call handles both `{results:[...]}` (Cohere) and a bare-array response shape, and both `relevance_score`/`score` field names
- A table whose first string column is an id/ref still sends the conventionally-named content column (e.g. `text`) as document text; with no conventional name, the string column with the longest sampled values wins; explicit `rerankTextColumn` always overrides the heuristic
- Documents sent to the rerank endpoint are truncated to 6000 characters

### BASED-LANCE-SEARCH-KNOBS: Vector-query tuning knobs end-to-end
**Applies to:** based (core)
**Test category:** integration

`SearchRequest` gains the Lance SDK's vector-query tuning knobs — `distanceType`
(`l2|cosine|dot`), `nprobes`, `refineFactor`, `ef`, `postfilter`, `bypassVectorIndex`,
`distanceRangeLower`/`distanceRangeUpper` — applied by the adapter (`applyVectorKnobs`) in the
vector branch and in the hybrid branch (after `.nearestTo`, before the RRF `.rerank`). They are
vector/hybrid-only: any of them combined with `mode: "text"` throws a descriptive error before
querying. The HTTP route (`POST /api/session/search`) forwards them via its existing spread.
The agent search tools split their option fields: `vector_search`/`hybrid_search` expose all eight
plus `rerankTopN`/`rerankTemperature`/`rerankTextColumn` (mapped to the adapter's existing
`rerankerOptions`/`rerankTextColumn`); `text_search` exposes the rerank fields but none of the
vector knobs (schema-level omission beats a runtime error). Deliberately not exposed:
`fastSearch()` (silently drops unindexed rows — a recall footgun), `minimumNprobes`/
`maximumNprobes` (near-duplicates of `nprobes`), `explainPlan()` (a diagnostic, not a search
parameter — future work).

**Acceptance criteria:**
- `distanceRangeLower`/`Upper` bound results on the seeded (unindexed → exact search) table; `postfilter: true` with a selective `where` returns no more rows than the prefiltered equivalent
- `nprobes`/`ef`/`refineFactor`/`bypassVectorIndex` on an unindexed table do not error (flat-search no-ops)
- Any vector-only knob with `mode: "text"` errors descriptively without querying
- Agent `vector_search` forwards `rerankTopN` to the rerank endpoint as `top_n` (observed by a fake rerank server)
- `text_search`'s input schema contains no vector-knob fields

### BASED-LANCE-VECTOR-METRIC: Vector index metric surfaced on columns
**Applies to:** based (core)
**Test category:** integration

`getTableColumns` populates `TableColumn.vectorMetric` for an ANN-indexed vector column from
`Table.listIndices()` + `indexStats().distanceType` (normalized to `l2|cosine|dot`; anything else
or an unindexed column stays `null`). The lookup is memoized per `${schema}/${table}` for the
connection's lifetime (cleared on `disconnect()`) — `getTableColumns` runs on every page read and
search, and index metadata doesn't churn mid-session. Any introspection failure degrades to
`null`, never an error.

Since BASED-INDEX-INTROSPECT the memoized value is the full `TableIndex[]` rather than a
column→metric map: the same round-trip already fetched `indexType`, `numIndexedRows`, and
`numUnindexedRows` and discarded them. The metric here is derived from that shared cache, so the
per-column lookup and the index panel cost one call between them.

**Acceptance criteria:**
- An indexed vector column reports the index's metric; unindexed columns report `null` *(test creates a small IVF index; self-skips if index training fails on the small fixture)*
- A second `getTableColumns` call for the same table does not re-run the index introspection (memoized)

### BASED-LANCE-SEARCH-UI: Data tab Browse/Search toggle and controls
**Applies to:** based (ui)
**Test category:** manual

For a LanceDB table (gated on `capabilities.search`, BASED-CAPABILITIES-WIRE), the Data tab leads with rows. The browse toolbar holds a "Search rows…" field with the `Ctrl+F` hint; a click on it, or `Ctrl+F` with focus in the Data tab, opens the search row and focuses its query. The search row holds: a mode selector (Keyword/Vector/Hybrid — "Keyword" is the one name for full-text search, on the button, in the menu, and in the tooltip "Keyword — full-text search (BM25)"), a query text input, an embedding-profile picker (hidden in text mode), a reranker-profile picker with `top_n`/`temperature` inputs, `pool`/`keep`/`min score`/`max gap` number inputs (BASED-SEARCH-PARAM-NAMES), a vector-column picker on tables with more than one embedding (BASED-LANCE-VECTOR-COLUMN), a `where` prefilter text input, and Run/Clear buttons. Results render read-only through the same grid component used for browsing, by normalizing the `SearchRows` response into a `TablePage`-shaped value (every column comes back `isPrimaryKey: false`, so the grid's existing PK-based edit gate makes results read-only with no additional logic).

**Modes the table can run:** On LanceDB, Text and Hybrid need a full-text (FTS/INVERTED) index, from the tab's index list. On PostgreSQL they need a text or tsvector column; Vector and Hybrid need a vector column. The mode control is a menu button ("Keyword ▾"); a mode the table cannot run is a disabled menu item with the reason under its label, and arrow keys skip it. When the index list or the page is not loaded yet, the mode stays on. Until the user picks a mode, the opening mode follows BASED-LANCE-SEARCH-DEFAULT; if the selected mode becomes blocked, it moves to the first mode the table can run. A table that can run none shows the field as a disabled "No search index", with the reason in its tooltip. Vector or Hybrid with no embedding profile shows "Choose embedding profile" in place of Run: it opens Tuning and focuses the Embedding picker; with no profiles at all, "Add embedding profile" opens Settings on Search. Run uses the shared green Run style.

**Layout:** before a search, the Data tab has one toolbar row (paging, row range, the search field, edit actions, export). The search row holds only the mode menu, the query input, **Run**, the result count, a **Tuning** disclosure, a ? help button (BASED-HELP-DOCS), and ✕. There is no separate Clear: ✕ or `Esc` in the query closes search, clears the result, and returns to the browse row. When a result reaches the Keep limit, the count reads "10 rows (top 10)", with a tooltip pointing at Keep. The mode menu opens rightward from its button, over the work area. Whether search is open is part of the tab's grid session (BASED-TABLE-EDIT-RETAIN), so it survives a view switch. The row wraps instead of overflowing, so Run stays visible at 1024px with the Capi rail open. Tuning holds every other control, each with a visible label (Where, Keep, Embedding, Vector column, Min score, Max gap, Reranker, Rerank column, Top n, Temperature, Pool). Keep shows in every mode and is always sent; without a reranker the pool grows to at least Keep, because core caps Keep at the pool. Collapsed, Tuning shows each non-default value as a chip ("min score 0.5 ✕"); ✕ resets that one value; the toggle shows the chip count. The open/closed state lasts for the window's session. The Data view's edit actions (+, Import CSV, Delete row, Review SQL, Commit, Discard) are hidden when the table, the view, or the connection (`capabilities.write` false) cannot be edited. A view or a table with no primary key gets one line saying why; a read-only connection gets none, because the status bar already shows "read-only". The Tuning **Where** example comes from the table and starts with "e.g.": `e.g. <first numeric column> > 0`, else `e.g. <first text column> = '…'`, else no example. Results draw scores and matches per BASED-LANCE-SEARCH-SCORE.

**Verification procedure:**
1. Open a LanceDB table's Data tab → one toolbar row with the "Search rows…" field; `Ctrl+F` (or a click on the field) opens the search row with the query focused; `Esc` returns to the browse row
2. Pick Vector in the mode menu, enter a query, pick an embedding profile under Tuning, Run → results render in the grid, read-only
3. ✕ → the original paginated rows reappear unaffected
4. Set `min score`/`max gap`/`pool`/`keep` and rerun → the result count and order change accordingly; collapse Tuning → each set value shows as a chip; ✕ on one resets only it
5. At 1024px wide with the Capi rail open → Run is visible without sideways scroll
6. On a read-only connection → no Review SQL / Commit / Discard and no read-only note in the toolbar; the status bar shows "read-only"
7. A table with no full-text index → Text and Hybrid are disabled menu items that say why; a table with no vector column → Vector and Hybrid are disabled; a table with neither → the field reads "No search index" and is disabled
8. Vector mode with no embedding profile → "Choose embedding profile" in place of Run opens Tuning on the Embedding picker; with no profiles at all, "Add embedding profile" opens Settings → Search
9. A search error shows its headline with "Full error" behind it (BASED-ERROR-HEADLINE)

### BASED-LANCE-SEARCH-SCORE: Search results show their score and their match
**Applies to:** based (ui)
**Test category:** unit (`unit.searchDisplay.test.ts`) + manual

In search results, the engine's score columns (`_score`, `_distance`, `_relevance_score`,
`_rerank_score`, per `SCORE_COLUMN`) show 3 significant figures, right-aligned, over a thin bar whose
length is the value divided by that column's largest absolute value. After a Keyword or Hybrid
search, each whole-word, case-insensitive match of a query term in a text cell's first line gets a
tinted mark behind it. Query terms are the query's words of 2 or more letters, without AND/OR/NOT
and repeats. Only the drawing changes: Copy, Export, and the data keep the full values.

**Acceptance criteria:**
- `formatScore`: 0.123456789 → "0.123"; 12.3456 → "12.3"; 1234.5 → "1230"; 0.5 → "0.5"
- `SCORE_COLUMN` matches the four score names and not `score` or `_rowid`
- `queryTerms('Refund "late" AND a refund')` → `["refund", "late"]`
- `matchRanges("Refunds: refund the late fee. Late!", ["refund", "late"])` → `[[9,15],[20,24],[30,34]]`
- No terms → no ranges

**Verification procedure:** on a table with a full-text index, run a Keyword search for two words →
`_score` shows 3 figures with a bar; both words are marked in the text columns; Copy a score cell →
the full value.

### BASED-LANCE-SEARCH-DEFAULT: The Data tab opens search on a mode that can run
**Applies to:** based (ui)
**Test category:** unit (`unit.searchDefault.test.ts`)

`defaultSearchMode({ hasFts, hasVectorColumn, hasEmbeddingProfile })` (`ui/src/lib/searchDefault.ts`) picks the opening mode: Vector when a vector column and an embedding profile both exist; else Text when a full-text index exists; else Vector when a vector column exists (the profile action shows); else null. A null capability (not loaded yet) counts as available. The rule applies only until the user picks a mode.

**Acceptance criteria:**
- Vector column + FTS + profile → `vector`
- Vector column + FTS, no profile → `text`
- Vector column, no FTS, no profile → `vector`
- FTS only → `text`
- Neither → `null`
- Both capabilities unknown, no profile → `text`

### BASED-LANCE-SEARCH-PROFILES-UI: Search tab in the settings popover
**Applies to:** based (ui)
**Test category:** manual

The settings dialog (gear icon in the left rail, `ThemePicker`) lists four sections — General, Theme, Search,
Agent (`BASED-AI-PROVIDER-PROFILES`) — as a vertical `Tabs` side list (Up/Down keys), at a fixed size
(min(80vw, 960px) × min(640px, 85vh)) that does not change or move when switching sections; a section
taller than that scrolls internally. General's dropdowns are at most 280px wide. The Search tab lists
embedding and reranker profiles with inline Add/Edit/Delete forms (`name`/`baseUrl`/`model`/API key,
blank key on edit = keep stored). The tab is CRUD only — it carries no active/default marker (unlike
the Agent tab's profiles), just a line pointing at the connection dialog as where a profile is chosen
for use (BASED-LANCE-CONN-DEFAULT-PROFILES).

**Verification procedure:**
1. Click the gear icon → Search tab → Add an embedding profile and a reranker profile
2. Both appear in the Data tab's Search toolbar dropdowns for a LanceDB table, and in the connection dialog's profile pickers; no row in the Search tab is clickable-to-activate
3. Edit a profile leaving the API key blank → the previously stored key is preserved (verified by the search still authenticating successfully)
4. Switch between General/Theme/Search/Agent repeatedly → the popover's width and height never change; a tab whose content overflows the fixed height scrolls internally instead of resizing the popover

### BASED-LANCE-FOLDER-BROWSE: native folder picker for the local directory path
**Applies to:** based
**Test category:** manual

The LanceDB connection dialog's Local-mode directory-path field has a Browse button that opens a native OS folder picker and fills the field with the chosen path, instead of requiring the path to be typed by hand. Not shown in Cloud mode (the field there is a `db://slug` URI, not a filesystem path).

**Verification procedure:**
1. New connection → Engine: LanceDB → Mode: Local → click Browse next to the directory-path field
2. A native folder-picker dialog opens; selecting a folder fills the directory-path field with its full path
3. Switch Mode to Cloud → the Browse button is gone; the field is a plain URI text input

### BASED-LANCE-BASEFOLDER: base-folder auto-detect, flattened into the explorer
**Applies to:** based (core)
**Test category:** integration

On a local connect, if the target directory has no LanceDB tables directly but contains subdirectories that are themselves valid LanceDB databases (each opens successfully and has at least one table), `based` treats it as a base folder: every such subdirectory is opened, and their tables are flattened into `listObjects()` with `schema` set to the owning subfolder's name — reusing the existing schema field/filter rather than adding a new UI concept. `listSchemas()` lists the subfolder names, so the Object Explorer's existing schema filter selects one folder's tables. If neither the directory itself nor any subdirectory is a valid LanceDB database, `connect()` throws a descriptive error.

**Acceptance criteria:**
- A directory with tables at its top level behaves exactly as before (single database); `listSchemas()` returns `[]`.
- A directory with 2 subfolders, each a valid LanceDB directory with one table, connects successfully; `listSchemas()` returns both subfolder names; `listObjects()` returns both tables with `schema` set to their owning subfolder.
- `getTableColumns`/`readTablePage` given a `schema` route to that subfolder's table.
- `vectorSearch`/`textSearch`/`hybridSearch` given a table name that's unique across subfolders resolve it automatically; a name present in zero subfolders throws a "not found" error; a name present in more than one subfolder throws an "ambiguous" error naming the conflicting folders.
- A non-empty directory with no LanceDB tables anywhere (not at the top level, not in any subfolder) makes `connect()` throw a descriptive error rather than silently connecting to nothing. (A truly empty directory instead bootstraps as an empty database — BASED-LANCE-CONNECT.)

### BASED-LANCE-EMBED-COMPUTE: based-side embeddings
**Applies to:** based (core)
**Test category:** integration

`based` computes query embeddings itself rather than relying on LanceDB's native registered-embedding-function mechanism (which requires per-table setup outside based on a per-table basis). When `search()` is called in `vector`/`hybrid` mode with a `query` string and no raw `vector`, and an `embeddingProfile` is resolved (from a user-configured `EmbeddingProfile`, BASED-LANCE-EMBED-PROFILES), `embedQuery()` calls the profile's OpenAI-compatible `/v1/embeddings` endpoint via `@ai-sdk/openai-compatible`'s `embeddingModel()` + `ai`'s `embed()`, and the resulting vector is passed to LanceDB's `vectorSearch`/`nearestTo`. With no embedding profile (neither named by the caller nor inherited from the connection, BASED-LANCE-CONN-DEFAULT-PROFILES) and no raw vector, the call errors with a message pointing at the alternatives (set the connection's profile, pass a profile id, or supply a vector). The table's columns are read *before* embedding so the produced vector can be dimension-checked (BASED-LANCE-EMBED-DIM-GUARD).

**Acceptance criteria:**
- `vector`/`hybrid` mode with `query` + a resolved embedding profile computes a vector and returns results ranked by it
- `vector`/`hybrid` mode with `query`, no embedding profile, no connection default, and no raw `vector` throws a descriptive error rather than silently misusing the text as a vector

### BASED-LANCE-CREATE-TABLE: Create an empty LanceDB table (and database)
**Applies to:** based (core)
**Test category:** unit + integration

`EngineCapabilities` gains `createTable: boolean` — true on local LanceDB connections (`!isCloud()`), false on cloud (untestable here; the SDK supports it) and on SQL engines (they create tables through `run_mutation` DDL). It is deliberately **not** `write`: rows stay read-only on Lance connections, and flipping `write` would switch on `run_mutation`/`import_csv`/grid-edit, none of which Lance can honour.

`LanceDbAdapter.createTable({name, folder?, columns})` creates an **empty** table via the SDK's `createEmptyTable` with an explicit schema — never from seed rows (row inference maps every JS number to Float64 and errors on dates, and with no delete in this build a junk seed row would be permanent). The schema is built by a pure `buildLanceSchema(columns)` (`core/src/db/lanceSchema.ts`) that maps a closed column-spec set — `string | int | float | bool | date | vector(dim)` — to a *structural* `SchemaLike` (string type names plus `{typeId: 16, listSize: dim}` for vectors), keeping the adapter free of an `apache-arrow` import. Validation: at least one column, unique identifier-charset names, vector `dim` 1–8192 required iff type is vector. `date` maps to `datemillisecond` (the SDK's sanitizer has no timestamp string name).

Targeting: single-db connections create at the root; base-folder connections create in the named `folder` — an existing subfolder, or a **new** one (creating a database), guarded against Lance's reserved directory names and `.lance` suffixes. Creation uses `mode: "create"` so an existing table name errors rather than overwriting. After a create, the adapter updates its base-folder snapshot and closes the DuckDB SQL bridge so the next SQL/LSP call re-attaches (a new folder needs a new ATTACH). Known limitation: other windows' sessions keep a stale explorer snapshot until they reconnect. Concurrent creates from another process surface as the SDK's commit-conflict error, passed through.

`POST /api/session/create-table` runs it for the dialog (rejected with 400 when `capabilities.createTable` is false) and records a history row.

**Acceptance criteria:**
- `buildLanceSchema` maps each supported type to the expected Arrow type name and a vector spec to `FixedSizeList[dim]<Float32>`; duplicate/invalid names, empty columns, and missing/out-of-range `dim` throw
- Creating a table with scalar + vector columns in a temp dir yields an empty table whose `getTableColumns` reports the vector column with the right dimension; `listObjects()` includes it without reconnecting
- Creating the same name again errors (no overwrite)
- On a base-folder connection, creating into a new folder name creates the folder-database and `listSchemas()`/`listObjects()` include it
- `/api/session/create-table` on an engine without `createTable` → 400
- The DuckDB bridge sees the new table on the next SQL call (bridge reset)

### BASED-LANCE-CREATE-TABLE-UI: New Table dialog and entry points
**Applies to:** based (ui)
**Test category:** manual

A New Table dialog (table name; target folder on base-folder connections — an existing folder or a new name; column rows with name + type from the supported set and a dimension for vectors) posts to `/api/session/create-table` and refreshes the explorer on success. Entry points, both gated on `capabilities.createTable`: a "+" icon button in the Object Explorer's Tables group header, and a "New table…" item in the connection row's context menu (LeftRail) for the active, connected connection.

**Verification (manual):**
1. Connect to a local LanceDB directory; the Tables group header shows a "+" button and right-clicking the active connection row offers "New table…"
2. Create a table with a string column and a vector(4) column → it appears in the explorer without reconnecting; its Data tab opens empty
3. On a base-folder connection, type a new folder name → the folder appears as a schema and the table under it
4. On SQL Server / Snowflake / (future) Lance cloud connections, neither entry point renders

### BASED-AGENT-LANCE-CREATE: create_table proposal tool
**Applies to:** based (core + ui)
**Test category:** unit + integration

The first realization of BASED-AGENT-MUTATION-GATE's "future LanceDB write surface" note: Lance writes are SDK calls, not SQL, so table creation gets its own proposal tool with its own approval card rather than riding `run_mutation`. The same three layers apply:
1. The frontend `create_table` tool (name, folder, columns, reason) is offered only when `capabilities.createTable` is true — `filterToolsByCapabilities` becomes a per-tool required-capability map (`run_mutation`/`import_csv` → `write`, `create_table` → `createTable`)
2. The approval card previews the table name, target folder, and column list; only the user's Approve sends the request
3. `POST /api/agent/create-table` re-checks `approved === true` **and** `capabilities.createTable` server-side, and writes an audit row (kind `mutation`, `approved: true`, a `create table` summary as the sql text) before reporting the outcome

The Lance briefing replaces its flat "read-only, no tool to propose changes" line, when `createTable` is true, with one that stays unconditionally true: rows remain read-only, but `create_table` can propose a new empty table for user approval.

**Acceptance criteria:**
- `create_table` present in the frontend tool map iff `capabilities.createTable`; `run_mutation`/`import_csv` still absent on non-writable connections
- `/api/agent/create-table` without `approved: true` → 400, nothing created, no audit row
- With `approved: true` on a capability-less engine → 400
- With `approved: true` on local Lance → creates the table and writes an audit row with `approved`
- The briefing mentions `create_table` iff the capability is true

## Snowflake engine

### BASED-SNOWFLAKE-ENGINE: Snowflake as a registered engine
**Applies to:** based (core)
**Test category:** integration
**External tests:** requires a live Snowflake account; the suite self-skips when unreachable

`engine: "snowflake"` shall resolve to `SnowflakeAdapter` through the engine registry, with capabilities `{ sql, write, orderedBrowse, script, relations }` true and `{ search, wherePredicate, takeByKey, indexIntrospect }` false.

`indexIntrospect: false` is normative, not an omission: Snowflake has no user-defined indexes, so `get_indexes` shall be **absent** from the agent surface rather than present and answering a question the engine cannot answer. The agent's briefing shall say so and shall not suggest adding an index.

Catalog introspection reads `INFORMATION_SCHEMA` (`SCHEMATA`, `TABLES`, `VIEWS`, `FUNCTIONS`, `PROCEDURES`, `COLUMNS`) plus `SHOW PRIMARY KEYS` / `SHOW IMPORTED KEYS` for constraint-to-column membership. Snowflake's `INFORMATION_SCHEMA` has no `ROUTINES` view (functions and procedures are separate views) and no `KEY_COLUMN_USAGE` (`TABLE_CONSTRAINTS` names constraints but never their columns), so key membership must come from `SHOW`, whose result columns are lower-case and which accepts no binds. Because Snowflake stores unquoted identifiers upper-cased, a caller-supplied name shall be resolved to the stored form before being quoted into any subsequent statement; names shall not be blanket-normalised, which would break genuinely lower-case quoted objects. Paging is `LIMIT … OFFSET …`; counting is `COUNT(*)`. There is no `GO` separator, so `execute()` sends the editor text as one statement (`splitBatches` is not used).

**Acceptance criteria:**
- `probe()` returns `ok` with a `serverVersion` matching `/Snowflake/` and the current user as `identity`
- `listObjects()` returns tables, views, procedures and functions with their schema names; `INFORMATION_SCHEMA` is excluded
- `getTableColumns` reports PK and FK membership; `getRelations` returns FK edges for the ER diagram
- `readTablePage` honours `orderBy` and structured `filters`; `countRows` honours the same filters
- `execute()` streams `resultset`/`rows`/`resultsetEnd`/`done`, and `cancel()` yields `status: "cancelled"`
- `runCommands` commits all-or-nothing and rolls back on error
- A table name in the wrong case still resolves; a genuinely lower-case quoted name is not folded

### BASED-SNOWFLAKE-AUTH: Password, key-pair, and external-browser SSO
**Applies to:** based (core)
**Test category:** integration (password); manual (key-pair, SSO)

The adapter shall authenticate itself rather than through `entra.ts`, which is Azure-only and returns `null` for all three Snowflake auth types. `snowflake-password` → `authenticator: "SNOWFLAKE"` with the password from the connection's secret slot; `snowflake-keypair` → `"SNOWFLAKE_JWT"` with a private-key PEM and optional passphrase; `snowflake-oauth` → `"EXTERNALBROWSER"`, storing no secret.

Because the connection secret channel holds one string per connection id, key-pair auth shall store a JSON blob (`{"key":…,"pass":…}`) in that slot. A plain-string secret in a key-pair connection shall be read as the key with no passphrase rather than failing the connection.

An auth mode may declare `secretMultiline`, and the connection dialog shall then render its secret as a textarea rather than a masked `<input>`. This is a correctness requirement, not cosmetics: a PEM spans lines, and a single-line input drops newlines on paste — silently mangling the key instead of rejecting it. Key-pair is the only such mode today. Key-pair auth is also the supported answer to Snowflake's account-level MFA policy, which rejects password sign-in for service users.

`*.snowflakecomputing.com` is a wildcard onto Snowflake's shared load balancer, so a wrong account identifier resolves in DNS and completes a TLS handshake before the balancer 404s — the driver reports that as a bare `Request to Snowflake failed.` (`401002`), which reads like a network fault. That case shall be reported as an unrecognised account identifier instead, naming the region/cloud form a legacy locator needs; a bare locator only works in AWS us-west-2.

Opening a connection shall settle within a bounded time: on expiry the attempt is torn down and reported as an error rather than left pending. The driver cannot provide this — its `timeout` option bounds one HTTP request, and `retryTimeout` is clamped to `Math.max(300, yours)` and so cannot be lowered — so the bound is the adapter's. `snowflake-oauth` gets a longer bound than the other two because external-browser SSO legitimately blocks on a human.

**Acceptance criteria:**
- Password: `probe()` succeeds against a live account with env-supplied credentials
- `decodeKeyPairSecret` parses the blob, and falls back to `{ key: raw }` for a bare PEM
- `probe()` against an unreachable account returns `{ ok: false }` with a non-empty error well inside the driver's own 300 s retry budget — it never hangs
- A 404 from the login endpoint (`401002` + HTTP 404) is reported as an unrecognised account identifier naming the required region/cloud form, not as the driver's bare "Request to Snowflake failed."; a `390100` credential rejection keeps its own message
- **Manual (key-pair):** configure a key-pair connection; the secret input is a multi-line textarea, a pasted PEM keeps its line breaks, Test connection → succeeds; the keyring holds one entry for the connection
- **Manual (SSO):** choose "SSO (external browser)", Test connection → the system browser opens, and after login the test reports the Snowflake identity; no secret input is shown for this mode

**Implementation note (runtime workaround, no spec impact):** `snowflake-sdk` 3.1.0 runs cloud-platform detection at module load (`telemetry/platform_detection.js` — a `Promise.all` over 11 detectors) and `services/sf.js` awaits it before building the login payload. One detector, `hasAwsIdentity`, calls `@aws-sdk/client-sts` `STSClient.send()`, which under Bun never settles and ignores its abort signal; the `Promise.all` therefore never resolves, the login POST is never sent, and `connectAsync` hangs forever with no error and no log after `authentication successful using: SNOWFLAKE` — a line the driver emits *before* any network call, which makes the failure read as a success. Measured on Bun 1.3.14: `getDetectedPlatforms()` never resolves; under Node 24 the same import resolves in ~1 s, and a full `connectAsync` errors in 1.6 s. The SDK already has an `isBun` branch in that file, but it covers only the `fetch` detectors, not the AWS one. Fixed by setting `SNOWFLAKE_DISABLE_PLATFORM_DETECTION` (the detected value is telemetry only, `CLIENT_ENVIRONMENT.PLATFORM`). The driver reads it at module-load time, and **Bun does not guarantee that a side-effect `import` ordered above `import snowflake from "snowflake-sdk"` is evaluated first** — verified: it is not — so the adapter imports the driver for its *types* only and loads its value through a single lazy `loadSdk()` that sets the variable first. That laziness is load-bearing, not a style choice. Retire the workaround once Bun settles or aborts that STS call, or once the SDK's `isBun` branch covers the AWS path.

### BASED-SNOWFLAKE-SCRIPT: Object DDL comes from GET_DDL
**Applies to:** based (core)
**Test category:** integration

An adapter may implement `scriptObject(input, action)`. When present, both scripting call sites (the `describe_table` tool and `POST /api/session/script`) shall prefer it over the pure T-SQL scripter, which stays pure and unmodified.

Snowflake's implementation shall use `GET_DDL` for `create` (and, with `CREATE` rewritten to `CREATE OR REPLACE`, for a module's `alter`), and generate `drop`, `select` and `insert` templates itself. `describe_table` shall not offer an `alter` format on Snowflake.

**Acceptance criteria:**
- `describe_table(format: "ddl")` on a Snowflake table returns Snowflake `GET_DDL` output, not bracket-quoted T-SQL
- The `format` enum on a Snowflake connection contains `ddl` and does not contain `alter`
- An engine with no `scriptObject` still routes through the T-SQL scripter unchanged

### BASED-SNOWFLAKE-DML: Dialect-aware edit commands
**Applies to:** based (core)
**Test category:** unit

`buildEditCommands(change, dialect)` shall emit the connection dialect's identifier quoting and bind placeholders; the server passes the live adapter's dialect. The identifier guard (a strict safe-charset regex that throws before emitting anything) shall remain in force on T-SQL, Snowflake, and DuckDB. SQLite instead accepts every name except one with a NUL character and doubles each quote in it, because SQLite files often hold names such as `order-items`. PostgreSQL and MySQL do the same. A target without a schema has no prefix.

On a dialect with positional binds, the order of `params` **is** the bind order, so within one command params shall be pushed in the order their placeholders appear — UPDATE therefore emits SET params before WHERE params. On a dialect without `INSERT … DEFAULT VALUES`, an all-defaults insert shall be refused with a clear error rather than emitted as invalid SQL.

**Acceptance criteria:**
- T-SQL output is byte-for-byte unchanged: `UPDATE [S].[T] SET [C]=@p0 WHERE [K]=@k0`
- Snowflake output is `UPDATE "S"."T" SET "C"=? WHERE "K"=?` with params ordered `[setValue, keyValue]`
- A table or column name carrying `;`, a bracket, or a quote throws `Invalid identifier` on every dialect except SQLite, PostgreSQL, and MySQL
- An empty insert throws on Snowflake and emits `DEFAULT VALUES` on T-SQL
- Update/delete without a primary key throw before emitting any command

## SQLite

### BASED-SQLITE-ENGINE: SQLite files as connections
**Applies to:** based (core, ui)
**Test category:** integration

A connection of engine `sqlite` shall name one database file. A missing file is an error, and based
creates it only when the connection says so. based enforces foreign keys unless the connection turns
that off. Objects have no schema: based shows and writes bare names. The explorer lists tables, views,
and virtual tables, and omits `sqlite_*` tables, the storage tables of virtual tables, and the
procedure and function groups. Details, the diagram, completion, CSV import, export, the grid, and the
agent tools work as they do on SQL Server.

**Acceptance criteria:**
- A missing file gives "File not found" and is not created; with "Create the file" on, it is created
- A file that is not a database gives an error at connect
- A foreign key that names no parent column resolves to the parent's primary key
- A partial index shows its filter, and a trigger shows its events

**Verification (manual):** new connection → SQLite → Browse opens a file dialog → Test connection → Save
→ the explorer shows Tables and Views only, with bare names.

### BASED-SQLITE-FILE-OPEN: Open a database file from the system
**Applies to:** based (shell-tauri, installer, ui)
**Test category:** unit (the match) + manual + e2e (`connections.e2e.ts`)

The installers offer based for `.db`, `.db3`, `.s3db`, `.sqlite`, and `.sqlite3` files, and never change the default
program (as BASED-SQL-ASSOC-WIN does for `.sql`). Each file opens in a new window, because a window has one connection,
also when the user's setting puts `.sql` files in the last-used window. The window uses the saved connection
for that file. Without one, based tests the file and then saves a connection with the file's name.

**Acceptance criteria:**
- The extension match ignores case; on a Windows path, `C:/Data/A.db` and `c:\data\a.db` are the same file
- A file that is not a database shows an error, and no connection is saved

**Verification procedure:**
1. Right-click a `.db` file → Open with → based → a new window shows its tables; the default program is as before
2. Open it again → the same connection, and the connection list has it once
3. Rename a text file to `x.db` and open it → an error, and no new connection

### BASED-SQLITE-PROCESS: Queries run outside core
**Applies to:** based (core, shell-tauri)
**Test category:** integration

SQLite blocks the thread that runs it, so based shall run it in child processes: one for the explorer
and the grid, and one for each query tab. Cancel first asks the child to stop, which keeps an open
transaction. If the child does not stop within 250 ms, based stops the process, and reports the
rollback if a transaction was open. Agent queries and exports open the file read-only, so SQLite itself refuses a
write that passes the text check. The packaged app has the child as `core/sqlite-child.js`.

**Acceptance criteria:**
- Cancel stops an endless aggregate, and the same tab then runs `SELECT 1`
- Cancel between rows keeps the transaction open
- A forced stop reports the rollback, and `integrity_check` gives `ok`
- With `readOnly`, an `INSERT` fails with SQLite's own error

### BASED-SQLITE-VALUES: Results keep what the file holds
**Applies to:** based (core)
**Test category:** integration

Results shall keep repeated column names and all their values, 64-bit integers without loss (as text
above 2^53), and text after a NUL character. An error shall give its line and column in the script, and
statements after it do not run. Plan capture shows `EXPLAIN QUERY PLAN` in the shared plan view.

**Acceptance criteria:**
- `SELECT id, id, name AS id` gives three columns named `id` with their own values
- 9007199254740993 arrives as `"9007199254740993"`; 7 arrives as `7`
- An error in the third line of a script reports line 3, also after comments

### BASED-SQLITE-EDIT: Edits by primary key or rowid
**Applies to:** based (core)
**Test category:** integration

A table with a primary key is edited by that key. A table without one shall show its `rowid` as a first
key column in the grid. A batch is one transaction. If an update or delete matches no row, the batch
fails and changes nothing.

**Acceptance criteria:**
- `notes(body, tag)` pages with columns `rowid`, `body`, `tag`, and an edit by `rowid` changes one row
- A batch with one constraint error changes nothing
- A delete of a missing key reports that the row was not found

### BASED-SQLITE-SCRIPT: Original CREATE text
**Applies to:** based (core)
**Test category:** integration

Script as CREATE shall return the text that SQLite stored, with the table's indexes and triggers after
it. ALTER of a table is refused.

**Acceptance criteria:**
- The CREATE script of a table runs in an empty database and creates the table, its index, and its trigger

## PostgreSQL

### BASED-PG-ENGINE: PostgreSQL connections
**Applies to:** based (core, ui)
**Test category:** unit + integration

A connection of engine `postgres` has a host, port, database, username, and password. Encryption is on
and checks the certificate, unless the user chooses "accept any certificate" or "Off". The explorer
lists tables, views, materialized views, procedures, and functions of user schemas. It omits partitions
(their parent shows the rows) and routines that an extension brought. Completion quotes a name only when
the bare form would not find the object.

A tab has its own connection (`BASED-TAB-SESSION`). In manual mode, a run that only read opens nothing
that the user must end; the server decides this, so a function that writes keeps the transaction open.
Commit after a failed statement shall report that nothing was saved. Agent queries and exports run in a
read-only transaction, so the server itself refuses a write inside a function.

**Acceptance criteria:**
- A wrong password and an unknown certificate each give the server's or driver's own reason
- Manual mode: `SELECT * FROM t` leaves no transaction; `SELECT f()` leaves one when `f` inserts
- Cancel stops `pg_sleep(20)`, and the tab then runs `SELECT 1`
- A connection that dies with an open transaction gives an error, and the next run is not sent
- `readOnly` refuses `SELECT f()` when `f` inserts
- Completion for `Order Items` inserts `"Order Items"`, and for `orders` inserts `orders`

### BASED-PG-VALUES: Results keep every digit
**Applies to:** based (core)
**Test category:** unit + integration

Values shall keep the server's text form, except that a boolean, a float, or a number that a JS number
holds exactly becomes that type. Repeated column names keep their values. Errors show the server's
detail and hint, and point at line and column; statements after an error do not run. Notices go to the
output. Plan capture gives a measured plan for a statement that cannot write, in a read-only
transaction, and an estimate for every other statement, so that no write runs twice.

**Acceptance criteria:**
- `9007199254740993::bigint` arrives as text; `1.10::numeric` arrives as `"1.10"`; `1.5` as `1.5`
- An error after an emoji reports the right column
- With plan capture on, a function that inserts runs once
- `COPY … TO STDOUT` is refused with a hint, and the session still works

### BASED-PG-SCRIPT: Scripts from the server's own text
**Applies to:** based (core)
**Test category:** integration

Script as CREATE shall give a table's columns, constraints, indexes, triggers, and comments, with foreign
keys as separate statements. It names in a comment what it does not script: partitions, row security
policies, and foreign server options. Views and routines script as CREATE OR REPLACE. DROP of a routine
names its argument types.

**Acceptance criteria:**
- After DROP, the CREATE scripts of three related tables run without an error

## pgvector

### BASED-PGVECTOR-SEARCH: Vector, keyword, and hybrid search on PostgreSQL
**Applies to:** based (core, ui)
**Test category:** unit + integration + e2e (`vector.e2e.ts`)

A PostgreSQL connection has search when its database has the `vector` extension at connect. It uses the
pipeline and the request of `BASED-LANCE-SEARCH-UNIFIED`, so the Data tab, thresholds, and rerankers work
the same way. Other PostgreSQL databases do not change.

- **Vector:** `vector` and `halfvec` columns, also without a declared size. The metric is the one of the
  column's index, else cosine. The query repeats an indexed cast such as `v::halfvec(3072)`, so PostgreSQL
  can use that index. An HNSW search looks at no fewer candidates than the pool. With a filter, pgvector 0.8 or
  later continues the index scan until there are enough rows.
- **Keyword:** PostgreSQL web search rules, over the first of: an indexed tsvector column, an indexed
  `to_tsvector(...)`, a tsvector column, all text columns. The language comes from that index or column.
- **Hybrid:** reciprocal rank fusion of both lists. On the keyword side, one matching word is enough.

`where` is a PostgreSQL condition. A search runs in a read-only transaction and stops after 60 seconds.

**Acceptance criteria:**
- Without the extension, `capabilities.search` is false, and there are no search tools for the agent
- The nearest row comes first, by the index's metric, and by another metric when the request names one
- `EXPLAIN` of the query shows the index scan for a plain index, an index on a cast, and an IVFFlat index
- A pool of 200 gives 200 rows from an HNSW index; a filter that keeps 1 row in 100 still gives 10 rows
- A filter that calls a function which deletes rows fails, and no row is deleted
- "red apple" ranks a row that both sides find above a row that only one side finds

### BASED-PGVECTOR-COLUMNS: Vector columns in tables, exports, and the map
**Applies to:** based (core, ui)
**Test category:** integration

Vector columns report size, element type, and the metric of their index. The grid, the search, and the
agent get a short preview of each vector. Query results and exports keep every number. The Embeddings view
works as on LanceDB (`BASED-EMBED-VECTORS`); on a large table, it takes a random sample of rows.

**Acceptance criteria:**
- A page of a `vector(1536)` column carries 8 numbers for each row; with `fullValues` it carries 1536
- The map sample has the exact numbers, and leaves out rows without a vector

### BASED-PGVECTOR-AGENT: Search tools for the agent
**Applies to:** based (core)
**Test category:** integration

The agent gets the search tools of LanceDB with the same names, a `schema` parameter in place of `folder`,
and a `tuning` object with pgvector's own settings only. The connection has its own embedding and reranker
profiles (`BASED-LANCE-CONN-DEFAULT-PROFILES`).

**Acceptance criteria:**
- `vector_search`, `text_search`, `hybrid_search`, and `list_search_profiles` exist only with the extension
- A failed search returns the server's reason

## FAISS

### BASED-FAISS-ENGINE: FAISS index files as read-only connections
**Applies to:** based (core, ui)
**Test category:** unit + integration

A connection of engine `faiss` opens one index file and, optionally, one metadata file. It shows one table with
the name of the file. No part of the app changes either file. The connection test reads both files, and its
message gives the kind of the index, the number of vectors, and their size.

**Acceptance criteria:**
- The table has `faiss_id`, the metadata columns, and a `vector` column with its size and metric
- `capabilities.write` is false, and a `DELETE` on the table fails
- The connection test names a missing file, a file that is not an index, and an ID column that does not exist
- A pickle file is refused as index and as metadata, and is not read

### BASED-FAISS-FILE: The index file format
**Applies to:** based (core)
**Test category:** unit

based reads Flat, HNSW Flat, and IVF Flat indexes, with or without an ID map, without the FAISS library. From
a compressed index (PQ, SQ) it reads the kind, size, metric, and IDs, and the
vector cells are empty. A file that is cut or not an index gives
an error and no partial data.

**Acceptance criteria:**
- For each such index, the five nearest IDs and distances are those that the FAISS library gives
- The first and the last vector are exactly the vectors that were added, also when the file has another order

### BASED-FAISS-ROWS: Metadata for the vectors
**Applies to:** based (core)
**Test category:** integration

The metadata file is Parquet, CSV, TSV, JSON, JSONL, or SQLite. Its ID column joins to the FAISS ID. Without
an ID column, row n of the file belongs to ID n, from 0. SQL, filters, sort, and exports work on the rows.

**Acceptance criteria:**
- The table has exactly one row for each vector, also when the file has an ID two times or lacks one
- A SQLite file with more than one table needs a table name, and the error lists the tables

### BASED-FAISS-SEARCH: Vector search in an index file
**Applies to:** based (core, ui)
**Test category:** integration + e2e (`vector.e2e.ts`)

FAISS has vector search through the pipeline of `BASED-LANCE-SEARCH-UNIFIED`, and no keyword or hybrid
search. The metric is the index's own unless the request names one. With the inner product, the score column
is `_score`, where more is better. The search is exact where the file holds the vectors. A compressed index
uses the `faiss` extension of DuckDB and only its own metric. `where` is one DuckDB condition over the rows.

**Acceptance criteria:**
- A filter limits the rows before they are ranked, so five matches give five results
- A filter with a second statement is refused, and that statement does not run
- The search bar and the agent offer vector search only

## MySQL and MariaDB

### BASED-MYSQL-ENGINE: MySQL and MariaDB connections
**Applies to:** based (core, ui)
**Test category:** unit + integration

A connection of engine `mysql` has the same sign-in and encryption fields as PostgreSQL, and checks the
certificate's host name when it checks the certificate. The database picker lists databases without the
system ones; objects have no schema name. The client refuses a server's request for a local file.

A tab has its own connection (`BASED-TAB-SESSION`). In manual mode, a read runs in a read-only
transaction that ends with it. When the server refuses that because a function writes, the statement runs
again in a transaction that stays open. A locking read also stays open. MySQL commits some statements at
once, such as CREATE; the output shall then say that this also saved the changes before it. Agent
queries and exports accept only reads, and run in a read-only transaction.

**Acceptance criteria:** (on MySQL and on MariaDB)
- A wrong password and an unknown certificate each give the server's or driver's own reason
- Manual mode: `SELECT * FROM t` leaves no transaction; `SELECT f()` leaves one when `f` inserts, and inserts once
- A CREATE after an INSERT in manual mode gives the message
- Cancel stops `SLEEP(20)`, and the tab then runs `SELECT 1`
- A connection that dies with an open transaction gives an error, and the next run is not sent
- `readOnly` refuses `SELECT f()` when `f` inserts, and refuses CREATE before it reaches the server

### BASED-MYSQL-VALUES: Results keep every digit
**Applies to:** based (core)
**Test category:** unit + integration

Values follow the rule of `BASED-PG-VALUES`. A `bit` value is its number. Binary columns are binary, and
text is UTF-8. A procedure gives each of its result sets. Warnings go to the output. Errors point at the
line, and at the column when the server quotes the text there. Plan capture gives a measured plan for a
read (`EXPLAIN ANALYZE`, or `ANALYZE FORMAT=JSON` on MariaDB) and an estimate for every other statement.

**Acceptance criteria:**
- `9007199254740993` arrives as text; `1.10` with two decimals arrives as `"1.10"`
- `CALL` of a procedure with two SELECTs gives two result sets
- With plan capture on, a function that inserts runs once
- A row with the key `18446744073709551610` can be added, shown, and deleted

### BASED-MYSQL-SCRIPT: Scripts from SHOW CREATE
**Applies to:** based (core)
**Test category:** integration

Script as CREATE gives the server's own text, with the triggers of a table and without the next
AUTO_INCREMENT value. A text with a body uses DELIMITER, so it runs here and in the `mysql` client.

**Acceptance criteria:**
- The scripts of two related tables build the same tables in an empty database
- DROP and CREATE of a view, a function, and a procedure run from their scripts

## Tunnels

### BASED-TUNNEL: SSH tunnels and SOCKS5 proxies
**Applies to:** based (core, ui)
**Test category:** integration

A SQL Server, PostgreSQL, or MySQL connection can go through an SSH tunnel or a SOCKS5 proxy. The form shows
these fields after the database sign-in. SSH sign-in is by password, private key file (with an optional
passphrase), or SSH agent. The far side resolves the database's host name. Encryption to the database
stays on inside the tunnel, and the certificate check still uses the database's own host name. Every
connection that based opens for the database (explorer, grid, and tabs) goes through the tunnel, and it
connects again after a drop. An Azure SQL redirect also goes through the tunnel.

The tunnel's secret goes to the OS credential store, with one entry per kind of secret, so an SSH
password never goes to a proxy. Drivers reach the tunnel over a loopback port that takes one connection,
from based only. Microsoft Entra sign-in does not go through the tunnel. An engine whose form has no
tunnel fields ignores tunnel settings.

**Acceptance criteria:**
- Password, question-style password, key with passphrase, and agent sign-in each carry data
- Several sockets share one SSH connection, and 2 MB arrives unchanged
- A wrong password, no secret, an unreachable SSH server, an unreachable database, and a proxy refusal each give their own message
- After the SSH connection drops, the next database connection opens a new one
- `SELECT 42` runs in a tab on PostgreSQL and MySQL (with TLS) and on SQL Server through both kinds
- `tunnelSecret` is not in the stored connection, and a connection delete removes it
- An import of `@based/core` does not load the SSH client

### BASED-TUNNEL-HOST-KEY: The user confirms an SSH server's key
**Applies to:** based (core, ui)
**Test category:** integration (core) + manual (ui)

based shall not sign in to an SSH server until the user has trusted its host key. A new key shows its
type and SHA-256 fingerprint, with "Trust and connect". A changed key shows both fingerprints and a
warning. Trust applies to the exact key that the user saw. Cancel leaves the connection closed.

**Acceptance criteria:**
- An unknown or changed key fails with the key's details, before any sign-in
- After trust, the same key connects without a question
- The connection test asks in the same way

**Verification (manual, ui):** save a connection with an SSH tunnel to a new server. Compare the
fingerprint with `ssh-keygen -lf` on the server's public key. Trust it: the connection opens.

## Lance SQL + LSP (Phase 4)

Local LanceDB connections get a real SQL query tab — an embedded DuckDB (`@duckdb/node-api`) with the `lance` **core extension** scanning the connection's `.lance` storage directly via `ATTACH … (TYPE lance)` (pushdown, no materialization through JS; also exposes `lance_vector_search(path, column, vector, k, …)`/`lance_fts()` as SQL functions). Both editors gain real Language-Server-Protocol intelligence over a WebSocket transport: an in-house DuckDB language server (no LSP exists anywhere for the DuckDB/DataFusion dialect) and, for SQL Server, the external `sqls` server. Engine-specific native deps (`mssql`, `@lancedb/lancedb`, `@duckdb/node-api`) load lazily at connection time.

### BASED-LAZY-ENGINES: Engine deps load on demand
**Applies to:** based (core)
**Test category:** integration

Importing `@based/core` shall evaluate no engine module: `mssql`/tedious, `@lancedb/lancedb`, `@duckdb/node-api`, and `snowflake-sdk` load only when a connection of that engine is used. `createAdapter` is async and resolves through the registry, whose descriptors hold `loadAdapter`/`loadLsp` **loaders** — importing `core/src/engines/registry` must therefore stay free of native stacks. The barrel re-exports no concrete adapter class (tests import them via the `@based/core/mssql` / `@based/core/lancedb` / `@based/core/lancedb-sql` / `@based/core/snowflake` subpath exports).

**Acceptance criteria:**
- A fresh process that imports `@based/core` has no mssql/tedious, `@lancedb`, `@duckdb`, or `snowflake-sdk` module in `require.cache`
- `createAdapter` resolves the MSSQL class for `engine: "mssql"` and for an engine-less legacy config, the LanceDB class for `engine: "lancedb"`, and the Snowflake class for `engine: "snowflake"`
- The full suite stays green

### BASED-LANCE-SQL: DuckDB-backed SQL for local LanceDB
**Applies to:** based (core)
**Test category:** integration + e2e (`vector.e2e.ts`)

`LanceDbAdapter.capabilities` becomes dynamic: `sql: true` for local configs, `false` for Cloud (`db://`) — the lance extension reads storage, not the cloud API. Local `execute()` delegates to a per-adapter `LanceSqlBridge` (`core/src/db/lanceSql.ts`), created lazily on first SQL/LSP use (connecting/browsing never pays DuckDB startup or needs network): dynamic-import `@duckdb/node-api` → in-memory instance → `INSTALL lance; LOAD lance;` (downloads from extensions.duckdb.org into `%USERPROFILE%\.duckdb` on first ever use; failure becomes a descriptive error chunk naming the download, retried on the next run, never cached) → `ATTACH` the local dir (single-db mode gets `USE db` re-applied per query connection — USE is session-scoped while ATTACH is instance-scoped; base-folder mode attaches each subfolder as a namespace matching the explorer's schema names, double-quoted, names containing `"` rejected). Statements are split via `extractStatements` and streamed per result set through the standard `QueryChunk` contract; each query runs on its own connection so `cancel()` (flag + `interrupt()`) only aborts that query. Row cap: unlike MSSQL (which keeps counting the true total), scanning stops once the cap is exceeded — `truncated: true`, `rowCount` = rows seen. Value mapping: fixed-size FLOAT/DOUBLE arrays (Lance vectors) → the `{$:"vec",dim,preview}` wire form; BigInt → number when safe else string; blobs → `{$:"bin"}`; timestamps/decimals via their faithful string forms; lists/structs → JSON summaries.

**Acceptance criteria:**
- Local adapter `capabilities.sql === true`; cloud `false`, and cloud `execute()` emits a graceful error chunk
- `execute("SELECT …")` against a temp-seeded dir emits `resultset`/`rows`/`resultsetEnd`/`done` with correct rows; multi-statement scripts emit one result set each
- Base-folder mode: each subfolder is an attached namespace; a cross-namespace JOIN works
- Vector columns serialize as `{$:"vec", dim, preview}`
- `rowCap` truncates with `truncated: true`
- `cancel()` on a long scan yields `status: "cancelled"` (best-effort)
- A bridge boot failure (e.g. an unattachable folder name; the INSTALL-offline variant carries the same error copy but needs a blocked network — verified manually) emits a descriptive error chunk, and the next run retries the boot

### BASED-LANCE-SQL-PLAN: Actual execution plan for local LanceDB SQL
**Applies to:** based (core), based (ui)
**Test category:** integration

When `execute()` is called with `capturePlan`, the Lance bridge enables DuckDB JSON profiling (`SET enable_profiling='json'` + `profiling_mode='standard'` + `profiling_output=<temp file>`) and runs each statement **materialized** (`runAndReadAll`, not the streaming path): DuckDB only flushes the profile for a fully-executed pipeline, and a streamed non-blocking plan (e.g. a bare scan) never finalizes. After the statement executes (results still emitted, capped for display), the bridge reads the flushed profile and emits one `{type:"plan", format:"duckdb-json", json}` chunk **per statement** carrying the trimmed operator tree (`operator_type`, `operator_cardinality`, `operator_timing`, `extra_info`). The `plan` `QueryChunk` is a discriminated union keyed by `format` — `"showplan-xml"` (MSSQL) vs `"duckdb-json"` — and the shared UI `PlanView` graph renders both by parsing to a common `PlanOperator` tree (DuckDB self-timing is accumulated into `estimatedTotalSubtreeCost` so the existing cost% layout math holds). A metadata-only query (e.g. `count(*)`, `max(id)`) executes no pipeline, writes no profile, and emits no plan (skipped silently); the temp profile file is removed when the run ends. Capture settings can never leak between queries — each `execute()` uses its own connection, closed on completion.

**Acceptance criteria:**
- `capturePlan:true` on a pipeline SELECT (scan/aggregate) → exactly one `{type:"plan",format:"duckdb-json"}` chunk whose JSON parses to a non-empty operator tree naming the scanned table; the normal resultset is unaffected (no extra "Results" tab)
- A 2-statement pipeline script with `capturePlan:true` → one plan chunk per statement
- `capturePlan:false` → zero plan chunks
- (unit) `parseDuckPlanJson` maps `operator_type`→humanized `physicalOp`, `operator_cardinality`→`actualRows`, `extra_info` Table/Filters/Estimated Cardinality, and sets cumulative subtree cost so layout cost% recovers each operator's self-timing share

### BASED-LANCE-SQL-STATS: Client statistics for local LanceDB SQL
**Applies to:** based (core)
**Test category:** integration

When `execute()` is called with `captureStats`, the bridge surfaces the same DuckDB profile's summary as an ordinary `{type:"message"}` chunk in the Output pane — total latency (ms), CPU time, rows returned, rows scanned, peak memory — mirroring how MSSQL client statistics arrive as messages (BASED-CLIENT-STATS). As with the plan, a metadata-only query yields no profile and thus no statistics message.

**Acceptance criteria:**
- `captureStats:true` on a pipeline SELECT → a message chunk containing recognizable text (`Client statistics`, `latency`, `rows returned`, `rows scanned`)
- `captureStats:false` → no client-statistics message

### BASED-LANCE-SQL-GATING: Capability-driven SQL affordances
**Applies to:** based (ui)
**Test category:** manual

TabStrip's "+" new-query button and the store's `newQueryTab` guard key off `capabilities.sql` (amends BASED-CAPABILITIES-WIRE's reader list); the LeftRail schema filter also shows for base-folder Lance connections (subfolders populate `schemas`) while the database selector stays MSSQL-only; the connection dialog's engine copy is mode-aware (Local: has a SQL editor via DuckDB; Cloud: search only); `ensureSqlView`'s generated `SELECT` uses engine-appropriate quoting (`[s].[t]` for T-SQL; `"folder".main."table"` / bare name for Lance).

**Verification procedure:**
1. Connect a local base-folder Lance dir → "+" appears → new query tab → run a cross-folder JOIN → grid shows rows; vector cells render as `vec[dim] […]`
2. Open a table → SQL sub-view → the generated SELECT uses double-quoted `folder.main.table` (no `[dbo]`), and runs
3. Connect LanceDB Cloud → no "+" button, no SQL sub-view (BASED-LANCE-UI)
4. Offline first-use: block network on a machine without a cached lance extension → running SQL shows the descriptive extension-download error in the Output pane; browse/search unaffected

### BASED-LSP-TRANSPORT: WebSocket LSP endpoint
**Applies to:** based (core)
**Test category:** integration

`/api/lsp` upgrades to a WebSocket (token via query param; `authorized()` applies) carrying LSP JSON-RPC, one message per text frame. One live connection per session id; the backend is chosen by the session's engine at upgrade time and torn down on session disconnect/close/server stop and on connection switch. Upgrades are refused (409) for un-connected sessions or engines without `capabilities.sql`. Backends are dynamic-imported per engine. Known Bun workarounds (Windows, Bun 1.3.14): session teardown uses `ws.terminate()` (a server-initiated graceful close wedges `server.stop(force)`), and `RunningServer.stop` bounds `server.stop(true)` with a 2s race after the LSP settle delay.

**Acceptance criteria:**
- Bad token and un-connected sid upgrades are refused (the client's socket errors, never opens)
- A connected LanceDB session upgrades; `initialize` returns completion+hover capabilities
- Disconnecting the session closes the socket server-side
- `startServer().stop()` completes (no hang) after LSP sockets have existed

### BASED-LSP-DUCKDB: In-house Lance/DuckDB language server
**Applies to:** based (core)
**Test category:** integration

No language server exists for the DuckDB/DataFusion SQL dialect, so core implements one (`core/src/lsp/duckdbLsp.ts`): full-document sync, UTF-16 positions, completion (trigger chars `.`, `"`, space) and hover, sourced from the session's `LanceSqlBridge` DuckDB instance — `sql_auto_complete()` (the `autocomplete` extension, installed lazily; catalog-only fallback when unavailable) merged with `duckdb_tables()`/`duckdb_columns()`/`duckdb_functions()` (~5s cache) and a keyword list. Completions therefore see the exact attached Lance catalog. Hover describes tables (with column lists), columns (vector columns called out with dimension), and functions. No diagnostics in v1 (no safe parse-only API); the `publishDiagnostics` wire path exists client-side.

**Acceptance criteria:**
- Completion after `SELECT * FROM ` includes the seeded Lance table (and namespaces in base-folder mode)
- Column completions after `table.`
- Hover on a table/column returns type info; vector columns mention "vector"
- Requests for unknown methods get JSON-RPC error responses, not silence

### BASED-LSP-MSSQL: sqls language server for SQL Server — SUPERSEDED
**Superseded by BASED-LSP-MSSQL-NATIVE** (2026-07-25). The external `sqls` binary bridge
(sql-login-only — Entra/token auth was inexpressible as a go-mssqldb DSN — Windows-only download
via System32 tar.exe, password-embedding DSN, child-process respawn machinery) is deleted; MSSQL
sessions now get the in-house catalog-driven server, which serves **every** auth type by reusing
the session's live authenticated adapter pool. See the STS feasibility memo
(`.claude/plans/sts-intellisense-feasibility.md`) for why porting SqlToolsService's IntelliSense
was rejected (its resolver/binder is a closed-source SMO binary, not in the repo).

### BASED-LSP-MSSQL-NATIVE: In-house MSSQL language server
**Applies to:** based (core)
**Test category:** integration (JSON-RPC against the dev DB via azure-cli auth — the thing sqls
could never test) + unit (pure context/alias helpers) + manual (editor procedure)

MSSQL sessions get LSP from an in-house server (`core/src/lsp/sqlLsp.ts`, shared with Snowflake) mirroring the DuckDB
server's shape: full-document sync, UTF-16 positions, completion (trigger chars `.`, `[`, space)
and hover, **no diagnostics v1** (duckdb precedent; the client degrades gracefully). Data comes
from the session's **live authenticated adapter** — `listObjects()` plus a new bulk
`listAllColumns()` (one `sys.columns` join across all user tables, ~5s cache) — so every auth
type works, including Entra (the adapter already handles token refresh), and no external binary,
download, or DSN exists. Completion context is deliberately heuristic (sqls-grade, not a parser),
implemented as exported pure functions: after `FROM`/`JOIN`/`APPLY`/`UPDATE`/`INTO`/`DELETE FROM`
→ objects (schema-qualified; `dbo` members also offered bare); after `schema.` → that schema's
objects; after `alias.` or `table.` → that object's columns (alias resolution over the tokens of the
whole document, quoted names included); inside a string or a comment → nothing; after `EXEC`/`EXECUTE` → procedures; otherwise →
T-SQL keywords + objects + columns of objects referenced in the document. Hover: table/view →
markdown column list (PK-flagged); column → type + owning table. Crash/HTTP failures degrade to
keyword-only completions, never an error to the client.

**Acceptance criteria:**
- (integration) Against the dev DB via **azure-cli** auth: `initialize` advertises
  completion+hover; after `SELECT * FROM ` completions include a known table; `alias.` after
  `FROM <table> t` completes that table's columns; hover on the table returns markdown naming a
  known column; unknown methods get JSON-RPC errors, not silence
- (unit) The pure helpers: context detection for FROM/JOIN/EXEC/schema-dot/alias-dot; alias
  resolution handles `AS` and bare aliases, bracketed identifiers, and multiple FROM/JOIN clauses
- (manual) An Entra connection now gets schema-aware completions in the editor — previously the
  degraded word-based path; a sql-login connection behaves identically (one code path)

### BASED-LSP-UI: Thin Monaco LSP client
**Applies to:** based (ui)
**Test category:** manual

The UI keeps plain `monaco-editor` (no monaco-languageclient/@codingame migration). `ui/src/lsp/`: `client.ts` (JSON-RPC over the `/api/lsp` WebSocket, initialize handshake, 10s request timeouts), `manager.ts` (opens/replaces/disposes the window's one client as `(status, capabilities.sql, activeConnectionId)` change; mirrors **all** query-tab Monaco models as LSP documents — didOpen on create/ready, 250ms-debounced full-text didChange (flushed immediately before completion/hover requests so the server never classifies against a pre-keystroke document — e.g. typing `schema.` must not complete against `schema` and insert a doubled `schema.schema.` prefix), didClose on dispose, re-didOpen on reconnect; exponential backoff 1s→16s while the store still wants LSP), `providers.ts` (completion + hover providers registered once for language `"sql"`, LSP↔Monaco kind/range/0-vs-1-based mapping; `publishDiagnostics` → `setModelMarkers`). The Vite dev proxy tunnels the socket (`ws: true`). Graceful degradation is a hard requirement: server down / refused upgrade / dead backend / request timeout → providers return empty and the editor behaves exactly as pre-LSP.

**Verification procedure:**
1. Local Lance connection → query tab → typing `SELECT * FROM ` offers the connection's tables; hover a column shows its type
2. Switch to a SQL Server connection → the socket reconnects and the sqls backend serves completions (sql-login)
3. Stop the core server → editor keeps working with Monaco's built-in suggestions; restart → completions come back (backoff reconnect)
4. LanceDB Cloud connection → no LSP socket is opened; editor unaffected
5. SQL Server connection → type `select * from <schema>.<partial>` quickly (within the didChange debounce) and accept a table suggestion → the bare table name is inserted after the dot, never a doubled `<schema>.<schema>.` prefix

### BASED-LANCE-AGENT-SQL: Agent run_query on local Lance
**Applies to:** based (core)
**Test category:** integration

The LanceDB agent surface gains `run_query`: read-only DuckDB SQL over the attached Lance tables, gated by `isReadOnly` and, at execute time, by `capabilities.sql` (cloud sessions get a graceful error pointing at the search tools). Reuses the engine-agnostic `collectQuery` with `AGENT_ROW_CAP`; reads are audited. The generated persona explains the DuckDB dialect and that search tools remain the primary path, and mentions `folder.main.table` qualification only on a base-folder connection; on a Cloud connection `run_query` is absent from the surface entirely rather than error-gated (BASED-AGENT-SURFACE-VARIANT). `run_mutation` still does not exist for Lance (`capabilities.write` false). The shared tools' default-namespace fallback keys off the **engine** (`"dbo"` only for mssql), not `capabilities.sql`.

**Acceptance criteria:**
- The Lance surface contains `run_query` and no `run_mutation`
- `run_query` executes a SELECT against a live seeded table and returns result sets; a mutating statement is refused
- Reads appear in the audit log
- `describe_table` with a bare table name on a base-folder connection searches subfolders (never guesses `dbo`), and accepts an explicit `folder` to disambiguate

## Embeddings visualization — the Atlas view (Phase 5)

An interactive scatter of a LanceDB table's vector space: full-precision vectors stream to the
client once, dimensionality reduction and clustering run in a web worker, and deck.gl renders the
layout live as UMAP converges. Home repo: based. Plan: `plans/lancedb-embeddings-viz.md` (archived
on completion).

### BASED-EMBED-WIRE: Binary vector-sample wire format
**Applies to:** based (core)
**Test category:** unit

`encodeVectorSample`/`decodeVectorSample` (core/src/db/vectorWire.ts) carry a `VectorSampleResult` as `[u32 LE headerLen][JSON header, space-padded to 4-byte alignment][raw float32 block]`. The alignment guarantee lets the client construct a `Float32Array` view directly over the response buffer without copying.

**Acceptance criteria:**
- encode → decode round-trips all header fields and the exact float block
- The float block offset (`4 + headerLen`) is always a multiple of 4, across header lengths and multibyte UTF-8 content
- An empty sample (count 0) survives the round trip

### BASED-EMBED-VECTORS: Full-precision vector sample endpoint
**Applies to:** based (core)
**Test category:** integration

`LanceDbAdapter.readVectorSample(schema, table, {column, limit, textCap?})` returns raw n×dim vectors — the only read path that bypasses the `{$:"vec"}` preview cap — plus the table's non-vector cells (strings capped at `textCap`, default 2000). `GET /api/session/table-vectors?schema&table&column&limit` serves it as the BASED-EMBED-WIRE binary (octet-stream); engines without `readVectorSample` get a 400. The requested limit is clamped by the adapter row cap, a 128MB vector-byte budget, and the table size; when the table exceeds the effective limit, evenly-strided chunks sample across insert order and `sampled:true` is set. Rows with null or wrong-dimension vectors are skipped. A non-vector column name is rejected.

**Acceptance criteria:**
- Full-precision vectors (components past the 8-float preview) with correct `dim`/`count`/`totalRows`, non-vector cells aligned row-for-row with the float block
- `limit < totalRows` → `sampled:true` and coverage past the first `limit` rows of insert order
- Adapter `rowCap` clamps the request
- Non-vector column → error mentioning "vector"
- `textCap` truncates long text cells

### BASED-EMBED-PIPELINE: Client-side reduction/cluster pipeline
**Applies to:** based (ui)
**Test category:** unit

`ui/src/embeddings/pipeline.ts` is the pure, DOM-free math core (seeded mulberry32 RNG, Johnson-Lindenstrauss random projection, exact PCA via subspace iteration, k-means++ with Calinski-Harabasz auto-k, TF-IDF cluster terms, cosine kNN, aspect-preserving position normalization), all over flat Float32Arrays. The worker (`worker.ts`) composes them: project→PCA→UMAP (epoch-streamed via umap-js)→cluster→TF-IDF, with generation-token cancellation. Same table + same seed ⇒ identical layout.

**Acceptance criteria:**
- PCA recovers a planted dominant axis (|dot| > 0.99) and orders components by variance
- k-means auto-k finds k=3 on three separated blobs; labels partition blob membership
- Deterministic under a fixed seed; n<8 degrades to a single cluster
- TF-IDF surfaces distinctive per-cluster terms, skipping stopwords; null docs tolerated
- cosine kNN returns known neighbours in order, excluding the query row
- normalizePositions maps into a centered [-extent, extent] box

### BASED-EMBED-LABELS-AI: AI cluster naming
**Applies to:** based (core)
**Test category:** unit + integration

`POST /api/session/label-clusters` names clusters via the active AI profile's model in ONE `generateText` call (not the agent loop). Input is clamped server-side (≤24 clusters × ≤10 samples × ≤300 chars — truncated, never rejected; `clampClusters`). `buildLabelPrompt` renders id + TF-IDF hint + numbered samples; `parseLabelResponse` extracts the first JSON array from the reply (fences/prose tolerated) and falls back per-cluster to the hint. Empty cluster list → 400; model resolution failure → 400; 60s timeout. The UI keeps TF-IDF labels on any failure.

**Acceptance criteria:**
- Prompt lists every cluster with id, hint, samples; clamp limits enforced
- Clean, fenced, and partially-garbage JSON replies all parse; unknown ids dropped; missing ids fall back to hints
- Endpoint: empty clusters → 400; missing auth → 401; live naming (self-skips when the AI server is unreachable) returns a non-empty label per id

### BASED-EMBED-UI: The Embeddings sub-view
**Applies to:** based (ui)
**Test category:** manual

A fourth sub-view button, "Embeddings", appears on table tabs only when the engine is search-capable AND the table has a vector column. It renders a deck.gl scatter (ScatterplotLayer/Orthographic in 2D, PointCloudLayer/Orbit in 3D) themed from the live CSS variables, with: live epoch-streamed layout ("galaxy condensing"), cluster tints + legend chips (name and point count; click dims a cluster), callout-badge cluster labels named from their own words (BASED-EMBED-CLUSTER-NAMES) and tethered to their centroids by leader lines, pushed apart so no two badges overlap, always full-strength at any zoom (TF-IDF terms in legend tooltips; "Improve names with AI" replaces them on demand, and its tooltip says it uses the agent's model, which may cost money), hover tooltip, click → point details panel (a resizable side panel with the row cells + Find similar via client-side cosine kNN, neighbours ringed and the rest dimmed), lasso selection (2D) → ResultGrid panel with a Cell viewer tab (double-click/Enter on a cell), and a toolbar in plain words: Vector column, Text column, Sample size (choices stop at the table's row count, ending with "All N rows"), Rebuild map (Shift+click: new arrangement), Select area (the lasso), Labels, Improve names with AI, and a ? button that opens the help tab at "Embeddings map" (BASED-HELP-DOCS). Layout state lives in a per-tab engine registry: switching sub-views mid-run does not kill the worker; closing the tab does. Before it builds the scatter, the view checks for WebGL 2; with none, or when deck.gl reports a device error, the map area shows "The embeddings map needs WebGL 2, and this window could not start it." instead of throwing. Label projection and the lasso wait until deck.gl's device is ready, and labels draw as soon as it is (BASED-UI-ERROR-BOUNDARY catches anything else).

**Verification procedure:**
1. Connect to a LanceDB database with an embeddings table (vector column + a text column); open the table → an "Embeddings" button appears beside Details/Data/SQL (absent on MSSQL tables and vector-less Lance tables).
2. Open it → vectors fetch and the layout animates from noise into structure; the toolbar shows "N rows" (or "N of M rows" with sampling) and epoch progress while running.
3. Toggle 3D → the same layout becomes an orbitable point cloud; drag rotates; toggle back.
4. After clustering: points tint by cluster; word-named callout badges ("refund · invoice") point at each centroid without overlapping; legend chips show name and count, and their tooltips the TF-IDF terms; click a legend chip → that cluster dims; zoom in → labels stay fully legible (the "labels" toggle hides them).
5. Hover a point → tooltip with the text snippet and cluster name. Click → right panel opens with the row's cells; drag the panel's left edge to resize it; "Find similar" rings its nearest neighbours and dims the rest; "Clear similar" restores.
6. Select area (2D only): arm the Select area button, drag a loop → bottom panel shows the enclosed rows in a grid with a Cell viewer pane underneath; click a cell → the pane shows its full value while the grid stays in view; drag the pane closed, then double-click (or Enter on) a cell → the pane re-expands; close the Selection tab to clear.
7. "Improve names with AI" (requires a reachable AI profile) → clusters rename to short model-generated names; on failure an inline error shows and TF-IDF labels stay.
8. Switch to Data and back mid-layout → the run continues (no restart). Close the tab → the worker terminates (no orphan in devtools).
9. Switch among a dark, midtone, and light theme → canvas background, point tints, labels, and legend recolor live.
10. Tiny table (<50 rows) → instant PCA layout with a "PCA (too few rows for UMAP)" note.
11. Launch the browser with `--disable-webgl` → the WebGL message in the map area, no white screen; in a normal headless browser the map and the cluster labels draw.

Record: PASS/FAIL + date below.
- 2026-07-25 PASS (automated Playwright pass against the dev app, steps 1-6 + 10-equivalent: 3-cluster fixture laid out, labels/legend/tooltip/click-details/find-similar/lasso-grid/2D-3D all verified by screenshot; found and fixed ortho depth-clipping and a lasso pointer-event crash). Steps 7 (AI label — LM Studio was down) and 8-9 (worker survival, theme sweep) pending a human pass.

### BASED-EMBED-CLUSTER-NAMES: Clusters name themselves
**Applies to:** based (ui)
**Test category:** unit (`unit.clusterNames.test.ts`)

`clusterDisplayName(aiLabel, terms, c)` (`ui/src/embeddings/clusterNames.ts`) names a cluster: its AI
label when one exists; else its top two TF-IDF terms of 3 or more characters that are not plain
numbers, joined with " · "; else its 1-based number. `separateBadges(badges, width, height)` moves
overlapping label badges apart along the axis that needs less travel and keeps them on screen.

**Acceptance criteria:**
- An AI label wins over terms
- Terms `["refund", "charge", "late"]` → "refund · charge"
- `["2024", "ok", "invoice"]` → "invoice"; `["12", "a1"]` for cluster 6 → "7"; no terms for cluster 0 → "1"
- Two badges on one spot end apart; six crowded badges end with no overlaps, all inside the bounds
- Badges that do not touch do not move

## Packaging, platform paths & file association

### BASED-PLATFORM-PATHS: Per-platform application-data root
**Applies to:** based (core + shell-tauri)
**Test category:** unit

`appDataRoot(platform?, env?)` in `core/src/storage/db.ts` resolves the OS's per-user
application-data root: `%APPDATA%` on Windows, `~/Library/Application Support` on macOS, and
`$XDG_DATA_HOME` on Linux (default `~/.local/share`; empty and relative XDG values are ignored).
Home paths fall back to `homedir()` when `HOME` is unset. `dataDir()` appends `based` and creates the
directory, unless `BASED_DATA_DIR` overrides the whole path — which `core/src/dev.ts` uses to point
dev sessions at a `based-dev` sibling so they never pollute the real `app.db`/`agent.db`.

Both parameters are injectable specifically so each platform's branch is testable from either build
host — the packaged app only ever exercises one of them.

`data_dir()` in `shell-tauri/src/main.rs` **mirrors this function in Rust** and must be changed with
it. The shell reads `pending-open.txt` from the directory core writes it to, so a drift between the
two implementations silently breaks opening a `.sql` file at launch (BASED-OPEN-SQL-ARGV) rather
than failing loudly.

**Acceptance criteria:**
- `appDataRoot("darwin", { HOME: "/Users/ada" })` → path segments `Users/ada/Library/Application Support`
- `appDataRoot("win32", { APPDATA: "C:\\Users\\ada\\AppData\\Roaming" })` → that value verbatim
- `appDataRoot("win32", {})` → `"."` (never a darwin path)
- `appDataRoot("darwin", {})` → still ends in `Library/Application Support`
- `appDataRoot("linux", { HOME: "/home/ada" })` → `/home/ada/.local/share`
- Linux honors an absolute `XDG_DATA_HOME`, ignoring relative/empty values and Windows `APPDATA`
- `BASED_DATA_DIR` set → `dataDir()` returns it exactly, and the directory exists afterwards

### BASED-PACKAGE-WIN: Packaged app bundle is self-contained
**Applies to:** based (shell-tauri)
**Test category:** manual

`shell-tauri/bundle-core.ts` builds the self-contained core bundle (`dist-core/{core,ui,bun}`:
the bundled core entry with its native addons and companion `duckdb.dll`, the built `ui/dist`,
and the `bun.exe` runtime), which `tauri.conf.json` maps into the app's resources. Installed,
those land beside `based-shell.exe` (`resource_dir()` = the exe dir), and `spawn_core()` in
`shell-tauri/src/main.rs` runs `<resources>/bun/bun.exe <resources>/core/index.js` with cwd set
to the resource dir — no repo checkout, PATH bun, or Explorer cwd involved. The bundler plugins
(keyring createRequire fix, libsql/duckdb native-require pinning) each address a real
packaged-only failure — none reproduces under `bun run`.

**Verification procedure:**
1. Build + install via `scripts/package-win.ps1` → run from the Start Menu shortcut on a path
   with no repo → the full UI renders (not the bare core page).
2. In the installed app, run a query on a LanceDB connection (exercises the DuckDB native
   stack). It must return results — not "LoadLibrary failed: The specified module could not
   be found." (`duckdb.node` is a thin shim linked against a companion `duckdb.dll`;
   `bundle-core.ts` ships the DLL beside the bundled `.node`.)

- 2026-07-25 PASS (electrobun-era bundle; superseded by the Tauri packaging below).
- 2026-07-31 PASS (Tauri spike: NSIS-installed build launched the bundled core and served the
  built UI; child-core handshake + LanceDB/DuckDB verified in the spike scorecard).
- Tauri + Inno packaging pass pending a human run of the procedure above.

### BASED-PACKAGE-MAC: macOS app bundle is self-contained
**Applies to:** based (shell-tauri)
**Test category:** manual

Sibling to BASED-PACKAGE-WIN. On macOS, `bundle-core.ts` emits the same `dist-core/{core,ui,bun}`
tree (with `libduckdb.dylib` as the DuckDB companion and an executable `bun` runtime — the exec
bit is re-`chmod`ed at bundle time as insurance against a lost bit in artifact round-trips), and
Tauri places `bundle.resources` into `based.app/Contents/Resources` natively — there is no
staging step to hand-roll. `resource_dir()` returns that path, so `spawn_core()`'s packaged
lookup works unchanged. All writes go to `~/Library/Application Support/based`, so the bundle
stays self-consistent even under App Translocation (a quarantined unsigned app runs from a
randomized read-only path).

**Verification procedure (on macOS hardware — the Phase 7 checklist):**
1. Install from the DMG onto a path with no repo checkout → launch → the full UI renders.
2. Run a LanceDB query (exercises the DuckDB native stack + `libduckdb.dylib`).
3. Repeat 1–2 with the quarantine flag still set (translocated run) after Open Anyway.

### BASED-PACKAGE-LINUX: Self-contained Fedora and Arch packages
**Applies to:** based (core + shell-tauri + repo)
**Test category:** manual

`bun run package:linux` builds the UI, bundles core with its native addons and `libduckdb.so`,
and builds a Tauri RPM. The package includes an executable Bun runtime and installs its resources
under `/usr/lib/based`; it runs without a repo checkout or a separately installed Bun. Fedora 43
is the build baseline for Fedora 43+ x86_64. Runtime libraries are declared as RPM dependencies.
On x86_64 Arch Linux and Omarchy, `scripts/package-arch.sh` packages the checksum-verified
RPM payload with makepkg and emits a pacman package and its SHA-256 file.
The application-menu entry offers an SQL file handler without replacing the user's default.
Credentials use the session's unlocked Secret Service; data uses BASED-PLATFORM-PATHS.

**Verification procedure:**
1. On Fedora 43, install the build dependencies from `docs/development.md`, run
   `bun install --frozen-lockfile`, `bun run typecheck`, and `bun run test` with an unlocked keyring.
2. `bun run package:linux` produces `dist/based-<version>-fedora-x86_64.rpm` and `.rpm.sha256`;
   verify with `sha256sum -c` and inspect resources and dependencies with `rpm -qlp` / `rpm -qpR`.
3. Install the RPM in a clean Fedora environment, launch from outside the checkout with no Bun
   on PATH, and confirm the full UI renders. Create a local LanceDB table and run a SQL query
   against it (exercises LanceDB, DuckDB, and the companion shared library).
4. Save/read/delete a secret with the isolated test keyring. Open/cancel native file dialogs;
   confirm last-window-close exits the shell and its core child. Open an SQL file by argv.

- 2026-10-25 PASS: Fedora 43 build and typecheck; 674 tests passed, 75 skipped (live DB/manual).
  Installed UI, XDG paths, credential write/delete, LanceDB table creation and DuckDB SQL passed.
  Clean Fedora 44 installation under a normal user also passed those checks, single-instance
  forwarding, native open-file dialog/cancellation, normal last-window-close, and core-child
  cleanup. Desktop entry validated with `%F`.

### BASED-INSTALLER-WIN: Windows installer
**Applies to:** based (repo `scripts/`)
**Test category:** manual

`scripts/package-win.ps1` produces `dist/based-<version>-Setup.exe` (Inno Setup; version read
from `shell-tauri/tauri.conf.json` — the single source of truth, which
`scripts/bump-version.ps1` keeps in step with `shell-tauri/Cargo.toml` and the generated
`core/src/version.ts`). It builds the UI, runs `shell-tauri/bundle-core.ts`, builds the Tauri
shell with `tauri build --no-bundle` (Tauri's own NSIS bundler is not used for release), stages
`based-shell.exe` + the `core`/`ui`/`bun` resource dirs + `icon.ico`, and hands that tree to
`scripts/installer.iss`. The installer is per-user (`PrivilegesRequired=lowest`, no UAC),
installs to `{localappdata}\Programs\based`, creates a Start Menu shortcut (desktop shortcut as
an unchecked task), and registers an Apps & Features uninstall entry. The Inno `AppId` is
unchanged from the electrobun era, so installing over an old electrobun install upgrades it in
place — one Apps & Features entry — and an `[InstallDelete]` rule removes the stale
`bin`/`Resources` launcher tree at install time. Uninstall removes the install dir (including
runtime logs), shortcuts, and all registry keys written at install; user data in
`%APPDATA%\based` (app.db, agent.db) and Credential Manager secrets are left in place.

**Verification procedure:**
1. `pwsh scripts/package-win.ps1` (needs Inno Setup 6 + the Rust toolchain) →
   `dist/based-<version>-Setup.exe`.
2. Install → app in Start Menu, entry in Settings → Apps; launch shows the Tauri shell.
3. On a machine with an old electrobun install: install → still exactly one "based" entry;
   `{localappdata}\Programs\based\bin\launcher.exe` gone.
4. Uninstall → install dir + registry keys gone; `%APPDATA%\based` still present.

- 2026-07-25 PASS (electrobun-era installer, steps 1–2; superseded by the Tauri packaging).
- Tauri-based installer pass pending a human run of the procedure above.

### BASED-INSTALLER-MAC: macOS distribution (DMG + Homebrew cask)
**Applies to:** based (repo)
**Test category:** manual

Two install paths, both unsigned (a deliberate decision — see the macos-port plan):

- **DMG** — built by CI (`bun x @tauri-apps/cli build` on a macOS runner), published on the
  release as `based-<version>-macos-arm64.dmg` with its SHA-256 in the notes. Because the app is
  unsigned, Gatekeeper shows *"'based' is damaged and can't be opened"*; since macOS 15 the
  Control-click → Open bypass no longer works, so the documented routes are System Settings →
  Privacy & Security → **Open Anyway**, or `xattr -cr /Applications/based.app`. This is documented
  in the README install section and in every release's notes (the CI publish job writes it).
- **Homebrew cask (primary)** — `brew tap cyronius/based && brew install --cask based
  --no-quarantine` skips quarantine entirely. The tap repo (`Cyronius/homebrew-based`) holds
  `Casks/based.rb`, rendered from `scripts/homebrew-cask.rb.tmpl` and pushed by the release
  workflow on every tag, so the cask never drifts from the latest release.

`.sql` association: `shell-tauri/Info.plist` (merged into the bundle's generated Info.plist by
the Tauri bundler) declares a `CFBundleDocumentTypes` entry for `sql` at **`LSHandlerRank:
Alternate`** — based registers as an *available* handler without stealing the user's existing
default, matching BASED-SQL-ASSOC-WIN's non-destructive stance.

**Verification procedure (on macOS hardware — the Phase 7 checklist):**
1. Install from the DMG; confirm the "damaged" dialog appears and both documented bypasses work.
2. `brew install --cask based --no-quarantine` from the tap → app launches with no Gatekeeper
   friction; `brew upgrade` after the next release moves it forward.
3. Right-click a `.sql` → Open With lists based; the previous default handler is unchanged;
   double-click with based as chosen handler opens it as a tab (BASED-OPEN-SQL-ARGV).

### BASED-RELEASE-CI: Tag-triggered three-platform release pipeline
**Applies to:** based (repo)
**Test category:** manual

`scripts/release.ps1` owns only the local, human-in-the-loop half: preflight → version bump
(`bump-version.ps1`, `tauri.conf.json` remains the version source of truth) → CHANGELOG section
drafted from the commit log and **stopped for human editing** → commit, tag, push. The pushed
`v*` tag triggers `.github/workflows/release.yml`: a Windows job (pinned image; typecheck, full
test suite, `package-win.ps1` with Inno Setup from choco) and a macOS job (pinned image; the
BASED-PACKAGE-MAC bundle-layout verification, `tauri build`, DMG), and a Fedora 43 container job
(typecheck, tests with an isolated Secret Service, `package:linux`, RPM) build in parallel; all jobs
check that the tag matches `tauri.conf.json`'s version. An Arch job consumes the Fedora artifact,
builds and installs the pacman package, and checks its runtime. The publish job creates one GitHub
release carrying all four packages, their SHA-256s, the CHANGELOG section for that version, and the
per-platform unsigned-install instructions, then bumps the Homebrew cask (skipping with a
warning when the `TAP_PUSH_TOKEN` secret is absent, so a missing tap never blocks the release).

**Verification procedure:** cut a release with `scripts/release.ps1`; confirm the workflow goes
green, the release page shows all four packages with install notes, and `Casks/based.rb` in the tap
points at the new version with the DMG's real SHA-256.

### BASED-PUSH-CI: Checks on every pull request and push to main
**Applies to:** based (repo)
**Test category:** manual

`.github/workflows/ci.yml` runs on each pull request and each push to `main`: the secret guard
(BASED-SECRET-GUARD), the typecheck of all packages, the UI build, and the full test suite and the
browser tests (`specs/based/tests/e2e`) on Windows. It uses the same Bun version as `release.yml`. Tests that need a live database skip
themselves.

**Verification procedure:** open a pull request → the `typecheck`, `tests`, and `e2e` jobs run and report on it.

### BASED-SECRET-GUARD: Keys and env files are never committed
**Applies to:** based (repo)
**Test category:** unit

`scripts/check-secrets.ts` fails when a tracked path is an env file (`.env`, `.env.*`) or a key file
(`*.p8`, `*.pem`, `*.key`, `*_rsa_key*`). CI runs it on every tracked file. With `--staged` it checks
only staged files, for the optional pre-commit hook in `.githooks/`. It checks names, not contents.

**Acceptance criteria (`unit.secretGuard.test.ts`):**
- `.env`, `core/.env.local`, `based_rsa_key.p8`, `certs/server.pem` → refused, in any letter case and with either path separator
- `core/src/env.ts`, `docs/keys.md` → accepted

### BASED-SQL-ASSOC-WIN: .sql "Open with" registration
**Applies to:** based (installer)
**Test category:** manual

The installer registers based as an *available* handler for `.sql` — never overwriting the
user's existing default. All under HKCU: ProgID `based.sql` (friendly name, `DefaultIcon` →
`{app}\icon.ico`, open verb `"{app}\based-shell.exe" "%1"`),
`Software\Classes\.sql\OpenWithProgids\based.sql`, and Default Programs registration
(`Software\based\Capabilities` with `FileAssociations: .sql=based.sql`, plus
`Software\RegisteredApplications\based`). The open verb targets the app exe directly: Tauri's
exe receives argv (and the single-instance plugin forwards a second launch's argv to the
primary), so the electrobun-era `based-open.exe` stub is gone; the shell still consumes
`<dataDir>/pending-open.txt` so a stale stub-written registration keeps working across the
upgrade (BASED-OPEN-SQL-ARGV). The macOS counterpart — `CFBundleDocumentTypes` at
`LSHandlerRank: Alternate`, the same never-steal-the-default stance — is BASED-INSTALLER-MAC.

**Verification procedure:**
1. Right-click a `.sql` → Open with → based is listed and opens the file; the previous default
   app is unchanged.
2. Settings → Default apps → based offers `.sql`.
3. Uninstall → based gone from Open with and Default apps.

- 2026-07-25 PASS (electrobun-era stub registration; superseded by the direct-exe verb).
- Direct `based-shell.exe` verb pass pending a human run of the procedure above.

### BASED-OPEN-SQL-ARGV: Opening OS-requested .sql paths at launch
**Applies to:** based (shell + ui)
**Test category:** manual

File-open requests — direct argv paths, argv forwarded by the Tauri single-instance plugin from
a second launch (relative paths resolved against the secondary's cwd; the secondary exits),
leftover lines in `<dataDir>/pending-open.txt` from an electrobun-era stub registration, and on
macOS `RunEvent::Opened` file URLs (macOS delivers file opens as Apple Events, never argv; both
cold-launch double-clicks and opens while running arrive this way) —
coalesce in the shell into one batch: Windows Explorer launches one process per selected file,
so the shell accumulates arriving file lists until ~300ms of silence, then dedupes and
dispatches the batch once. A batch opens **at most one window**: per BASED-SQL-OPEN-TARGET it
either lands as tabs in the last-focused window, or opens ONE new window carrying every path as
a repeated `open=<path>` URL-hash param. The UI opens each `open=` path (BASED-FILE-OPEN-SQL's
`openSqlFile`) into a query tab — titled by file name, `filePath` set — as soon as the window
has a connected session (fresh windows wait for the user's first connect; restored windows fire
right after restore); duplicates dedupe per window by `filePath`. File-open windows are additive
to BASED-WINDOW-RESTORE. A second launch with no files still opens a plain window immediately.

**Verification procedure:**
1. App not running: multi-select 3 `.sql` files → Enter → app starts with ONE window carrying
   them; after connecting, three tabs show the files' content and names.
2. App running (new-window mode): multi-select 3 `.sql` files → Enter → ONE new window in the
   same instance with three tabs; no blank extra windows.
3. App running (current-window mode): double-click a `.sql` → it opens as a tab in the
   last-focused window, which comes to the front.

- 2026-07-25 PASS (electrobun-era stub flow; superseded by native argv).
- 2026-07-31 PASS (Tauri spike: argv path opened a window per file; single-instance plugin
  forwarded a second launch's argv to the primary; superseded by batched at-most-one-window
  dispatch).
- Batched dispatch pass pending a human run of the procedure above.
- macOS `RunEvent::Opened` path pending the Phase 7 hardware pass (macos-port plan).

### BASED-SQL-OPEN-TARGET: Where an OS file-open lands
**Applies to:** based (shell + core + ui)
**Test category:** integration (core relay + setting) / manual (shell dispatch)

The `sqlFileOpenTarget` setting (`"current-window"` | `"new-window"`, default
`"current-window"`) decides where a file-open batch lands. The shell reads it from
`GET /api/settings` per batch, defaulting to current-window on any error, and tracks window
focus order itself (`WindowEvent::Focused`); multi-selected files always share one window in
both modes (BASED-OPEN-SQL-ARGV).

Current-window dispatch routes through core, because windows are External-URL webviews with no
Tauri IPC: the shell POSTs `{sid, paths}` to `/api/open-files` and focuses that window; core
relays an `{type: "open-files", paths}` event over the sid's SSE stream, **buffering the batch
until that sid's SSE stream attaches** (a restored window's page may not have booted yet) and
flushing it exactly once. The UI queues the paths and opens them sequentially once the window
has a connected session. With no window open (or in new-window mode), the shell opens one new
window with the whole batch in the hash.

The Settings → General control ("Opening .sql files") offers "In the last-used window" / "In a
new window".

**Acceptance criteria:**
- A fresh settings read includes `sqlFileOpenTarget: "current-window"`; a saved
  `"new-window"` round-trips
- `POST /api/open-files` with an attached SSE reader for the sid delivers one `open-files`
  event with the paths; another sid's stream sees nothing
- With no SSE client attached, the batch is buffered and flushed exactly once when the sid's
  stream attaches (a second attach gets nothing)
- Empty or missing `paths` → 400

**Verification (manual, shell half):** procedure steps 1–3 of BASED-OPEN-SQL-ARGV, run in both
modes via Settings → General.

### BASED-MENU-MAC: macOS menu bar
**Applies to:** based (shell-tauri)
**Test category:** manual

On macOS the shell installs a real menu bar (`build_mac_menu` in `shell-tauri/src/main.rs`):

- **based** — About, Services, Hide/Hide Others/Show All, Quit (⌘Q)
- **File** — New Window (⌘N, works with zero windows open), Close Window (⇧⌘W — *not* ⌘W, which
  is the page's close-tab per BASED-UI-SHORTCUTS)
- **Edit** — Undo/Redo, Cut/Copy/Paste/Select All as predefined items. This submenu is
  functional, not decorative: WKWebView routes edit commands through the menu bar, so without it
  ⌘C/⌘V/⌘X/⌘A do nothing anywhere in the webview.
- **Window** — Minimize, Zoom, Full Screen

Windows deliberately has no menu bar. New Window and Close Window act via the same paths as
their non-menu equivalents (`create_window`; closing the focused window).

**Verification procedure (on macOS hardware):**
1. Type in the query editor and a text input: ⌘C/⌘V/⌘X/⌘A and ⌘Z all work
2. File → New Window (and ⌘N) opens a window; ⇧⌘W closes the focused window; ⌘W closes a tab
3. With every window closed, File → New Window still works from the menu bar

### BASED-WINDOW-LIFECYCLE-MAC: close ≠ quit on macOS
**Applies to:** based (shell-tauri)
**Test category:** manual

On macOS, closing the last window leaves the app running (menu bar + dock icon alive, core child
alive with every window's restorable state); the run loop's `ExitRequested` handler prevents the
exit when no exit code is carried. An explicit quit (⌘Q / menu Quit) exits and kills the core
child. Clicking the dock icon with no visible windows (`RunEvent::Reopen`) opens a new window.
On Windows, closing the last window still exits the app.

**Verification procedure (on macOS hardware):**
1. Close every window → the app stays in the dock; clicking the dock icon opens a new window
2. Quit (⌘Q) → the app and the `bun` core child both terminate (verify in Activity Monitor)
3. Close the last window, reopen from the dock, and connect — window state restores normally
