# Based

<!-- impeccable:product-schema 1 -->

## Platform

web

This record describes the GitHub Pages marketing surface for the Based desktop application.

## Users

Developers and people working with databases who need to query, inspect, and explore SQL Server, PostgreSQL, MySQL / MariaDB, SQLite, Snowflake, LanceDB, and FAISS. The user confirmed that the site should lead with the full database workbench. Its demo shows all seven engines.

## Product Purpose

Based is a local desktop database client with an AI agent participating in the same workspace. The marketing site helps visitors understand the workbench and find the application downloads and documentation.

## Positioning

The agent can read open tabs, open query tabs, and put results in sortable, exportable grids. Proposed database changes require explicit user approval. The workspace is the product's central mechanism.

## Capabilities and Constraints

- SQL Server, PostgreSQL, MySQL / MariaDB, SQLite, Snowflake, LanceDB, and FAISS (read-only), as documented in README.md.
- SQL editing, data grids, schema inspection, query execution, and connection-aware agent tools.
- Vector, keyword, and hybrid search on LanceDB and pgvector, vector search on FAISS, plus an Embeddings Atlas.
- Local or hosted models through user-configured profiles; the desktop application does not bundle a model.
- Windows downloads, Fedora and Arch packages, and a macOS build for Apple Silicon. The user wants Windows, Linux, and macOS shown as equal platforms.
- The user explicitly authorized implementing the selected design and publishing it as the repository's GitHub Pages site at https://cyronius.github.io/based/. The marketing site is a buildless static page under site/. It contains an illustrative browser-local workbench demo; the desktop application remains separate.

## Brand Commitments

Preserve the name `based`. It has four meanings, and the copy can use them: slang for bold, distilled to the base, foundational, and part of "database". An uncomplicated UX is the main selling point. Write plain, direct copy: no clipped slogans, no groups of three fragments, no "X, not Y" lines. The user wants the site to look like the current app. The page uses the theme tokens in ui/src/theme.ts, with Ledger as the default, and replaces the earlier Mint Tabscape look. Capi is the tan capybara in ui/src/components/CapiAvatar.tsx. Do not redraw Capi.

## Evidence on Hand

README.md contains the product narrative and installation instructions. docs/screenshots contains workspace, agent, approval, search, schema, plan, theme, and Atlas demonstrations. assets/icon-source.png is the existing app icon master. Do not invent customer counts, testimonials, benchmarks, prices, or additional engine support.

## Open Decisions

None. Download links use the latest public release API, with the latest-release page as the fallback.
