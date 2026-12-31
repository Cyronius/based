// Traces: BASED-MYSQL-ENGINE, BASED-ENGINE-REGISTRY
import { MYSQL_PERSONA, mysqlBriefing } from "../agent/tools/mysql";
import { MYSQL_DIALECT } from "../db/dialect";
import { MYSQL_KEYWORDS } from "../lsp/keywords";
import type { EngineDescriptor } from "./descriptor";
import { TUNNEL_FIELDS } from "./tunnelFields";

export const MYSQL_ENGINE: EngineDescriptor = {
  profile: {
    id: "mysql",
    label: "MySQL / MariaDB",
    fields: [
      { key: "host", label: "Host", kind: "text", required: true, placeholder: "localhost" },
      { key: "port", label: "Port", kind: "text", placeholder: "3306" },
      { key: "database", label: "Database", kind: "text", required: true, placeholder: "app" },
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
      ...TUNNEL_FIELDS,
    ],
    authModes: [{ id: "mysql-password", label: "Password", secretLabel: "Password" }],
    namespace: { key: null, label: "Database", default: "", objectNoun: "table", objectNounPlural: "tables", grouping: "typed" },
    subtitleField: "host",
    quote: { open: "`", close: "`", escape: "``" },
    dialect: "mysql",
    defaultCapabilities: {
      sql: true,
      search: false,
      write: true,
      createTable: false,
      orderedBrowse: true,
      script: true,
      relations: true,
      engine: "mysql",
      variant: "mysql",
      containers: null,
      wherePredicate: false,
      structuredFilters: true,
      countRows: true,
      takeByKey: false,
      transactions: true,
      indexIntrospect: true,
    },
  },
  dialect: MYSQL_DIALECT,
  loadAdapter: async (cfg, getSecret, opts) => {
    const { MysqlAdapter } = await import("../db/mysqlAdapter");
    return new MysqlAdapter(cfg, getSecret, { database: opts?.database, tunnel: opts?.tunnel });
  },
  briefing: mysqlBriefing,
  persona: MYSQL_PERSONA,
  lspKeywords: MYSQL_KEYWORDS,
  loadLsp: async (adapter, send) => {
    const { SqlLspServer } = await import("../lsp/sqlLsp");
    const source = adapter as typeof adapter & {
      listAllColumns(): Promise<Array<{ schema: string; table: string; column: string; type: string; isPrimaryKey: boolean }>>;
    };
    return new SqlLspServer(
      { listObjects: () => adapter.listObjects(), listAllColumns: () => source.listAllColumns() },
      send as never,
      { dialect: MYSQL_DIALECT, keywords: MYSQL_KEYWORDS },
    );
  },
  agentProse: {
    namespaceParam: () => null,
    namespaceDefault: "",
    objectsSummary: () => "tables, views, procedures, and functions",
    describeFormats: ["columns", "ddl", "drop", "drop-create", "alter", "select", "insert"],
    describeDescription:
      'Describe one table, view, procedure, or function. format: "columns" (default) returns each column with its type, nullability, and key/FK metadata. "ddl" returns the server\'s own CREATE text, with the triggers of a table; "drop", "drop-create", "alter", "select", and "insert" return the corresponding MySQL templates. Returns text and schema only — it never executes anything; to run DDL, propose it through run_mutation.',
    tableParam: "Table, view, procedure, or function name",
    runQuery: () => ({
      description:
        "Execute a read-only MySQL query against this connection: aggregates, JOINs, GROUP BY, window functions, CTEs, JSON functions. Use LIMIT while exploring. Mutating statements are rejected — propose those through run_mutation.",
      sqlParam: "A single read-only SELECT / CTE statement (MySQL)",
    }),
    indexes: {
      description: "List a table's indexes: name, type, uniqueness, and key columns in order. Use it to judge whether a query has a usable index before proposing one.",
      emptyNote: "This table has no indexes.",
    },
  },
};
