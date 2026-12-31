// Traces: BASED-FAISS-ENGINE, BASED-ENGINE-REGISTRY
import { FAISS_PERSONA, FAISS_SEARCH, faissBriefing } from "../agent/tools/faiss";
import { searchTools } from "../agent/tools/search";
import { DUCKDB_DIALECT } from "../db/dialect";
import type { EngineCapabilities } from "../db/types";
import { DUCKDB_KEYWORDS } from "../lsp/keywords";
import type { EngineDescriptor, ToolSet } from "./descriptor";
import { searchProfileFields } from "./searchFields";

const CAPABILITIES: EngineCapabilities = {
  sql: true,
  search: true,
  searchModes: ["vector"],
  write: false,
  createTable: false,
  orderedBrowse: true,
  script: false,
  relations: false,
  engine: "faiss",
  variant: "faiss",
  containers: null,
  wherePredicate: false,
  structuredFilters: true,
  countRows: true,
  takeByKey: false,
  transactions: false,
  indexIntrospect: true,
};

export const FAISS_ENGINE: EngineDescriptor = {
  profile: {
    id: "faiss",
    label: "FAISS",
    fields: [
      { key: "path", label: "Index file", kind: "file", fileKind: "faiss", required: true, placeholder: "C:\\data\\docs.faiss" },
      {
        key: "metadataFile",
        label: "Metadata file",
        kind: "file",
        fileKind: "metadata",
        help: "A FAISS index holds only vectors and IDs. This file adds the text and other columns: Parquet, CSV, TSV, JSON, JSONL, or SQLite.",
      },
      { key: "idColumn", label: "ID column", kind: "text", placeholder: "id", help: "The metadata column with the FAISS ID. Without it, the first row of the file belongs to ID 0, the second to ID 1, and so on." },
      { key: "metadataTable", label: "Metadata table", kind: "text", help: "Only for a SQLite file with more than one table." },
      ...searchProfileFields(),
    ],
    authModes: [
      {
        id: "faiss-file",
        label: "File",
        secretLabel: null,
        note: "Read-only. based never opens pickle files, such as the index.pkl that LangChain writes, because they can run code.",
      },
    ],
    namespace: { key: null, label: "Index", default: "", objectNoun: "table", objectNounPlural: "tables", grouping: "flat", noRoutines: true },
    subtitleField: "path",
    quote: { open: '"', close: '"', escape: '""' },
    dialect: "duckdb",
    defaultCapabilities: CAPABILITIES,
  },
  dialect: DUCKDB_DIALECT,
  loadAdapter: async (cfg) => {
    const { FaissAdapter } = await import("../db/faissAdapter");
    return new FaissAdapter(cfg, CAPABILITIES);
  },
  briefing: faissBriefing,
  persona: FAISS_PERSONA,
  lspKeywords: DUCKDB_KEYWORDS,
  loadLsp: async (adapter, send) => {
    const { DuckDbLspServer } = await import("../lsp/duckdbLsp");
    const withBridge = adapter as typeof adapter & { requireSqlBridge(): import("../db/duckBridge").DuckBridge };
    return new DuckDbLspServer(async () => {
      const bridge = withBridge.requireSqlBridge();
      await bridge.ensureReady();
      return bridge;
    }, send as never);
  },
  tools: (deps) => searchTools(deps as Parameters<typeof searchTools>[0], FAISS_SEARCH) as ToolSet,
  agentProse: {
    namespaceParam: () => null,
    namespaceDefault: "",
    objectsSummary: () => "the one table of the index",
    describeFormats: ["columns"],
    describeDescription: "Describe the table: each column with its type, and the vector column with its size and metric. Schema only — never row data.",
    tableParam: "Table name",
    runQuery: () => ({
      description:
        "Execute a read-only DuckDB SQL query over the index's rows: faiss_id and the metadata columns. Aggregates, GROUP BY, ILIKE, and CTEs are available. The vectors are not visible here. Mutating statements are rejected; the connection is read-only.",
      sqlParam: "A single read-only SELECT / CTE statement (DuckDB dialect)",
    }),
    indexes: {
      description: "Report the kind of the FAISS index (Flat, HNSW, IVF, PQ, …) and its metric.",
      emptyNote: "This table has no index.",
    },
  },
};
