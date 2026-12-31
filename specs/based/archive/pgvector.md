# pgvector

**Status:** complete.

## Problem

Vector, keyword, and hybrid search, the search tools of the agent, and the Embeddings view worked only on
LanceDB. A PostgreSQL database with pgvector showed vectors as long text.

## Change

- `searchPipeline.ts` holds the steps that all engines share: embed, check the size, fetch, rerank,
  threshold, and cut. An engine supplies only the fetch.
- The agent's search tools moved to `agent/tools/search.ts`. Each engine supplies its own text and settings.
- The names lost their `Lance` prefix. The route is now `POST /api/session/search`.
- Tuning in the Data tab has Distance, and HNSW candidates or IVF probes when the table has such an index.
- `EngineCapabilities.textSearchNeedsIndex` tells the UI that LanceDB cannot search words without an index.
- The tests run pgvector in PGlite (PostgreSQL in WebAssembly), so they need no server and also run in CI.

## Spec impact

- **New:** `BASED-PGVECTOR-SEARCH`, `BASED-PGVECTOR-COLUMNS`, `BASED-PGVECTOR-AGENT`.
- **Modified:** `BASED-LANCE-SEARCH-UNIFIED` (a search for some columns returns only those),
  `BASED-LANCE-SEARCH-UI` (which modes a PostgreSQL table can run).

## Not included

- `sparsevec` and `bit` columns, and indexes on `binary_quantize(...)`.
- A connection sees an extension that was added after connect only when it connects again.
