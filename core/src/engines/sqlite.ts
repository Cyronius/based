// Traces: BASED-SQLITE-ENGINE, BASED-ENGINE-REGISTRY
import { SQLITE_PERSONA, sqliteBriefing } from "../agent/tools/sqlite";
import { SQLITE_DIALECT } from "../db/dialect";
import { SQLITE_KEYWORDS } from "../lsp/keywords";
import type { EngineDescriptor } from "./descriptor";

export const SQLITE_ENGINE: EngineDescriptor = {
  profile: {
    id: "sqlite",
    label: "SQLite",
    fields: [
      {
        key: "path",
        label: "Database file",
        kind: "file",
        required: true,
        placeholder: "C:\\data\\app.db",
        fileKind: "sqlite",
      },
      { key: "create", label: "Create the file if it does not exist", kind: "checkbox", default: false },
      { key: "foreignKeys", label: "Enforce foreign keys", kind: "checkbox", default: true },
    ],
    authModes: [{ id: "sqlite-file", label: "File", secretLabel: null }],
    namespace: { key: null, label: "Database", default: "", objectNoun: "table", objectNounPlural: "tables", grouping: "typed", noRoutines: true },
    subtitleField: "path",
    quote: { open: '"', close: '"', escape: '""' },
    dialect: "sqlite",
    defaultCapabilities: {
      sql: true,
      search: false,
      write: true,
      createTable: false,
      orderedBrowse: true,
      script: true,
      relations: true,
      engine: "sqlite",
      variant: "sqlite",
      containers: null,
      wherePredicate: false,
      structuredFilters: true,
      countRows: true,
      takeByKey: false,
      transactions: true,
      indexIntrospect: true,
    },
  },
  dialect: SQLITE_DIALECT,
  loadAdapter: async (cfg) => {
    const { SqliteAdapter } = await import("../db/sqliteAdapter");
    return new SqliteAdapter(cfg);
  },
  briefing: sqliteBriefing,
  persona: SQLITE_PERSONA,
  lspKeywords: SQLITE_KEYWORDS,
  loadLsp: async (adapter, send) => {
    const { SqlLspServer } = await import("../lsp/sqlLsp");
    const source = adapter as typeof adapter & {
      listAllColumns(): Promise<Array<{ schema: string; table: string; column: string; type: string; isPrimaryKey: boolean }>>;
    };
    return new SqlLspServer(
      { listObjects: () => adapter.listObjects(), listAllColumns: () => source.listAllColumns() },
      send as never,
      { dialect: SQLITE_DIALECT, keywords: SQLITE_KEYWORDS },
    );
  },
  agentProse: {
    namespaceParam: () => null,
    namespaceDefault: "",
    objectsSummary: () => "tables and views",
    describeFormats: ["columns", "ddl", "drop", "drop-create", "select", "insert"],
    describeDescription:
      'Describe one table or view. format: "columns" (default) returns each column with its declared type, nullability, and key/FK metadata. "ddl" returns the original CREATE text with its indexes and triggers; "drop", "drop-create", "select", and "insert" return the corresponding SQLite templates. Returns text and schema only — it never executes anything; to run DDL, propose it through run_mutation.',
    tableParam: "Table or view name",
    runQuery: () => ({
      description:
        "Execute a read-only SQLite query against this file: aggregates, JOINs, GROUP BY, window functions, CTEs, JSON functions, EXPLAIN QUERY PLAN. Use LIMIT while exploring. Mutating statements are rejected — propose those through run_mutation.",
      sqlParam: "A single read-only SELECT / CTE statement (SQLite SQL)",
    }),
    indexes: {
      description: "List a table's indexes: key columns with sort direction, uniqueness, and the filter of a partial index.",
      emptyNote: "This table has no indexes besides its rowid.",
    },
  },
};
