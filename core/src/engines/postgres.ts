// Traces: BASED-PG-ENGINE, BASED-ENGINE-REGISTRY
import { POSTGRES_PERSONA, POSTGRES_SEARCH, postgresBriefing } from "../agent/tools/postgres";
import { searchTools } from "../agent/tools/search";
import { POSTGRES_DIALECT } from "../db/dialect";
import { POSTGRES_KEYWORDS } from "../lsp/keywords";
import type { EngineDescriptor, ToolSet } from "./descriptor";
import { searchProfileFields } from "./searchFields";
import { TUNNEL_FIELDS } from "./tunnelFields";

export const POSTGRES_ENGINE: EngineDescriptor = {
  profile: {
    id: "postgres",
    label: "PostgreSQL",
    fields: [
      { key: "host", label: "Host", kind: "text", required: true, placeholder: "localhost" },
      { key: "port", label: "Port", kind: "text", placeholder: "5432" },
      { key: "database", label: "Database", kind: "text", required: true, placeholder: "postgres" },
      { key: "username", label: "Username", kind: "text", required: true },
      {
        key: "tls",
        label: "Encryption",
        kind: "select",
        default: "verify",
        options: [
          { value: "verify", label: "On, and check the certificate" },
          { value: "require", label: "On, but accept any certificate" },
          { value: "off", label: "Off" },
        ],
        help: 'Use "Off" for a local server without TLS.',
      },
      {
        key: "caFile",
        label: "CA certificate",
        kind: "file",
        fileKind: "cert",
        help: "Needed when the server's certificate comes from a private authority, for example on Amazon RDS.",
        visibleWhen: { field: "tls", equals: ["verify"] },
      },
      ...searchProfileFields("search", "For databases with the pgvector extension. "),
      ...TUNNEL_FIELDS,
    ],
    authModes: [{ id: "postgres-password", label: "Password", secretLabel: "Password" }],
    namespace: { key: "schema", label: "Schema", default: "public", objectNoun: "table", objectNounPlural: "tables", grouping: "typed" },
    subtitleField: "host",
    quote: { open: '"', close: '"', escape: '""' },
    dialect: "postgres",
    defaultCapabilities: {
      sql: true,
      search: false,
      write: true,
      createTable: false,
      orderedBrowse: true,
      script: true,
      relations: true,
      engine: "postgres",
      variant: "postgres",
      containers: null,
      wherePredicate: false,
      structuredFilters: true,
      countRows: true,
      takeByKey: false,
      transactions: true,
      indexIntrospect: true,
    },
  },
  dialect: POSTGRES_DIALECT,
  loadAdapter: async (cfg, getSecret, opts) => {
    const { PgAdapter } = await import("../db/pgAdapter");
    return new PgAdapter(cfg, getSecret, { database: opts?.database, tunnel: opts?.tunnel });
  },
  briefing: postgresBriefing,
  persona: POSTGRES_PERSONA,
  lspKeywords: POSTGRES_KEYWORDS,
  loadLsp: async (adapter, send) => {
    const { SqlLspServer } = await import("../lsp/sqlLsp");
    const source = adapter as typeof adapter & {
      listAllColumns(): Promise<Array<{ schema: string; table: string; column: string; type: string; isPrimaryKey: boolean }>>;
    };
    return new SqlLspServer(
      { listObjects: () => adapter.listObjects(), listAllColumns: () => source.listAllColumns() },
      send as never,
      { dialect: POSTGRES_DIALECT, keywords: POSTGRES_KEYWORDS },
    );
  },
  tools: (deps, caps) => (caps.search ? (searchTools(deps as Parameters<typeof searchTools>[0], POSTGRES_SEARCH) as ToolSet) : {}),
  agentProse: {
    namespaceParam: () => ({ key: "schema", description: "Schema (defaults to public)" }),
    namespaceDefault: "public",
    objectsSummary: () => "tables, views, materialized views, procedures, and functions, with their schema names",
    describeFormats: ["columns", "ddl", "drop", "drop-create", "alter", "select", "insert"],
    describeDescription:
      'Describe one table, view, procedure, or function. format: "columns" (default) returns each column with its type, nullability, and key/FK metadata. "ddl" returns a CREATE script (columns, constraints, indexes, triggers, comments) for a table, or the CREATE body for a view/procedure/function; "drop", "drop-create", "alter", "select", and "insert" return the corresponding PostgreSQL templates. Returns text and schema only — it never executes anything; to run DDL, propose it through run_mutation.',
    tableParam: "Table, view, procedure, or function name, in its stored case",
    runQuery: () => ({
      description:
        "Execute a read-only PostgreSQL query against this connection: aggregates, JOINs, GROUP BY, window functions, CTEs, JSON operators, EXPLAIN. Use LIMIT while exploring. Mutating statements are rejected — propose those through run_mutation.",
      sqlParam: "A single read-only SELECT / CTE statement (PostgreSQL)",
    }),
    indexes: {
      description:
        "List a table's indexes: name, access method, uniqueness, key and included columns, and the filter of a partial index. Use it to judge whether a query has a usable index before proposing one.",
      emptyNote: "This table has no indexes.",
    },
  },
};
