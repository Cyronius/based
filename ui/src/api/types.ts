// Wire types mirroring core/src/db/types.ts (kept separate so the webview never imports Bun-flavored
// modules). Traces: BASED-ENGINE-PROFILE-WIRE — engine ids, auth types and connection variants are
// deliberately NOT enumerated here any more. They arrive from GET /api/engines as data, so adding an
// engine is a core-only change and this file cannot drift out of step with the registry. Anything
// the UI needs to *do* per engine comes from an EngineProfile field, never from comparing an id.
import type { DialectId } from "@based/sql";

export type AuthType = string;
export type DbEngine = string;
export type ConnectionVariant = string;

export interface ConnectionConfig {
  id: string;
  /** The browse scope: a SQL database, a Lance directory name, a warehouse database. */
  database: string;
  name: string;
  authType: AuthType;
  engine?: DbEngine;
  /** Traces: BASED-CONN-SETTINGS-BAG — engine-specific fields, keyed by their FieldSpec.key. */
  settings: Record<string, unknown>;
  /** BASED-LANCE-CONN-DEFAULT-PROFILES: top-level rather than in `settings` because the profile
   *  deletion sweep scans them. Rendered via the embedding-profile/reranker-profile field kinds. */
  defaultEmbeddingProfileId?: string | null;
  defaultRerankerProfileId?: string | null;
  createdAt: string;
  updatedAt: string;
}

/** One control in the connection dialog. The dialog knows these kinds and no engine names. */
export interface FieldSpec {
  key: string;
  label: string;
  kind:
    | "text"
    | "password"
    | "select"
    | "checkbox"
    | "directory"
    | "file"
    | "embedding-profile"
    | "reranker-profile";
  required?: boolean;
  placeholder?: string;
  help?: string;
  default?: string | boolean;
  options?: Array<{ value: string; label: string }>;
  fileKind?: "sqlite" | "cert" | "key" | "faiss" | "metadata";
  section?: "tunnel" | "search";
  visibleWhen?: { field: string; equals: string[] };
}

export interface AuthModeSpec {
  id: string;
  label: string;
  secretLabel: string | null;
  secretHelp?: string;
  /** A multi-line secret (PEM/blob) — rendered as a textarea, since an <input> drops newlines. */
  secretMultiline?: boolean;
  note?: string;
}

export interface NamespaceProfile {
  key: string | null;
  label: string;
  default: string;
  objectNoun: string;
  objectNounPlural: string;
  grouping: "typed" | "flat";
  noRoutines?: boolean;
}

/** Served by GET /api/engines. Everything the UI needs to render an engine it has never heard of. */
export interface EngineProfile {
  id: DbEngine;
  label: string;
  fields: FieldSpec[];
  authModes: AuthModeSpec[];
  namespace: NamespaceProfile;
  subtitleField: string;
  quote: { open: string; close: string; escape: string };
  dialect: DialectId;
  defaultCapabilities: EngineCapabilities;
}

/** The engine of a connection, defaulting legacy (engine-less) configs to mssql. */
export function engineOf(c: { engine?: DbEngine }): DbEngine {
  return c.engine ?? "mssql";
}

export interface ConnectionInput extends Omit<ConnectionConfig, "id" | "createdAt" | "updatedAt"> {
  id?: string;
  secret?: string;
  tunnelSecret?: string;
}

/** Traces: BASED-TUNNEL-HOST-KEY */
export interface HostKeyInfo {
  host: string;
  port: number;
  type: string;
  fingerprint: string;
  key: string;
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
  isVector?: boolean;
  vectorDimension?: number | null;
  vectorMetric?: "l2" | "cosine" | "dot" | "l1" | null;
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

export type WireValue =
  | string
  | number
  | boolean
  | null
  | { $: "bin"; len: number; preview: string }
  | { $: "vec"; dim: number; preview: number[] };

export type QueryChunk =
  | { type: "start"; queryId: string }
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
  | { type: "done"; durationMs: number; status: "ok" | "error" | "cancelled"; statementCount?: number; transaction?: TransactionState };

// Traces: BASED-TAB-TRANSACTION — mirrors core/src/db/types.ts
export interface TransactionState {
  mode: "auto" | "manual";
  open: boolean;
}

export type ConnectionStatus = "disconnected" | "connecting" | "connected" | "reconnecting";

export interface TestResult {
  ok: boolean;
  error?: string;
  serverVersion?: string;
  identity?: string;
  hostKey?: HostKeyInfo;
}

export type TabKind = "query" | "table" | "routine" | "diagram" | "docs" | "design" | "sessions";

export interface TabRecord {
  id: string;
  connectionId: string;
  title: string;
  content: string;
  filePath: string | null;
  position: number;
  kind: TabKind;
  meta: unknown | null;
  updatedAt: string;
}

/** Per-window (per-sid) view state that survives a restart — see BASED-WINDOW-RESTORE. */
export interface WindowState {
  sid: string;
  connectionId: string | null;
  activeTabId: string | null;
  schemaFilter: string;
  /** The window's active capi conversation for its current connection (BASED-CHAT-HISTORY-PICKER). */
  capiThreadId: string | null;
}

// Traces: BASED-EXPLORER-CATALOG — mirrors core/src/db/types.ts.
export type CatalogKind = "index" | "trigger" | "sequence" | "synonym" | "type";

export interface CatalogObject {
  type: CatalogKind;
  schema: string;
  name: string;
  table: string | null;
  detail: string | null;
}

// Traces: BASED-SESSION-MONITOR — mirrors core/src/db/types.ts.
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
  sql: boolean;
  search: boolean;
  searchModes?: SearchMode[];
  textSearchNeedsIndex?: boolean;
  write: boolean;
  /** Table creation (BASED-LANCE-CREATE-TABLE) — narrower than `write`: local LanceDB creates
   *  empty tables while rows stay read-only. */
  createTable: boolean;
  /** Server-side ORDER BY / WHERE on table browse (BASED-TABLE-ORDERBY). */
  orderedBrowse: boolean;
  /** Object DDL scripting (BASED-TABLE-DETAILS / BASED-SCRIPT-API). */
  script: boolean;
  /** FK-relationship introspection for the ER diagram (BASED-RELATIONS). */
  relations: boolean;
  // Traces: BASED-AGENT-SURFACE-VARIANT — mirrors core/src/db/types.ts.
  engine: DbEngine;
  variant: ConnectionVariant;
  /** Base-folder names (the `folder.main.table` qualifier), or null. */
  containers: string[] | null;
  wherePredicate: boolean;
  structuredFilters: boolean;
  countRows: boolean;
  takeByKey: boolean;
  transactions: boolean;
  indexIntrospect: boolean;
  tableDesign?: boolean;
  catalog?: CatalogKind[];
  stopSession?: Array<StopSession["how"]>;
}

// Traces: BASED-TABLE-DESIGN — mirrors core/src/db/types.ts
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

// Traces: BASED-TABLE-DETAILS — mirrors core/src/db/types.ts
export interface ScriptTableColumn extends TableColumn {
  collation: string | null;
  isIdentity: boolean;
  identitySeed: number | null;
  identityIncrement: number | null;
  computedDefinition: string | null;
  computedPersisted: boolean;
}
export interface TableIndex {
  name: string;
  typeDesc: string;
  isUnique: boolean;
  isPrimaryKey: boolean;
  isUniqueConstraint: boolean;
  filterDefinition: string | null;
  keyColumns: Array<{ name: string; descending: boolean }>;
  includedColumns: string[];
  // Traces: BASED-INDEX-INTROSPECT — vector-engine fields, absent on SQL Server.
  distanceType?: "l2" | "cosine" | "dot" | "l1" | null;
  numIndexedRows?: number | null;
  numUnindexedRows?: number | null;
  numIndices?: number | null;
}
export interface TableForeignKey {
  name: string;
  columns: string[];
  refSchema: string;
  refTable: string;
  refColumns: string[];
  onDelete: string;
  onUpdate: string;
  isDisabled: boolean;
}
export interface TableCheckConstraint {
  name: string;
  definition: string;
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

export type ScriptTarget = DbObject | CatalogObject;
export type ScriptAction = "create" | "drop" | "drop-create" | "alter" | "select" | "insert";

// Traces: BASED-RELATIONS — mirrors core/src/db/types.ts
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

// Traces: BASED-TABLE-ORDERBY — mirrors core/src/db/types.ts
export type TableFilterOp = "eq" | "ne" | "gt" | "ge" | "lt" | "le" | "like" | "is-null" | "not-null";
export interface TableFilter {
  column: string;
  op: TableFilterOp;
  value?: string | number;
}
export interface TableSort {
  column: string;
  dir: "asc" | "desc";
}

export interface ConnectResponse {
  connectionId: string;
  database: string;
  databases: string[];
  schemas: string[];
  objects: DbObject[];
  capabilities: EngineCapabilities;
}

export type SearchMode = "text" | "vector" | "hybrid";

export interface RerankerRunOptions {
  topN?: number;
  temperature?: number;
}

/** Unified vector/keyword/hybrid search request — mirrors core's SearchRequest. */
export interface SearchRequest {
  schema?: string;
  table: string;
  mode: SearchMode;
  query?: string;
  vector?: number[];
  /** Which vector column to search — needed only on tables with more than one. */
  vectorColumn?: string;
  where?: string;
  columns?: string[];
  /** Over-fetch pool before rerank/threshold (was `sampleSize`). */
  candidatePool?: number;
  keepSize?: number;
  embeddingProfileId?: string;
  rerankerProfileId?: string;
  rerankerOptions?: RerankerRunOptions;
  rerankTextColumn?: string;
  /** Direction-aware score threshold (was `floor`). */
  minScore?: number;
  /** Direction-aware gap from the #1 result (was `delta`). */
  maxScoreGapFromTop?: number;
  distanceType?: "l2" | "cosine" | "dot";
  ef?: number;
  nprobes?: number;
}

export interface SearchRows {
  columns: ColumnInfo[];
  rows: WireValue[][];
}

// Traces: BASED-EMBED-VECTORS — JSON header of the binary /table-vectors response; the raw float
// block rides alongside it (decoded in fetchTableVectors). Mirrors core's VectorSampleResult sans
// `vectors`.
export interface VectorSampleColumn {
  name: string;
  type: string;
}

export interface VectorSampleHeader {
  dim: number;
  count: number;
  totalRows: number;
  sampled: boolean;
  columns: VectorSampleColumn[];
  rows: WireValue[][];
}

// Traces: BASED-EMBED-LABELS-AI — one-shot cluster naming via the active AI profile.
export interface LabelClustersRequest {
  clusters: Array<{ id: number; hint?: string; samples: string[] }>;
}

export interface LabelClustersResponse {
  labels: Array<{ id: number; label: string }>;
  model: string;
}

export interface EmbeddingProfile {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  hasKey: boolean;
  /** Output dimension of `model` (BASED-LANCE-EMBED-DIM) — null until first use back-fills it. */
  dimension?: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface EmbeddingProfileInput extends Omit<EmbeddingProfile, "id" | "hasKey" | "createdAt" | "updatedAt"> {
  id?: string;
  apiKey?: string;
}

/** How a reranker profile's endpoint is called: the classic Cohere/TEI `/rerank` shape, or an
 *  OpenAI-compatible chat-completions endpoint scored via yes/no logprobs (Qwen3-Reranker style).
 *  Absent = "rerank" (legacy profiles). */
export type RerankerApi = "rerank" | "openai";

export interface RerankerProfile {
  id: string;
  name: string;
  baseUrl: string;
  model?: string;
  api?: RerankerApi;
  /** openai api only: Qwen3-Reranker task instruction override. */
  instruction?: string;
  hasKey: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface RerankerProfileInput extends Omit<RerankerProfile, "id" | "hasKey" | "createdAt" | "updatedAt"> {
  id?: string;
  apiKey?: string;
}

export type ProviderKind = "openai-compatible" | "openai" | "azure-openai" | "anthropic";

export interface AiProfile {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  model: string;
  deployment?: string;
  /** Instruction set this agent runs against. "default" or a custom set id. */
  instructionSetId: string;
  /** Model parameter JSON (BASED-AI-PROFILE-PARAMS): call settings + provider options, no secrets. */
  params?: Record<string, unknown>;
  /** No-activity window for this profile's requests, in seconds (BASED-AI-PROFILE-TIMEOUT).
   *  Absent = DEFAULT_AI_TIMEOUT_SECONDS; see ui/src/agent/aiTimeouts.ts. */
  timeoutSeconds?: number;
  /** Tool-step budget per agent run (BASED-AI-PROFILE-STEPCAP). Absent = 30; exhausting it
   *  prompts the user to continue rather than ending the conversation. */
  maxToolSteps?: number;
  hasKey: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AiProfileInput extends Omit<AiProfile, "id" | "instructionSetId" | "hasKey" | "createdAt" | "updatedAt"> {
  id?: string;
  instructionSetId?: string;
  apiKey?: string;
}

export interface AppSettings {
  theme: string;
  rowPageSize: number;
  fontScale: number;
  activeAiProfileId: string | null;
  /** Explorer double-click actions (BASED-EXPLORER-ACTION). */
  explorerTableAction: "details" | "data" | "sql" | "script-create";
  explorerRoutineAction: "details" | "script-create";
  /** Query-editor keymap (BASED-EDITOR-VIM). */
  editorKeymap: "default" | "vim";
  /** Where an OS .sql file-open lands (BASED-SQL-OPEN-TARGET). */
  sqlFileOpenTarget: "current-window" | "new-window";
  /** BASED-TAB-CLOSE-CONFIRM: opt-in, off by default. */
  confirmCloseUnsaved: boolean;
}

// Traces: BASED-HISTORY-UI — mirrors core/src/storage/history.ts
export interface HistoryEntry {
  id: number;
  connectionId: string;
  database: string;
  sql: string;
  startedAt: string;
  durationMs: number | null;
  status: "ok" | "error" | "cancelled";
  error: string | null;
  statementCount?: number | null;
  failedStatement?: number | null;
}

// Traces: BASED-HISTORY-UI — mirrors core/src/agent/audit.ts
export interface AuditEntry {
  id: number;
  connectionId: string;
  database: string;
  kind: "read" | "mutation";
  sql: string;
  approved: boolean;
  startedAt: string;
  durationMs: number | null;
  status: "ok" | "error";
  error: string | null;
}

export interface InstructionSet {
  id: string;
  name: string;
  /** Shared, engine-neutral core. */
  core: string;
  /** Persona per engine id. Keyed rather than one named field per engine so a newly registered
   *  engine appears in the editor without a wire-type change; a missing entry falls back to that
   *  engine's built-in persona server-side. */
  personas: Record<string, string>;
  /** false only for the built-in "default" set. */
  editable: boolean;
}

export interface AgentInstructionsConfig {
  /** "default" or a sets[].id. */
  activeId: string;
  sets: InstructionSet[];
  /** Traces: BASED-AGENT-INSTRUCTIONS — the generated, non-editable half of the prompt, per engine.
   *  Present on GET only (never posted back); shown read-only in the editor so the user can see what
   *  is injected alongside their persona. Keyed by engine id for the same reason `personas` is. */
  briefings?: Record<string, string>;
  /** Which engine's briefing above came from the LIVE connection rather than a representative
   *  rendering, or null when nothing is connected. */
  briefingIsLive?: DbEngine | null;
}

export interface MutationResult {
  status: "ok" | "error";
  messages: string[];
  errors: string[];
  rowCounts: number[];
  durationMs: number;
}

export interface TablePage {
  columns: TableColumn[];
  rows: WireValue[][];
  orderBy: string[];
}

export interface DbCommandPreview {
  sql: string;
  params: Array<{ name: string; value: WireValue }>;
}

/** Mirrors core's TableChangeSet on the wire (see core/src/db/tableEdit.ts). */
export interface TableChangeSet {
  schema: string;
  table: string;
  columns: Array<{ name: string; isPrimaryKey: boolean }>;
  updates?: Array<{ key: Record<string, WireValue>; set: Record<string, WireValue> }>;
  inserts?: Array<Record<string, WireValue>>;
  deletes?: Array<Record<string, WireValue>>;
}

export interface TableEditResult {
  status: "ok" | "error";
  rowsAffected: number[];
  error: string | null;
  durationMs: number;
}

/** A vector's values only; grids put vec[dim] in the column header instead of every cell. */
export function vecValues(v: { preview: number[]; dim: number }): string {
  return `[${v.preview.map((n) => n.toFixed(3)).join(", ")}${v.dim > v.preview.length ? ", …" : ""}]`;
}

/** " · vec[dim]" for a column whose first value is a vector, else "". */
export function vecHeaderSuffix(first: WireValue | undefined): string {
  return first && typeof first === "object" && first.$ === "vec" ? ` · vec[${first.dim}]` : "";
}

export function cellText(v: WireValue): string {
  if (v === null) return "NULL";
  if (typeof v === "object") {
    if (v.$ === "vec") return `vec[${v.dim}] ${vecValues(v)}`;
    return `<binary ${v.len} bytes> ${v.preview}`;
  }
  return String(v);
}

// Traces: BASED-SAVED-QUERIES
export interface SavedQuery {
  id: string;
  name: string;
  sql: string;
  /** Null: every connection sees it. */
  connectionId: string | null;
  updatedAt: string;
}
