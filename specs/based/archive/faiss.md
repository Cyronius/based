# FAISS index files

**Status:** complete.

## Problem

FAISS is a common vector store, but its index file holds only vectors and IDs. based could not open one,
and the text that belongs to the vectors is in another file.

## Change

- New engine `faiss`. A connection is one index file, and an optional metadata file with the other columns.
- `faissFile.ts` reads the file format itself. It supports plain vectors in Flat, HNSW, and IVF indexes, with
  or without an ID map. A search compares the query with every vector, so the result is exact and needs no
  download. One million vectors of 384 numbers take about 0.6 seconds.
- A compressed index (PQ, SQ) no longer holds the original numbers. Only there, a search uses the `faiss`
  community extension of DuckDB, which DuckDB downloads on first use.
- `DuckBridge` (`duckBridge.ts`) holds the DuckDB code that LanceDB and FAISS share.
- `EngineCapabilities.searchModes` tells the UI that FAISS has vector search only.
- The SQL view of a table leaves out the schema when the engine has none.
- The test files come from the FAISS library (`tests/fixtures/faiss/make.py`), with the library's own answers.

## Spec impact

- **New:** `BASED-FAISS-ENGINE`, `BASED-FAISS-FILE`, `BASED-FAISS-ROWS`, `BASED-FAISS-SEARCH`.
- **Modified:** none.

## Not included

- Any change to an index file.
- Pickle files, such as the `index.pkl` of LangChain, because they can run code.
- Binary indexes, and IVF indexes with their lists in a second file.
- Vectors in SQL. SQL sees the IDs and the metadata.
- Search in a compressed index on Windows on ARM: DuckDB has no `faiss` extension there.
