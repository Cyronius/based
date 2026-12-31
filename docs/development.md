# Development

based is a Bun workspace with five packages:

| Package | What it is |
|---|---|
| `core/` | Bun server. Every bit of logic and every secret lives here: engine adapters, the agent, the language servers, storage, import/export. REST + NDJSON query streaming + SSE + a WebSocket LSP endpoint on `127.0.0.1:<port>`, behind a per-launch bearer token. |
| `sql/` | Pure TypeScript SQL text rules per dialect: lexer, statement split, read-only check. Core and ui both import it. |
| `ui/` | React 19 + Vite + Tailwind webview. Talks only to core. |
| `shell-tauri/` | Tauri 2 native window. Deliberately thin and disposable — it spawns core as a child process and points a window at it. The only shell: dev and release run the same one. |
| `specs/` | Requirements (`specs/based/spec.md`) and the tests that verify them. |

## Prerequisites

- **Bun 1.4.4** (the release/CI version; Bun 1.3.14 crashes in Linux native-keyring tests)
- **The Rust toolchain** (`rustup`) — the shell is Rust, so `bun run dev` builds it. The first
  `bun run dev` on a clean checkout compiles it and takes a few minutes; after that it is
  near-instant. If you are only working on `core` or `ui`, the `dev:core` + `dev:ui` browser loop
  below needs no Rust at all.
- **Windows 11 x64, macOS arm64, or Fedora 43+ x86_64** for the native shell. Secrets use
  Credential Manager, Keychain, or Linux Secret Service respectively.
- For the installer: **Inno Setup 6** (`winget install JRSoftware.InnoSetup`) and .NET Framework
  4.x.
- On Fedora, install the native build dependencies:

  ```sh
  sudo dnf install gcc gcc-c++ make rust cargo pkgconf-pkg-config webkit2gtk4.1-devel \
    openssl-devel libxdo-devel libsecret-devel librsvg2-devel curl unzip file
  ```

  Run an unlocked Secret Service (GNOME Keyring or KWallet with Secret Service enabled) to save
  credentials. Browser-only development uses `zenity` or `kdialog` for file dialogs; the native
  shell uses its own dialogs.

```sh
bun install
```

## Dev loops

Three ways to run it, fastest feedback first.

**`bun run dev` — the one you want.** [scripts/dev.ts](../scripts/dev.ts) starts core in watch mode
and Vite, waits for both to listen, then launches the Tauri window pointed at Vite
(`BASED_DEV_URL=http://localhost:5183`, which makes the shell skip spawning its own core). Full hot
reload inside the real window. Ctrl-C, or closing the window, tears all three down. Logs interleave
in one terminal. Rust changes are not hot-reloaded — restart to rebuild the shell.

**`bun run dev:core` + `bun run dev:ui` — browser loop.** Same core (port 7042, token `dev`) and
Vite (port 5183, proxying `/api`), but you iterate at http://localhost:5183 in a browser. The
client falls back to token `dev` when there's no URL hash, so there's no auth wiring to do.

**`bun run shell` — production-like smoke test.** The same Tauri shell with no `BASED_DEV_URL`, so
it spawns core as a real child process and serves the static `ui/dist` — the packaged topology, from
the checkout. No watch, no HMR — run `bun run build:ui` after UI changes or you'll be looking at a
stale bundle.

```sh
bun run dev            # core + Vite + Tauri window, all with HMR
bun run dev:core       # core alone on 127.0.0.1:7042
bun run dev:ui         # Vite alone on 5183
bun run build:ui       # -> ui/dist
bun run shell          # Tauri window + core child over ui/dist
bun run typecheck      # core, ui, shell-tauri
bun run check:secrets  # refuse tracked keys and env files
bun test               # specs
bun run test:e2e       # the app in a headless browser
```

CI runs all of these and `build:ui` on every pull request and every push to main. To check for keys
and env files before each commit too, run this once per clone:

```sh
git config core.hooksPath .githooks
```

## Tests

```sh
bun test               # from the repo root; runs specs/
```

Unit tests run anywhere. **Integration tests need a real SQL Server** and self-skip without one —
they will not fail, they will report why they skipped. Point them at a database you control:

```powershell
$env:BASED_TEST_SERVER = "your-server.database.windows.net"
$env:BASED_TEST_DB     = "your_database"
az login
bun test
```

There is deliberately **no default** for those variables ([specs/based/tests/_devDb.ts](../specs/based/tests/_devDb.ts)):
a real hostname must never be committed, and a silent fallback would make a green run ambiguous
about which database it actually hit. Auth is `AzureCliCredential`, so `az login` has to be current.

For a local SQL Server, set a SQL login too. The suites then use it in place of the Azure identity,
without encryption:

```powershell
$env:BASED_TEST_SERVER   = "127.0.0.1,1433"
$env:BASED_TEST_USER     = "your_login"
$env:BASED_TEST_PASSWORD = "your_password"
```

Most suites only need connect + read. The table-edit suites additionally probe for `CREATE TABLE`
permission and skip themselves if it isn't there.

The Postgres suite (`integration.postgres.test.ts`) runs when `BASED_TEST_PG_HOST` is set. It also reads
`BASED_TEST_PG_PORT`, `BASED_TEST_PG_DB`, `BASED_TEST_PG_USER`, `BASED_TEST_PG_PASSWORD`, and
`BASED_TEST_PG_TLS` (default `require`). It works in a schema of its own and drops it at the end. One test
expects a server certificate that no public authority signed.

The pgvector suite needs no server: it runs PostgreSQL in WebAssembly (PGlite). Set
`BASED_TEST_PGVECTOR_URL=postgres://user:password@host:port/database` to run it on a real one.

The MySQL suite (`integration.mysql.test.ts`) runs when `BASED_TEST_MYSQL_HOST` is set. It also reads
`BASED_TEST_MYSQL_PORT`, `BASED_TEST_MYSQL_DB`, `BASED_TEST_MYSQL_USER`, `BASED_TEST_MYSQL_PASSWORD`, and
`BASED_TEST_MYSQL_TLS`. The user must be able to create databases; the suite drops its own at the end. Set
`BASED_TEST_MARIADB_PORT` to run the same tests on a MariaDB server on that host.

The Snowflake suites need **no live account** — they assert connect-option construction, the
bounded connect, and the driver-environment workaround, and run anywhere.

## Browser tests

```sh
bunx playwright install --only-shell chromium   # once
bun run test:e2e                                # all of them
bun run test:e2e transactions                   # one file
```

The tests in [specs/based/tests/e2e](../specs/based/tests/e2e) use the app as a user does, in a headless
browser. Each test starts its own core with an empty data folder, and core serves the built page
(`ui/dist`), so your own based data stays as it is. The run builds the page first when its source is
newer. They need Node 22.13 or later, because Playwright does not run on Bun.

SQLite, LanceDB, FAISS, pgvector, and the agent need no setup: PostgreSQL runs in WebAssembly, and a
small local server plays the model. `servers.e2e.ts` uses the `BASED_TEST_*` variables above for SQL
Server (with a SQL login), PostgreSQL, and MySQL, and skips an engine without them. After a failure,
`dist/e2e` has a screenshot and a trace of each failed test.

The native shell is not part of these tests: its windows, its file dialogs, and the installer.

## Spec-driven changes

`specs/based/spec.md` is authoritative. Every requirement has an ID (`BASED-*`), a test category,
and either an executable test or a written verification procedure. Tests carry a
`// Traces: BASED-XXX` comment linking back. If you change specified behavior, update the spec in
the same change. See [CONTRIBUTING.md](../CONTRIBUTING.md).

## Building the installer

```powershell
.\scripts\package-win.ps1      # -> dist\based-<version>-Setup.exe
```

Five steps: build the UI, bundle the core (`shell-tauri/bundle-core.ts` →
`dist-core/{core,ui,bun}`), build the Tauri shell (`tauri build --no-bundle`; Tauri's own NSIS
bundler is not used — Inno Setup is the installer, and keeping the electrobun-era Inno `AppId`
means installing over an old install upgrades it in place instead of registering a second
"based"), stage `based-shell.exe` + resources + icon, and run Inno Setup. The version comes from
[shell-tauri/tauri.conf.json](../shell-tauri/tauri.conf.json), which is the single source of
truth. Requires Inno Setup 6 (`winget install JRSoftware.InnoSetup`) and the Rust toolchain.

## Building for macOS

```
Actions tab -> "build (macOS)" -> Run workflow
```

macOS apps cannot be cross-compiled from Windows: the macOS SDK is licensed to Apple hardware, and
`tauri build` shells out to `hdiutil` and `iconutil` to make the bundle. So the build runs on a
GitHub-hosted macOS runner — real Mac hardware — via
[.github/workflows/build-macos.yml](../.github/workflows/build-macos.yml), and no Mac is needed to
produce a `.dmg`. Standard runners are free for public repositories.

Same first three steps as Windows (`build:ui` → `bundle-core.ts` → `tauri build`), but it bundles a
`.dmg` rather than handing an unbundled exe to Inno Setup, and it checks the bundle layout first
(`libduckdb.dylib` present, `bun/bun` present and executable) so a misbuild fails at the runner
instead of on a user's machine.

The port work this workflow existed to de-risk has landed: dialogs are relayed to the shell
(`/api/shell/dialogs`), the macOS menu/lifecycle/file-open conventions are implemented, and
shortcuts are platform-correct. What remains is verification on real hardware — Phase 7 of
[specs/based/plans/macos-port.md](../specs/based/plans/macos-port.md).

## Building for Fedora

```sh
bun install --frozen-lockfile
bun run package:linux
# dist/based-<version>-fedora-x86_64.rpm and .rpm.sha256
```

Build on Fedora 43 for compatibility with Fedora 43 and later. The script builds the UI, bundles
core and its native libraries, and builds the Tauri RPM using `tauri.linux.conf.json`. It bundles
the host's Bun runtime, so build on the target architecture. No globally installed Tauri CLI is
needed. The RPM registers an SQL file handler without changing the default application.

The **build (Fedora)** workflow can be run manually and is also called by the release workflow.
Its tests run under an isolated D-Bus session with an unlocked GNOME Keyring.

## Packaging for Arch Linux and Omarchy

On x86_64 Arch or Omarchy with `base-devel` installed, run the following from the checkout
as a regular user. The script verifies the RPM against its companion checksum, then packages
the tagged executables, native libraries, UI, license, icons and desktop entry with `makepkg`.

```sh
gh release download v0.1.8 --pattern '*-fedora-x86_64.rpm*' --dir dist
bash scripts/package-arch.sh dist/based-0.1.8-fedora-x86_64.rpm
(cd dist && sha256sum -c based-0.1.8-1-x86_64.pkg.tar.zst.sha256)
```

The release workflow runs this same script against the Fedora job's RPM, installs the result
with pacman in an Arch container, and checks the shell libraries, desktop entry and native addons.

## Cutting a release

```powershell
.\scripts\release.ps1 patch            # or minor / major / -Version 1.0.0
.\scripts\release.ps1 patch -DryRun    # bump + changelog draft only, publish nothing
```

The local half: preflight (clean tree, on `main`) → bump → draft a `CHANGELOG.md` section from the
commit log and **stop for you to rewrite it** → commit, tag, push. The tag push triggers
[release.yml](../.github/workflows/release.yml), which typechecks, tests, builds the Windows
installer (Inno Setup via choco), macOS `.dmg`, Fedora RPM and Arch package, publishes one GitHub
release with all four packages + SHA-256s + per-platform install notes, and bumps the
`Cyronius/homebrew-based` cask (needs the `TAP_PUSH_TOKEN` secret; skips with a warning if absent).

Version bumping alone:

```powershell
.\scripts\bump-version.ps1 patch -WhatIf   # print the transition, write nothing
.\scripts\bump-version.ps1 minor
```

It rewrites the version in `shell-tauri/tauri.conf.json` and `shell-tauri/Cargo.toml` (kept in
step — Cargo.toml feeds the exe's file-version metadata) and regenerates
[core/src/version.ts](../core/src/version.ts), which is committed so a fresh clone typechecks
without running the script first. The version reaches the status bar via `/api/health`.

**Builds happen in CI, not locally.** `release.ps1` used to build the installer on this machine
(Inno Setup + Rust toolchain required locally); Phase 6 of the
[macOS port plan](../specs/based/plans/macos-port.md) split it at the build boundary, so releases
are reproducible from the repository alone and all three platforms build from the same tag.

### Note on PowerShell scripts

Keep `scripts/*.ps1` **ASCII-only**. Windows PowerShell 5.1 decodes `.ps1` files as ANSI, so a
UTF-8 em-dash or curly quote — even inside a comment — corrupts the parse of the entire script.
