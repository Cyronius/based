# Changelog

All notable changes to based are documented here. This project follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Releases are cut with `scripts/release.ps1`, which drafts the section below from the commit log
and then stops for it to be rewritten into something a human would want to read.

## [Unreleased]

### Added
- **PostgreSQL, MySQL, MariaDB, and SQLite** connections, with completion, table edits, scripts, ER diagrams, and plans.
- **pgvector:** vector, keyword, and hybrid search and the Embeddings Atlas on PostgreSQL tables.
- **FAISS:** open an index file read-only, with a metadata file for its rows. Vector search and the Embeddings Atlas work on it.
- SSH tunnels and SOCKS5 proxies for SQL Server, PostgreSQL, and MySQL.
- A session of its own for each query tab, with auto-commit or manual commit, **Commit**, and **Roll back**.
- A table designer that writes the SQL to create or change a table.
- Copy tables to another connection, also to another engine.
- A session monitor: who blocks whom, which locks they hold, and a way to end a session.
- Read-only connections: based refuses every write.
- The estimated plan of a query, without a run (Ctrl+L).
- Export of all rows of a query or table to CSV, Excel, JSON, JSON Lines, or SQL.
- Foreign keys in the Data view lead to the row, and to the rows that point at it.
- An explorer filter, Ctrl+P to go to an object, and lists of indexes, triggers, sequences, synonyms, and types.
- The explorer shows objects that a query created, changed, or dropped, without a new connect.
- SQL format (Shift+Alt+F), saved queries, and values for placeholders.
- SQLite files open in based from the system.

### Fixed
- The CSV import works on Snowflake.
- A restart of the core keeps the tabs, their results, and the active tab. A reopened window shows its last active tab.
- SQL Server errors show on the right line.
- The read-only check of the agent can no longer be misled by strings or comments.

## [0.1.9] - 2026-11-23

### Added
- AI providers: pick a profile's model from a dropdown of the models the endpoint reports, instead of typing the ID. Leaving the model blank is still valid.

## [0.1.8] - 2026-11-02

### Changed
- ui: show Capi bust avatar in collapsed right rail
- ux: critique passes 4 and 5 ΓÇö failed batches, laptop width, results space, cluster names
- checkpoint
- specs: archive the UX critique-pass plan with its outcome
- ux: polish ΓÇö Rows beside Run, choose-connection action, path truncation
- ux: vector-search toolbar keeps Run visible; tuning behind a disclosure
- ux: keyboard tree/tablist/listbox, shared Dialog, live regions, AA contrast
- ux: keep the working connection on a failed switch; show errors where results go
- ux: run selection or statement at cursor; reopen closed tabs; opt-in close confirm
- ux: name the connection in the window title and status bar; mark Capi tabs
- ux: gate chat Run on read-only SQL, harden approval cards
- site: add Fedora Linux download and install guide

## [0.1.7] - 2026-10-25

### Added

- Fedora 43+ x86_64 RPM with the Bun runtime, UI, native database libraries, application-menu
  launcher, and SQL file association. Install with `sudo dnf install ./based-0.1.7-fedora-x86_64.rpm`.
- Linux release builds and checks alongside Windows and macOS, plus `bun run package:linux`
  for local packaging and a SHA-256 checksum for each RPM.

### Fixed

- Linux stores application data under `$XDG_DATA_HOME/based` (default `~/.local/share/based`)
  instead of the current directory; development uses the separate `based-dev` directory.
- Standalone Linux file dialogs use Zenity or KDialog, including file filters and cancellation.
- Legacy credential values decode using the native platform's encoding on Linux and macOS.
- Release builds use Bun 1.4.4, avoiding a native-keyring test crash in Bun 1.3.14 on Linux.

## [0.1.6] - 2026-09-09

### Capi avatar redesign

* **Art:** Capi is redrawn from scratch with shading, layered eyes, a glossy muzzle, and rotatable
  ears, in `bust` (chat row) and `full` (rail) framings. Chibi proportions and a bigger head keep
  the face readable at the small chat size, where the old flat-fill art was basically invisible.
* **Motion:** breathing, head bob, blinking, and ear twitches all read at 96px now (the old 1%
  breathe scale was under a pixel), and pose crossfades dropped from 700ms to 220ms so expression
  changes actually register. `prefers-reduced-motion` still turns off the idle animation.
* **Reactive moods:** Capi's expression is now driven by real agent/chat state instead of picked
  at random every 30-90s.

## [0.1.5] - 2026-09-04

### macOS and Linux ports (experimental), LanceDB table creation, per-window sessions

* **macOS (Apple Silicon) — experimental.** The Tauri shell now runs on macOS: native file dialogs,
  a real menu bar, platform-correct accelerators (Cmd instead of Ctrl), window lifecycle and
  Apple Events handling, and platform-resolved data/credential paths (Application Support +
  Keychain). Packaged as an unsigned `.dmg` with a Homebrew cask. Treat it as a preview — it is
  younger and far less exercised than the Windows build.
* **Linux — in progress.** Not shipped and not buildable yet. Most of the shared groundwork landed
  with the macOS port; the remaining work is XDG paths and a secret store.
* **Release pipeline.** Pushing a `v*` tag now typechecks, tests, builds both the Windows installer
  and the macOS `.dmg` on pinned runners, publishes one GitHub release with both artifacts and
  their SHA-256s, and bumps the Homebrew tap. Windows releases no longer depend on one machine's
  local toolchain.
* **Electrobun shell removed.** `bun run dev` launches the Tauri shell; the old shell and its
  packaging are gone.
* **LanceDB:** create databases and tables from the app, including an agent tool that proposes a
  table and lets you review it before it is created.
* **Sessions are per window, not per tab.** Agent sessions and the connection API now scope to the
  window, which is what multi-window use actually implied.
* **SQL file opening:** multi-file `.sql` opens are coalesced into one window, and a new setting
  controls whether files open in the current window or a new one.
* **Agent profiles:** `model` is now optional for OpenAI-compatible providers (fixes Cerebras and
  similar endpoints that reject or ignore it), and a newly created profile activates on save.
* **UI:** results and output panes collapse to a thin bottom bar via chevrons; pill contrast fixed.
* **Fixes:** the core process no longer dies silently on startup failure, and a flaky thread-list
  test was stabilized.


## [0.1.4] - 2026-08-05

### Tauri desktop shell, agent resilience, and text zoom

This release replaces the Windows Electrobun build with a smaller Tauri 2 shell while preserving existing application behavior.

* **Tauri desktop shell:** Matching window management, session cleanup and restore, child-process lifecycle, Ctrl+N handling, devtools support, and single-instance behavior. The installer remains compatible with in-place upgrades and is slightly smaller and faster to launch.
* **Agent reliability:** Large tool results are truncated by cell and total payload size. Context overflows now recover automatically, while timeouts and step limits offer the option to continue instead of ending the run.
* **SQL Server feedback:** `describe_table` now clearly reports nonexistent objects and suggests valid object names.
* **Text zoom:** Added application-wide zoom through Ctrl+wheel, Ctrl+=, Ctrl+-, and Ctrl+0, with improved trackpad handling and debounced slider updates.
* **Windows packaging:** Removed obsolete Electrobun packaging components and updated the release pipeline to build the Tauri shell.
* **Visual updates:** Refreshed the application icons and Based logo assets.
* **Tests and specifications:** Expanded coverage for payload truncation, context recovery, agent behavior, SQL table lookup, packaging, and UI behavior.


## [0.1.3] - 2026-07-29

### Changed
- keyboard shortcut documentation

## [0.1.2] - 2026-07-28

### Changed
- snowflake
- bump version
- snowflake docs
- fix release script
- snowflake support

## [0.1.1] - 2026-07-28

- **Snowflake engine.** Connect with an account identifier and database (schema, warehouse, and
  role optional), with three auth modes: password, key pair (JWT) — the route past Snowflake's MFA
  policy for service accounts, supporting encrypted keys — and external-browser SSO. Full catalog
  introspection, table browsing and editing, scripting via `GET_DDL`, editor completion with
  Snowflake keywords, and an agent toolset built from Snowflake's actual capabilities (no
  `get_indexes` — Snowflake has no user-defined indexes; no plan capture — use `EXPLAIN` or
  `QUERY_HISTORY`). A wrong account identifier gets a descriptive error explaining the
  region/cloud identifier form instead of the driver's bare 404.

### Changed

- Engines are now declared in a registry of per-engine descriptors (fields, auth modes, dialect,
  capabilities, LSP, agent prose); connection dialogs render from the served engine profile, so
  adding an engine no longer touches the UI.

## [0.1.0] - 2026-07-26

First public release. Windows x64, unsigned installer.

### Engines

- **SQL Server / Azure SQL** over in-process `tedious`, with four auth modes: Entra ID interactive
  (system browser + loopback capture), Azure CLI credential, SQL login, and service principal.
- **LanceDB**, both cloud (`db://`) and local directories, including base-folder auto-detect that
  flattens every Lance database under a parent directory into the explorer as a schema.
- Local Lance connections get real SQL through an embedded DuckDB with the `lance` extension.
- Engine capabilities (`sql`, `search`, `write`, `orderedBrowse`, `script`, `relations`) are wired
  end to end, so the UI, the server routes, and the agent's toolset all light up from one source.

### Agent ("Ask Capi")

- Embedded Mastra agent over AG-UI, with provider profiles for OpenAI-compatible endpoints
  (LM Studio by default, no API key), OpenAI, Azure OpenAI, and Anthropic.
- Workspace-aware: reads your other open tabs' SQL and results, and opens new tabs whose results
  land in a real grid rather than in chat.
- The toolset is generated from the connection's capabilities. Tool names are stable across engines
  (`read_table`, `count_rows`, `describe_table`, `get_indexes`, `run_query`); parameters and
  descriptions vary, and a missing capability means the tool is absent rather than present and
  refusing. `get_connection_info` reports the whole surface in one call.
- Read-only by design. Writes and CSV imports reach the database only through an approval card you
  click, gated on the connection accepting writes. Every agent read goes to a local audit log.
- Per-tab conversation threads that survive a restart, a live tool-call activity feed, and
  Mermaid diagram rendering in the rail.

### Editor and results

- Monaco with LSP-backed completion and hover from two in-house language servers: one for T-SQL
  driven by the live authenticated connection, one for the DuckDB/DataFusion dialect.
- `GO` batch splitting, multiple result sets, cancel mid-query, real SQL error text, actual
  execution plans, and client statistics.
- Virtualized grids with client-side sort, a per-column filter mini-language, resizable auto-fit
  columns, and a shared export set (copy, copy as Markdown, CSV, open in Excel) that respects the
  sorted and filtered view.
- Table tabs with Details, editable Data, SQL, and Embeddings sub-views; transactional edit commit
  with a Review SQL preview; SSMS-style Script as.

### Embeddings Atlas

- Full-precision vectors streamed in a zero-copy binary wire format, reduced in a web worker
  (random projection, PCA, UMAP, k-means++ with automatic k) and rendered with deck.gl in 2D and
  3D, animating live as the layout converges.
- Lasso selection into a grid, find-similar via cosine kNN, TF-IDF cluster terms, and optional AI
  cluster naming.

### Search

- Vector, full-text, and hybrid search over LanceDB through one pipeline, with optional reranking.
- Reranker profiles support both the Cohere/TEI `/rerank` shape and OpenAI chat-completions
  yes/no logprob scoring, which turns any logprob-capable endpoint (including LM Studio, which has
  no rerank endpoint) into a reranker.

### App

- Multi-window with per-window session restore: reopens the windows that were open at last exit,
  each reconnecting and restoring its tabs.
- Self-healing sessions -- kill the core process mid-session and the window recovers with tabs intact.
- 32 themes across dark, midtone, and light, each with its own font trio, retinting the chrome,
  Monaco, both grids, and the WebGL canvas with no reload.
- Secrets in Windows Credential Manager, a per-launch bearer token on loopback, and per-user
  install with non-destructive `.sql` "Open with" registration.
