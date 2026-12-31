// Type-only imports, so the scripter/dialect ↔ types cycle is erased at build time.
import type { ParamValues } from "@based/sql";
import type { SqlDialect } from "./dialect";
import type { LanceColumnSpec } from "./lanceSchema";
import type { ScriptAction, ScriptInput } from "./scripter";

export type AuthType =
  | "entra-interactive"
  | "azure-cli"
  | "sql-login"
  | "service-principal"
  // LanceDB: cloud connects with uri (db://slug) + apiKey (via the secret channel) + region;
  // local connects with uri = a filesystem directory and needs no secret.
  | "lancedb-cloud"
  | "lancedb-local"
  // Snowflake authenticates itself (no Azure credential): password and key-pair both ride the
  // secret channel — keypair stores a JSON blob (see secrets.ts) because it needs two values —
  // and external-browser SSO needs no stored secret at all.
  | "snowflake-password"
  | "snowflake-keypair"
  | "snowflake-oauth"
  | "sqlite-file"
  | "postgres-password"
  | "mysql-password"
  | "faiss-file";

/** Which database engine a connection targets. Absent on legacy configs → treated as "mssql"
 *  (see engineOf in adapterFactory). Never read cfg.engine directly; always go through engineOf. */
export type DbEngine = "mssql" | "lancedb" | "snowflake" | "sqlite" | "postgres" | "mysql" | "faiss";

// Traces: BASED-AGENT-SURFACE-VARIANT — the engine alone doesn't determine what a connection can
// do: the three LanceDB shapes differ on SQL, on folder qualification, and on what a table name
// even means. Every capability-driven consumer (agent surface, personas, UI gating) branches on
// this, never on `engine` plus a private isCloud() the caller can't see.
export type ConnectionVariant =
  | "mssql"
  | "lancedb-local"
  | "lancedb-basefolder"
  | "lancedb-cloud"
  | "snowflake"
  | "sqlite"
  | "postgres"
  | "mysql"
  | "faiss";

export interface ConnectionConfig {
  id: string;
  name: string;
  /** The browse scope: a SQL database, a Lance directory name, a warehouse database. Cross-engine
   *  enough to stay top-level — the database switcher, history rows and createAdapter all key on
   *  it — and simply blank on engines that have no such level. */
  database: string;
  authType: AuthType;
  /** Engine discriminator. Optional for back-compat: undefined means "mssql". */
  engine?: DbEngine;
  // Traces: BASED-CONN-SETTINGS-BAG — every engine-specific field (server, uri, region, account,
  // warehouse, encrypt, …) lives here, addressed by the key its FieldSpec declares. Read it through
  // settingStr/settingBool in ./connectionSettings, never directly, so a legacy row that hasn't
  // been re-saved yet still resolves.
  settings: Record<string, unknown>;
  // Traces: BASED-LANCE-CONN-DEFAULT-PROFILES — which embedding model to use is a property of how
  // THIS dataset's vectors were built, so the default lives on the connection rather than app-wide:
  // two directories built by different pipelines can never borrow each other's model (a same-dim
  // mismatch would return plausible garbage that no dimension check can catch).
  /** LanceDB only: embedding profile used when a search supplies text with no explicit profile id. */
  defaultEmbeddingProfileId?: string | null;
  /** LanceDB only: reranker profile offered for this connection. Never auto-applied to an agent
   *  search (one chat completion per candidate on the openai api) — the id must be passed. */
  defaultRerankerProfileId?: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Input for create/update/test — may carry the secret transiently; never persisted with it. */
export interface ConnectionInput extends Omit<ConnectionConfig, "id" | "createdAt" | "updatedAt"> {
  id?: string;
  secret?: string;
  /** The SSH password, key passphrase, or proxy password; stored apart from the settings like `secret`. */
  tunnelSecret?: string;
}

/** Traces: BASED-TUNNEL-HOST-KEY */
export interface HostKeyInfo {
  host: string;
  port: number;
  type: string;
  fingerprint: string;
  /** The key in base64: what the user trusts, and what later connections compare. */
  key: string;
  /** The fingerprint that was trusted before, when the key changed. */
  known: string | null;
}

export type DbObjectType = "table" | "view" | "procedure" | "function";

export interface DbObject {
  schema: string;
  name: string;
  type: DbObjectType;
}

export interface TableColumn {
  name: string;
  type: string;
  maxLength: number | null;
  precision: number | null;
  scale: number | null;
  nullable: boolean;
  isPrimaryKey: boolean;
  isForeignKey: boolean;
  fkTarget: string | null;
  /** Vector metadata (LanceDB, pgvector). Absent/false for other columns. */
  isVector?: boolean;
  /** Fixed-size-list length, e.g. 768 or 1536. */
  vectorDimension?: number | null;
  /** ANN index distance metric, if the column is indexed. */
  vectorMetric?: "l2" | "cosine" | "dot" | "l1" | null;
  /** Element type of a vector column, e.g. "float32". */
  elementType?: string | null;
}

export interface ColumnInfo {
  name: string;
  type: string;
}

export interface RoutineParameter {
  name: string;
  type: string;
  mode: "in" | "out" | "inout";
  ordinal: number;
}

/** JSON-safe cell value on the wire. Large binary and vector cells are summarized so a single row
 *  never carries a megabyte of bytes or a 1536-dim embedding into the grid or the model's context. */
export type WireValue =
  | string
  | number
  | boolean
  | null
  | { $: "bin"; len: number; preview: string }
  | { $: "vec"; dim: number; preview: number[] };

export type QueryChunk =
  | { type: "resultset"; columns: ColumnInfo[] }
  | { type: "rows"; rows: WireValue[][] }
  | { type: "resultsetEnd"; rowCount: number; truncated: boolean }
  | { type: "plan"; format: "showplan-xml"; xml: string; estimated?: boolean }
  | { type: "plan"; format: "duckdb-json"; json: string; estimated?: boolean }
  | { type: "message"; text: string }
  /** `line` is batch-relative, `textLine` is in the submitted text; `statement` = the script stopped there, `batch` = later batches still ran. */
  | {
      type: "error";
      message: string;
      line?: number;
      textLine?: number;
      /** 1-based column on textLine where the engine points, when it says. */
      textColumn?: number;
      code?: number;
      statement?: number;
      statementCount?: number;
      batch?: number;
    }
  | { type: "cancelled" }
  /** `statementCount`: how many statements (or GO batches) the text held, when the engine split it. */
  | {
      type: "done";
      durationMs: number;
      status: "ok" | "error" | "cancelled";
      statementCount?: number;
      /** How the run left the tab's session (BASED-TAB-TRANSACTION); absent when the run had no session. */
      transaction?: TransactionState;
    };

/** "manual": the first statement opens a transaction, and only Commit or Rollback ends it. */
export type TransactionMode = "auto" | "manual";
export interface TransactionState {
  mode: TransactionMode;
  open: boolean;
}

/** Per-run overrides for execute(). `capturePlan`/`captureStats` wrap the batch with
 *  SET STATISTICS XML/IO/TIME ON; `rowCap` overrides the adapter's default row cap
 *  (backs the tab bar's fetch-size input) for this run only. */
export interface ExecuteOptions {
  capturePlan?: boolean;
  captureStats?: boolean;
  /** Ask for the plan of each statement and run none of them. */
  estimate?: boolean;
  rowCap?: number;
  /** Ask the engine itself to refuse writes. Engines without such a mode ignore it. */
  readOnly?: boolean;
  /** Send whole binary values and vectors, not previews. For a file, never for the grid. */
  fullValues?: boolean;
  /** Values for the placeholders in the text (BASED-QUERY-PARAMS). Without them the text runs as it is. */
  params?: ParamValues;
}

export type ConnectionStatus = "disconnected" | "connecting" | "connected" | "reconnecting";

export interface QueryExecution {
  cancel(): void;
  completion: Promise<{ status: "ok" | "error" | "cancelled"; durationMs: number }>;
}

/** One query tab's own database session (BASED-TAB-SESSION). Opens on the first run. */
export interface QuerySession {
  readonly transaction: TransactionState;
  /** Throws when a run is still active. */
  execute(sql: string, onChunk: (chunk: QueryChunk) => void, opts?: ExecuteOptions): QueryExecution;
  /** Throws when a transaction is open. */
  setMode(mode: TransactionMode): Promise<TransactionState>;
  commit(): Promise<TransactionState>;
  rollback(): Promise<TransactionState>;
  /** Cancels a run and drops the connection, which rolls back an open transaction. */
  close(): Promise<void>;
}

/** A parameterized command for the transactional write path. `value` is the JSON-safe wire form;
 *  the adapter infers the SQL type from the JS runtime value (NULLs bind as NVarChar — implicit
 *  conversion to the target column is safe). Never string-interpolate cell data into `sql`. */
export interface DbCommandParam {
  name: string;
  value: WireValue;
}
export interface DbCommand {
  sql: string;
  params?: DbCommandParam[];
}
export interface CommandResult {
  rowsAffected: number[];
  error: string | null;
}

/** One page of a table's rows plus the column metadata (with PK flags) and the ordering key used. */
export interface TablePage {
  columns: TableColumn[];
  rows: WireValue[][];
  orderBy: string[];
}

// Traces: BASED-TABLE-DETAILS — full table introspection for the scripter + enriched Details view.
export interface ScriptTableColumn extends TableColumn {
  collation: string | null;
  isIdentity: boolean;
  identitySeed: number | null;
  identityIncrement: number | null;
  /** Non-null ⇒ computed column. */
  computedDefinition: string | null;
  computedPersisted: boolean;
}
export interface TableIndex {
  name: string;
  /** e.g. "CLUSTERED" | "NONCLUSTERED" | "NONCLUSTERED COLUMNSTORE"; on LanceDB the index type
   *  reported by indexStats ("IVF_PQ", "HNSW_SQ", "FTS", "BTREE", …). */
  typeDesc: string;
  isUnique: boolean;
  isPrimaryKey: boolean;
  isUniqueConstraint: boolean;
  filterDefinition: string | null;
  keyColumns: Array<{ name: string; descending: boolean }>;
  includedColumns: string[];
  // Traces: BASED-INDEX-INTROSPECT — vector-engine fields, absent on SQL Server. `numUnindexedRows`
  // is the usual explanation for "search got slow" or "search can't find a row I just added": those
  // rows are scanned exactly (or missed) rather than served from the ANN index.
  /** ANN distance metric, when the index is a vector index. */
  distanceType?: "l2" | "cosine" | "dot" | "l1" | null;
  numIndexedRows?: number | null;
  numUnindexedRows?: number | null;
  /** Sub-index count (LanceDB splits large indices). */
  numIndices?: number | null;
}
export interface TableForeignKey {
  name: string;
  columns: string[];
  refSchema: string;
  refTable: string;
  refColumns: string[];
  /** "NO_ACTION" | "CASCADE" | "SET_NULL" | "SET_DEFAULT". */
  onDelete: string;
  onUpdate: string;
  isDisabled: boolean;
}
export interface TableCheckConstraint {
  name: string;
  definition: string;
  /** Column-scoped check's column, or null for a table-level check. */
  column: string | null;
  isDisabled: boolean;
}
export interface TableDefaultConstraint {
  name: string;
  column: string;
  definition: string;
}
export interface TableTrigger {
  name: string;
  isInsteadOf: boolean;
  isDisabled: boolean;
  events: string[];
}
export interface TableDetails {
  schema: string;
  name: string;
  columns: ScriptTableColumn[];
  indexes: TableIndex[];
  foreignKeys: TableForeignKey[];
  checkConstraints: TableCheckConstraint[];
  defaultConstraints: TableDefaultConstraint[];
  triggers: TableTrigger[];
}

// Traces: BASED-RELATIONS — bulk FK-relationship introspection for the ER diagram.
export interface RelationsTable {
  schema: string;
  name: string;
  columns: Array<{ name: string; type: string; isPrimaryKey: boolean; isForeignKey: boolean; nullable: boolean }>;
}
export interface RelationsForeignKey {
  name: string;
  schema: string;
  table: string;
  columns: string[];
  refSchema: string;
  refTable: string;
  refColumns: string[];
}
export interface RelationsGraph {
  tables: RelationsTable[];
  foreignKeys: RelationsForeignKey[];
}

// Traces: BASED-TABLE-ORDERBY — server-side sort + filter for table browse.
export type TableFilterOp = "eq" | "ne" | "gt" | "ge" | "lt" | "le" | "like" | "is-null" | "not-null";
export interface TableFilter {
  column: string;
  op: TableFilterOp;
  /** Absent for is-null / not-null. Rides as a typed parameter, never interpolated. */
  value?: string | number;
}
export interface TableSort {
  column: string;
  dir: "asc" | "desc";
}

export interface TestResult {
  ok: boolean;
  error?: string;
  serverVersion?: string;
  identity?: string;
  hostKey?: HostKeyInfo;
}

/** A search result set: column metadata plus rows (vector cells summarized as {$:"vec"}). Score
 *  columns (e.g. `_distance`, `_relevance_score`) arrive as ordinary numeric columns. */
export interface SearchRows {
  columns: ColumnInfo[];
  rows: WireValue[][];
}

export type SearchMode = "text" | "vector" | "hybrid";

/** A resolved (secret-fetched) embedding backend — never carries a bare profile id past the server
 *  route boundary; the wire request only ever has `embeddingProfileId`. */
export interface ResolvedEmbeddingProfile {
  baseUrl: string;
  model: string;
  apiKey?: string;
  /** Traces: BASED-LANCE-EMBED-DIM — called with the size of every embedding this profile actually
   *  produces, so the profile can learn its own dimension without a separate probe call. Wired by
   *  resolveEmbeddingProfile; absent in contexts with no store to write back to. */
  onDimension?: (dimension: number) => void;
}

/** How a reranker profile's endpoint is called (BASED-LANCE-RERANK-OPENAI). `rerank` = the classic
 *  Cohere/TEI `POST {baseUrl}/rerank` shape; `openai` = one chat-completions call per document,
 *  scoring yes/no logprobs (the Qwen3-Reranker causal-LM trick). Absent = `rerank` (legacy). */
export type RerankerApi = "rerank" | "openai";

/** A resolved reranker backend (Cohere/TEI rerank endpoint, or an OpenAI-compatible
 *  chat-completions endpoint scored via logprobs — see RerankerApi). */
export interface ResolvedRerankerProfile {
  baseUrl: string;
  model?: string;
  apiKey?: string;
  api?: RerankerApi;
  /** openai api only: the Qwen3-Reranker task instruction (`<Instruct>:` line). Default:
   *  "Given a web search query, retrieve relevant passages that answer the query". */
  instruction?: string;
}

/** Per-run knobs for the external rerank call, independent of which profile is selected. */
export interface RerankerRunOptions {
  /** How many of the sampleSize candidates the endpoint scores/returns (Cohere/TEI `top_n`;
   *  applied based-side after scoring in the openai api). */
  topN?: number;
  /** Passed through if the endpoint accepts it; harmless no-op otherwise. Ignored by the openai
   *  api, which always scores at temperature 0. */
  temperature?: number;
}

/** Wire-level unified search request (server route body + agent tool params) — carries profile
 *  *ids*, not resolved secrets. Vector (semantic), full-text (keyword), and hybrid search all go
 *  through this one shape; `where` is an engine filter predicate, not SQL DML, and applies to all
 *  three modes. */
export interface SearchRequest {
  /** Base-folder name (the `folder` the agent passes) — disambiguates a table name that exists in
   *  more than one folder. Ignored on single-database and cloud connections. */
  schema?: string;
  table: string;
  mode: SearchMode;
  /** Text query. Required for text/hybrid; for vector mode, required unless `vector` is given. */
  query?: string;
  /** Raw query embedding. If given for vector/hybrid, `embeddingProfileId` is not consulted. */
  vector?: number[];
  /** Which vector column to search. Required in practice only when a table has more than one —
   *  LanceDB otherwise picks the sole vector column itself (BASED-LANCE-VECTOR-COLUMN). */
  vectorColumn?: string;
  /** Prefilter predicate — LanceDB predicate syntax, NOT DuckDB SQL. Supported on all three modes. */
  where?: string;
  columns?: string[];
  /** Initial candidate pool fetched via the native search, before reranking. Default 50.
   *  (Renamed from `sampleSize`: it is an over-fetch pool, never a row sample.) */
  candidatePool?: number;
  /** Final row count after reranking/filtering (== k). Default 10, capped by candidatePool. */
  keepSize?: number;
  embeddingProfileId?: string;
  rerankerProfileId?: string;
  rerankerOptions?: RerankerRunOptions;
  /** Column supplying "document" text sent to the rerank endpoint. Defaults to a heuristic
   *  (first non-vector string column). */
  rerankTextColumn?: string;
  // Traces: BASED-SEARCH-PARAM-NAMES — based-side score thresholds, applied to whatever the final
  // score column is (`_distance`, `_relevance_score`, or `_rerank_score`) and direction-aware, so
  // "min" always means "keep the better ones" regardless of which way that score sorts. The old
  // names (`floor`/`delta`) read as bounds on a number and were used backwards.
  /** Drop rows whose final score is worse than this threshold. */
  minScore?: number;
  /** Drop rows whose final score trails the #1 result's score by more than this. */
  maxScoreGapFromTop?: number;
  // Traces: BASED-LANCE-SEARCH-KNOBS — Lance SDK vector-query tuning knobs. Vector/hybrid modes
  // only; combining any of them with mode:"text" throws before querying. All are no-ops on an
  // unindexed column (exact search) except distanceRange, which always bounds.
  /** Distance metric for the query. With an ANN index, the index's own metric governs — a
   *  mismatched value gives surprising scores (see the lance-search skill). */
  distanceType?: "l2" | "cosine" | "dot";
  /** IVF partitions to probe — the primary recall/latency dial. */
  nprobes?: number;
  /** Re-rank this×k candidates with exact vectors — the standard recall fixup. */
  refineFactor?: number;
  /** HNSW candidate-list size (the HNSW equivalent of nprobes). */
  ef?: number;
  /** Apply `where` AFTER the ANN search instead of prefiltering. */
  postfilter?: boolean;
  /** Skip the ANN index entirely: exact ground-truth search. */
  bypassVectorIndex?: boolean;
  /** Engine-side score bounds (complements based-side floor/delta). */
  distanceRangeLower?: number;
  distanceRangeUpper?: number;
}

/** Adapter-level params: same shape as SearchRequest, but with resolved embedding/reranker
 *  backends instead of ids. Only server.ts (and the agent tools) build this from a request. */
export interface SearchParams extends Omit<SearchRequest, "embeddingProfileId" | "rerankerProfileId"> {
  embeddingProfile?: ResolvedEmbeddingProfile;
  rerankerProfile?: ResolvedRerankerProfile;
}

// Traces: BASED-EMBED-VECTORS — a full-precision sample of one vector column plus the table's
// non-vector cells, fetched for the Embeddings visualization. Unlike every other read path, the
// vectors here are NOT summarized to a preview: `vectors` is the raw n×dim row-major float block.
export interface VectorSampleColumn {
  name: string;
  type: string;
}

export interface VectorSampleResult {
  /** Vector dimension (fixed-size-list size of the sampled column). */
  dim: number;
  /** Rows actually sampled (vectors.length / dim); rows with null/ragged vectors are skipped. */
  count: number;
  /** Total rows in the table, so the UI can say "5,000 of 182,340". */
  totalRows: number;
  /** True when count < totalRows (limit, row cap, or byte budget kicked in). */
  sampled: boolean;
  /** Non-vector columns included in `rows`, in cell order. */
  columns: VectorSampleColumn[];
  /** count × columns.length JSON-safe cells (strings capped to textCap). */
  rows: unknown[][];
  /** Row-major count×dim float block. Excluded from the JSON header on the wire. */
  vectors: Float32Array;
}

/** What an engine can do. Consumers (server endpoints, UI affordances, the agent surface) gate on
 *  these rather than assuming every engine supports SQL or writes. `execute`/`runCommands` still
 *  exist on every adapter, but on an engine that lacks a capability they return a graceful error
 *  (an error QueryChunk / a CommandResult with `error`) rather than doing work. */
// Traces: BASED-TABLE-DESIGN
export interface DesignColumn {
  /** Stays the same when the name changes; indexes and keys point to it. */
  id: string;
  /** The name in the database, or null for a new column. */
  was: string | null;
  name: string;
  /** As the engine writes it, such as "varchar(50)". */
  type: string;
  nullable: boolean;
  /** An SQL expression, or "" for none. */
  default: string;
  identity: boolean;
  /** The expression of a computed column. The form can only rename or remove it. */
  computed: string | null;
  /** Engine text that a changed definition must not lose, such as ON UPDATE or a comment. */
  keep?: string;
  /** The same for text types only: character set and collation. */
  textKeep?: string;
  defaultName?: string;
}

export interface DesignIndex {
  id: string;
  was: string | null;
  name: string;
  columns: Array<{ column: string; descending: boolean }>;
  unique: boolean;
  /** Set when the index has more than the form can show. It can stay or go. */
  locked: string | null;
  constraint?: boolean;
  keep?: string;
}

export interface DesignForeignKey {
  id: string;
  was: string | null;
  name: string;
  columns: string[];
  refSchema: string;
  refTable: string;
  refColumns: string[];
  onDelete: string;
  onUpdate: string;
  keep?: string;
}

export interface TableDesign {
  schema: string;
  name: string;
  columns: DesignColumn[];
  primaryKey: string[];
  primaryKeyName: string | null;
  primaryKeyKeep?: string;
  indexes: DesignIndex[];
  foreignKeys: DesignForeignKey[];
  /** SQLite: the text of the table, its indexes, and its triggers, for a rebuild. */
  source?: { table: string; others: Array<{ name: string; sql: string }>; foreignKeys: boolean };
  /** Rules that stay as they are. */
  notes?: string[];
}

/** Traces: BASED-EXPLORER-CATALOG */
export type CatalogKind = "index" | "trigger" | "sequence" | "synonym" | "type";

export interface CatalogObject {
  type: CatalogKind;
  schema: string;
  name: string;
  /** The table of an index or a trigger. */
  table: string | null;
  detail: string | null;
}

// Traces: BASED-SESSION-MONITOR
export interface ServerSessionInfo {
  id: string;
  /** Tells two sessions with the same id apart, because a server can use an id again. */
  token: string;
  user: string;
  host: string | null;
  program: string | null;
  database: string | null;
  state: "running" | "waiting" | "idle" | "idle in transaction" | "unknown";
  waitingFor: string | null;
  blockedBy: string[];
  inTransaction: boolean;
  /** How long the session has been in this state. */
  seconds: number | null;
  /** The statement that runs, or the last one. */
  sql: string | null;
}

export interface ServerActivity {
  sessions: ServerSessionInfo[];
  /** What this account cannot see. */
  note: string | null;
}

export interface ServerLock {
  object: string;
  kind: string;
  mode: string;
  granted: boolean;
  count: number;
}

export interface StopSession {
  id: string;
  token: string;
  /** "cancel" stops the statement; "end" also closes the session. */
  how: "cancel" | "end";
}

export interface EngineCapabilities {
  /** Arbitrary SQL via execute() and the raw-SQL editor. */
  sql: boolean;
  /** Vector / keyword / hybrid search via search(). */
  search: boolean;
  /** The searches this engine can run. Default: all three. */
  searchModes?: SearchMode[];
  /** Keyword search cannot run without a full-text index. */
  textSearchNeedsIndex?: boolean;
  /** Row writes via runCommands() / the editable grid. */
  write: boolean;
  /** Table creation via the adapter's createTable() (BASED-LANCE-CREATE-TABLE). Deliberately
   *  narrower than `write`: local LanceDB can create empty tables while rows stay read-only, and
   *  SQL engines create tables through DDL (`run_mutation`) instead. */
  createTable: boolean;
  /** Server-side ORDER BY / WHERE on readTablePage (BASED-TABLE-ORDERBY). False on unordered
   *  engines (LanceDB) — the Data tab's headers stay non-interactive there. */
  orderedBrowse: boolean;
  /** Object DDL scripting: getTableDetails + the T-SQL scripter (BASED-TABLE-DETAILS). */
  script: boolean;
  /** FK-relationship introspection for the ER diagram (BASED-RELATIONS). */
  relations: boolean;
  // Traces: BASED-AGENT-SURFACE-VARIANT — the fields below exist so the agent surface can be
  // *generated* rather than described in prose conditionals the model has to evaluate against a
  // variant it cannot see. Everything here is knowable at connect time.
  /** The engine this connection targets — the same value engineOf(cfg) returns. */
  engine: DbEngine;
  /** The connection shape. Finer than `engine`: the three LanceDB variants differ materially. */
  variant: ConnectionVariant;
  /** Base-folder names — the qualifier in `folder.main.table`, and the only legal values of the
   *  agent's `folder` param. Null on every variant that has no folder namespace. */
  containers: string[] | null;
  /** A free-text engine predicate (LanceDB `where`) on readTablePage / countRows. */
  wherePredicate: boolean;
  /** Structured column/op/value filters on readTablePage (T-SQL, parameterized). */
  structuredFilters: boolean;
  /** countRows() is implemented. */
  countRows: boolean;
  /** takeRows() (fetch by key values) is implemented. */
  takeByKey: boolean;
  /** openSession() is implemented: each query tab has its own session and can hold a transaction. */
  transactions: boolean;
  /** getIndexes() is implemented — what makes "IVF or HNSW?" a lookup instead of a guess. */
  indexIntrospect: boolean;
  /** getTableDesign() is implemented, and designSql() knows the dialect. */
  tableDesign?: boolean;
  /** The kinds that listCatalog() and catalogDdl() know. Absent: none. */
  catalog?: CatalogKind[];
  /** The ways to stop another session. Absent: the engine has no session list. */
  stopSession?: Array<StopSession["how"]>;
}

export interface DatabaseAdapter {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  /** Connect, run the engine's lightweight liveness check, and disconnect. Used by testConnection. */
  probe(): Promise<TestResult>;
  /** Static description of what this engine supports; drives server/UI/agent gating. */
  readonly capabilities: EngineCapabilities;
  /** How this engine spells SQL: quoting, bind placeholders, paging, identifier case. Callers that
   *  build SQL for the connection (the grid's write path) read it from here rather than branching
   *  on engine. Engines without `write` still expose one; it is simply never exercised. */
  readonly dialect: SqlDialect;
  readonly database: string;
  listDatabases(): Promise<string[]>;
  listSchemas(): Promise<string[]>;
  listObjects(): Promise<DbObject[]>;
  getTableColumns(schema: string, table: string): Promise<TableColumn[]>;
  /** Read a page of a table's rows ordered by a stable key (PK if present, else the first column),
   *  capped by the adapter's row cap. Engines with `orderedBrowse` additionally honor a user sort
   *  (stable-key tiebreak appended) and parameterized filters (BASED-TABLE-ORDERBY). */
  readTablePage(
    schema: string,
    table: string,
    opts: { offset: number; limit: number; orderBy?: TableSort[]; filters?: TableFilter[]; where?: string; fullValues?: boolean },
  ): Promise<TablePage>;
  /** Row count, optionally narrowed. Present when `capabilities.countRows` is true. `where` is the
   *  engine predicate (LanceDB); `filters` is the structured, parameterized form (SQL Server).
   *  Traces: BASED-LANCE-SCAN. */
  countRows?(schema: string, table: string, opts?: { where?: string; filters?: TableFilter[] }): Promise<number>;
  /** Fetch rows whose `keyColumn` matches one of `keys`. Literals are escaped here, never by the
   *  caller. Present when `capabilities.takeByKey` is true. Traces: BASED-LANCE-SCAN. */
  takeRows?(
    schema: string,
    table: string,
    opts: { keyColumn: string; keys: Array<string | number>; columns?: string[] },
  ): Promise<TablePage>;
  /** Index metadata. Present when `capabilities.indexIntrospect` is true. Traces: BASED-INDEX-INTROSPECT. */
  getIndexes?(schema: string, table: string): Promise<TableIndex[]>;
  /** SQL definition text (CREATE VIEW/PROCEDURE/FUNCTION body). Present when capabilities.sql is true. */
  getObjectDefinition?(schema: string, name: string): Promise<string | null>;
  /** Full table introspection for scripting + the enriched Details view (BASED-TABLE-DETAILS).
   *  Present when capabilities.script is true. */
  getTableDetails?(schema: string, name: string): Promise<TableDetails>;
  /** Engine-native object scripting. When present, callers prefer it over the pure T-SQL scripter —
   *  an engine that can generate its own DDL (Snowflake's GET_DDL) always does it better than we can
   *  rebuild it from catalog rows, and this keeps scripter.ts from growing a dialect per engine.
   *  Traces: BASED-SNOWFLAKE-SCRIPT. */
  scriptObject?(input: ScriptInput, action: ScriptAction): Promise<string>;
  /** Traces: BASED-TABLE-DESIGN. Present when `capabilities.tableDesign` is true. */
  getTableDesign?(schema: string, name: string): Promise<TableDesign>;
  /** Traces: BASED-EXPLORER-CATALOG. Indexes that a key made are left out: they belong to the table. */
  listCatalog?(kind: CatalogKind): Promise<CatalogObject[]>;
  catalogDdl?(object: CatalogObject): Promise<{ create: string; drop: string }>;
  /** Traces: BASED-SESSION-MONITOR. Present when `capabilities.stopSession` is. */
  listSessions?(): Promise<ServerActivity>;
  listLocks?(sessionId: string): Promise<ServerLock[]>;
  stopSession?(target: StopSession): Promise<void>;
  /** Bulk tables + FK edges for the ER diagram (BASED-RELATIONS). Present when
   *  capabilities.relations is true. */
  getRelations?(schemaFilter?: string): Promise<RelationsGraph>;
  /** The foreign keys from and to one table. Without it, callers filter getRelations(). */
  getTableRelations?(schema: string, table: string): Promise<RelationsForeignKey[]>;
  /** Stored procedure / function parameter list. Present when capabilities.sql is true. */
  getRoutineParameters?(schema: string, name: string): Promise<RoutineParameter[]>;
  /** Run parameterized commands in a single all-or-nothing transaction. On an engine without `write`
   *  capability this returns a CommandResult with `error` set rather than mutating. */
  runCommands(commands: DbCommand[]): Promise<CommandResult>;
  /** Stream a query. On an engine without `sql` capability this emits an error chunk rather than running. */
  execute(sql: string, onChunk: (chunk: QueryChunk) => void, opts?: ExecuteOptions): QueryExecution;
  /** A session for one query tab. Present when `capabilities.transactions` is true. */
  openSession?(): QuerySession;
  /** Unified vector/keyword/hybrid search, with based-side prefiltering, optional external
   *  reranking, and floor/delta score filtering. Present when capabilities.search is true. */
  search?(params: SearchParams): Promise<SearchRows>;
  /** Create an empty table with an explicit schema. Present when `capabilities.createTable` is
   *  true. `folder` targets (or creates) a base-folder sub-database on connections that have them
   *  (BASED-LANCE-CREATE-TABLE). */
  createTable?(spec: { name: string; folder?: string; columns: LanceColumnSpec[] }): Promise<{ columns: TableColumn[] }>;
  /** Full-precision sample of one vector column for the Embeddings visualization
   *  (BASED-EMBED-VECTORS). Present only on engines that store vectors. */
  readVectorSample?(
    schema: string,
    table: string,
    opts: { column: string; limit: number; textCap?: number },
  ): Promise<VectorSampleResult>;
  onStatus(cb: (status: ConnectionStatus, detail?: string) => void): void;
}
