import type { ParamValues } from "@based/sql";
import type {
  AgentInstructionsConfig,
  AiProfile,
  AiProfileInput,
  ProviderKind,
  AppSettings,
  AuditEntry,
  DbCommandPreview,
  HistoryEntry,
  HostKeyInfo,
  EmbeddingProfile,
  EmbeddingProfileInput,
  EngineProfile,
  FieldSpec,
  LabelClustersRequest,
  LabelClustersResponse,
  SearchRequest,
  MutationResult,
  QueryChunk,
  RelationsForeignKey,
  RelationsGraph,
  RerankerProfile,
  RerankerProfileInput,
  RoutineParameter,
  ScriptAction,
  ScriptTarget,
  CatalogKind,
  CatalogObject,
  ServerActivity,
  ServerLock,
  StopSession,
  SearchRows,
  TableColumn,
  TableDesign,
  TableDetails,
  TableIndex,
  TableChangeSet,
  TableEditResult,
  TableFilter,
  TablePage,
  TableSort,
  VectorSampleHeader,
  WindowState,
  TransactionState,
} from "./types";

// Per-launch token: the shell passes it in the URL hash; dev falls back to the fixed dev token.
export const token = new URLSearchParams(window.location.hash.slice(1)).get("token") ?? "dev";

// Per-window session id: the shell mints one per window so the backend can treat each window
// as an independent workspace (own DB connection, own SSE stream) rather than one shared session.
export const sessionId = new URLSearchParams(window.location.hash.slice(1)).get("sid") ?? "default";

/** Base URL for the lm-ag-ui agent client; relative so the Vite proxy (dev) and same-origin (prod)
 *  both route `/api/agent/capi` to the core server. */
export const AGENT_BASE_URL = "/api";

export function apiUrl(path: string): string {
  const sep = path.includes("?") ? "&" : "?";
  return `${path}${sep}token=${encodeURIComponent(token)}&sid=${encodeURIComponent(sessionId)}`;
}

// BASED-UI-SESSION-RESUME: the server can wipe a window's session out from under us (its process
// restarted — e.g. dev `bun --watch`) while this tab still believes it's connected. Such requests come
// back 409 `session-lost`. The store registers a healer that re-establishes the session; api()/streamQuery
// await it once and retry, so the restart is invisible to callers instead of surfacing "Not connected".
let sessionHealer: (() => Promise<boolean>) | null = null;
export function setSessionHealer(fn: () => Promise<boolean>): void {
  sessionHealer = fn;
}

/** True when a failed response is the server telling us this window's session vanished. */
function isSessionLost(status: number, code: string | undefined): boolean {
  return status === 409 && code === "session-lost";
}

export async function api<T>(path: string, init?: RequestInit, retry = true): Promise<T> {
  const res = await fetch(apiUrl(path), {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    let code: string | undefined;
    let hostKey: HostKeyInfo | undefined;
    try {
      const body = (await res.json()) as { error?: string; hostKey?: HostKeyInfo };
      if (body.error) message = code = body.error;
      hostKey = body.hostKey;
    } catch {
      // non-JSON error body
    }
    if (isSessionLost(res.status, code)) {
      if (retry && sessionHealer && (await sessionHealer())) return api<T>(path, init, false);
      message = "Lost the server session and couldn't reconnect.";
    }
    if (hostKey) throw new HostKeyError(message, hostKey);
    throw new Error(message);
  }
  return (await res.json()) as T;
}

/** The SSH server sent a key that the user has not trusted yet. */
export class HostKeyError extends Error {
  constructor(
    message: string,
    readonly hostKey: HostKeyInfo,
  ) {
    super(message);
  }
}

export function trustHostKeyApi({ host, port, key }: HostKeyInfo): Promise<unknown> {
  return api("/api/ssh/host-keys", { method: "POST", body: JSON.stringify({ host, port, key }) });
}

/** The server restarted, so the transaction that the tab shows is gone. Nothing was run. */
export class TransactionLostError extends Error {
  constructor() {
    super("The session was lost, so the server rolled back this tab's open transaction. Nothing in this run was sent.");
  }
}

// Traces: BASED-TAB-TRANSACTION
export function tabTransactionApi(tabId: string, action: "auto" | "manual" | "commit" | "rollback"): Promise<TransactionState> {
  return api<TransactionState>("/api/session/tab-transaction", { method: "POST", body: JSON.stringify({ tabId, action }) });
}

export function closeTabSessionsApi(tabIds: string[]): Promise<unknown> {
  return api("/api/session/tab-close", { method: "POST", body: JSON.stringify({ tabIds }) }, false);
}

async function readNdjson<T>(res: Response, onChunk: (chunk: T) => void): Promise<void> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) onChunk(JSON.parse(line) as T);
    }
  }
}

/** POST the query and feed NDJSON chunks to the callback as they stream in. */
export async function streamQuery(
  sql: string,
  onChunk: (chunk: QueryChunk) => void,
  opts?: { tabId?: string; transaction?: TransactionState; capturePlan?: boolean; captureStats?: boolean; estimate?: boolean; rowCap?: number; params?: ParamValues },
  retry = true,
): Promise<void> {
  const res = await fetch(apiUrl("/api/session/query"), {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ sql, ...opts }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    if (retry && isSessionLost(res.status, body.error) && sessionHealer && (await sessionHealer())) {
      return streamQuery(sql, onChunk, opts, false);
    }
    if (body.error === "transaction-lost") throw new TransactionLostError();
    throw new Error(body.error ?? `${res.status} ${res.statusText}`);
  }
  await readNdjson(res, onChunk);
}

// --- CSV import (BASED-IMPORT-CSV-UI) ---

export function openFileDialogApi(kind: "csv" | "sql" | "xlsx" | NonNullable<FieldSpec["fileKind"]>): Promise<{ path: string | null }> {
  return api<{ path: string | null }>("/api/dialog/open-file", { method: "POST", body: JSON.stringify({ kind }) });
}

// Traces: BASED-FILE-OPEN-SQL — native open dialog + file read in one call; { path: null } on cancel.
/** No `path` → native open dialog; explicit `path` (BASED-OPEN-SQL-ARGV) skips the dialog. */
export function openSqlFileApi(path?: string): Promise<{ path: string | null; content?: string }> {
  return api<{ path: string | null; content?: string }>("/api/file/open-sql", { method: "POST", body: JSON.stringify(path ? { path } : {}) });
}

export function newWindowApi(): Promise<{ ok: boolean }> {
  return api<{ ok: boolean }>("/api/window/new", { method: "POST" });
}

export function inspectCsv(path: string): Promise<{ header: string[]; rows: string[][] }> {
  return api<{ header: string[]; rows: string[][] }>("/api/import/csv/inspect", {
    method: "POST",
    body: JSON.stringify({ path }),
  });
}

export interface CsvImportRequest {
  path: string;
  schema: string;
  table: string;
  hasHeader: boolean;
  mapping: Array<{ csvIndex: number; column: string }>;
  nullEmpty: boolean;
  skipBadRows: boolean;
}

export type CsvImportChunk =
  | { type: "progress"; inserted: number; totalRows: number }
  | { type: "rowError"; row: number; error: string }
  | { type: "done"; status: "ok" | "error"; inserted: number; failed: number; durationMs: number; error?: string };

/** POST the import request and feed NDJSON progress chunks to the callback as they stream in. */
export async function streamCsvImport(reqBody: CsvImportRequest, onChunk: (chunk: CsvImportChunk) => void): Promise<void> {
  const res = await fetch(apiUrl("/api/import/csv/run"), {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(reqBody),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `${res.status} ${res.statusText}`);
  }
  await readNdjson(res, onChunk);
}

export type FullExportFormat = "csv" | "xlsx" | "json" | "jsonl" | "sql";

export interface FullExportRequest {
  source:
    | { kind: "sql"; sql: string; result: number; params?: ParamValues }
    | { kind: "table"; schema: string; table: string; sort?: TableSort[]; filters?: TableFilter[]; where?: string };
  /** File name without its extension, for the save dialog. */
  name: string;
  tabId?: string;
}

export type FullExportChunk =
  | { type: "start"; path: string }
  | { type: "progress"; rows: number }
  | { type: "done"; path: string; rows: number; note: string | null; transaction?: TransactionState }
  | { type: "cancelled"; transaction?: TransactionState }
  | { type: "error"; message: string; transaction?: TransactionState };

/** Aborting `signal` stops the query and removes the unfinished file. */
export async function streamFullExport(
  body: FullExportRequest & { format: FullExportFormat },
  onChunk: (chunk: FullExportChunk) => void,
  signal: AbortSignal,
): Promise<void> {
  await postNdjson("/api/export/full", body, onChunk, signal);
}

async function postNdjson<T>(path: string, body: unknown, onChunk: (chunk: T) => void, signal: AbortSignal): Promise<void> {
  const res = await fetch(apiUrl(path), {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const { error } = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(error ?? `${res.status} ${res.statusText}`);
  }
  await readNdjson(res, onChunk);
}

// Traces: BASED-TRANSFER — mirrors core/src/transfer/transfer.ts
export interface TransferRequest {
  connectionId: string;
  database?: string;
  schema?: string;
  tables: Array<{ schema: string; name: string; target: string; types?: Record<string, string> }>;
  whenExists?: "skip" | "append" | "replace";
}
export interface TransferPlanTable {
  schema: string;
  name: string;
  target: string;
  exists: boolean;
  columns: Array<{ name: string; sourceType: string; target: string | null; type: string; nullable: boolean; key: boolean; identity: boolean; note: string | null }>;
  error: string | null;
}
export interface TransferPlan {
  databases: string[];
  database: string;
  schemas: string[];
  schema: string;
  tables: TransferPlanTable[];
}
export interface TransferResult {
  name: string;
  target: string;
  rows: number;
  outcome: "copied" | "skipped" | "failed" | "cancelled";
  error: string | null;
}
export type TransferChunk =
  | { type: "progress"; name: string; phase: "read" | "write"; rows: number }
  | { type: "table"; result: TransferResult }
  | { type: "done" }
  | { type: "error"; message: string };

export function fetchTransferPlan(body: TransferRequest): Promise<TransferPlan> {
  return api("/api/session/transfer/plan", { method: "POST", body: JSON.stringify(body) });
}

/** Aborting `signal` stops the copy; the table in progress goes back to its earlier state. */
export function streamTransfer(body: TransferRequest, onChunk: (chunk: TransferChunk) => void, signal: AbortSignal): Promise<void> {
  return postNdjson("/api/session/transfer/run", body, onChunk, signal);
}

/** Core's liveness probe, carrying the running build's version for the status bar. */
export function fetchHealth(): Promise<{ ok: boolean; version: string }> {
  return api<{ ok: boolean; version: string }>("/api/health");
}

export function getSettings(): Promise<AppSettings> {
  return api<AppSettings>("/api/settings");
}

export function saveSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
  return api<AppSettings>("/api/settings", { method: "POST", body: JSON.stringify(patch) });
}

/** This window's persisted view state (BASED-WINDOW-RESTORE) — which connection/tab/schema filter
 *  it last showed, keyed by the sid the shell minted for it. */
export function fetchWindowState(): Promise<WindowState> {
  return api<WindowState>("/api/window-state");
}

export function saveWindowState(patch: Partial<Pick<WindowState, "activeTabId" | "schemaFilter" | "capiThreadId">>): Promise<WindowState> {
  return api<WindowState>("/api/window-state", { method: "POST", body: JSON.stringify(patch) });
}

/** Query history for a connection (BASED-HISTORY-UI), most-recent-first. */
export function fetchHistory(connectionId: string): Promise<HistoryEntry[]> {
  return api<HistoryEntry[]>(`/api/history?connectionId=${encodeURIComponent(connectionId)}`);
}

/** Agent audit log for a connection (BASED-AGENT-AUDIT), most-recent-first. */
export function fetchAgentAudit(connectionId: string): Promise<AuditEntry[]> {
  return api<AuditEntry[]>(`/api/agent/audit?connectionId=${encodeURIComponent(connectionId)}`);
}

/** Named AI provider (agent) profiles (BASED-AI-PROVIDER-PROFILES) — CRUD mirrors embedding/reranker
 *  profiles; the active one is switched via `setActiveAiProfile` and persisted in AppSettings. */
export function listAiProfiles(): Promise<AiProfile[]> {
  return api<AiProfile[]>("/api/ai-profiles");
}

export function saveAiProfile(input: AiProfileInput): Promise<AiProfile> {
  return api<AiProfile>("/api/ai-profiles", { method: "POST", body: JSON.stringify(input) });
}

export function deleteAiProfile(id: string): Promise<{ ok: boolean }> {
  return api<{ ok: boolean }>(`/api/ai-profiles/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/** Traces: BASED-AI-MODEL-PICKER — the endpoint's model ids; a failed listing comes back as `error`. */
export function listAiProfileModels(input: {
  kind: ProviderKind;
  baseUrl: string;
  apiKey?: string;
  profileId?: string;
}): Promise<{ models: string[]; error?: string }> {
  return api<{ models: string[]; error?: string }>("/api/ai-profiles/models", { method: "POST", body: JSON.stringify(input) });
}

export function setActiveAiProfile(id: string): Promise<AppSettings> {
  return api<AppSettings>("/api/ai-profiles/active", { method: "POST", body: JSON.stringify({ id }) });
}

// Traces: BASED-AGENT-READY
export interface AgentReadiness {
  state: "none" | "no-key" | "unreachable" | "ok";
  profileName?: string;
  detail?: string;
}

export function getAgentReadiness(): Promise<AgentReadiness> {
  return api<AgentReadiness>("/api/ai-profiles/active/status");
}

/** Named, per-engine agent instruction sets (BASED-AGENT-INSTRUCTIONS). The "default" set is
 *  always present and read-only. */
export function getAgentInstructions(): Promise<AgentInstructionsConfig> {
  return api<AgentInstructionsConfig>("/api/agent/instructions");
}

/** Create (omit `id`) or update (matching `id`) a custom instruction set. Rejects `id: "default"`. */
export function saveAgentInstructionSet(set: {
  id?: string;
  name: string;
  core: string;
  personas: Record<string, string>;
}): Promise<AgentInstructionsConfig> {
  return api<AgentInstructionsConfig>("/api/agent/instructions", { method: "POST", body: JSON.stringify(set) });
}

export function setActiveAgentInstructionSet(id: string): Promise<AgentInstructionsConfig> {
  return api<AgentInstructionsConfig>("/api/agent/instructions/active", { method: "POST", body: JSON.stringify({ id }) });
}

export function deleteAgentInstructionSet(id: string): Promise<AgentInstructionsConfig> {
  return api<AgentInstructionsConfig>(`/api/agent/instructions/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/** Run an agent-proposed mutation after the user approves it (BASED-AGENT-MUTATION-GATE). */
export function runAgentMutation(sql: string): Promise<MutationResult> {
  return api<MutationResult>("/api/agent/mutation", {
    method: "POST",
    body: JSON.stringify({ sql, approved: true }),
  });
}

// Traces: BASED-LANCE-CREATE-TABLE, BASED-AGENT-LANCE-CREATE
export interface CreateTableRequest {
  name: string;
  folder?: string;
  columns: Array<{ name: string; type: "string" | "int" | "float" | "bool" | "date" | "vector"; dim?: number }>;
}

export interface CreateTableResult {
  status: "ok" | "error";
  table?: string;
  folder?: string | null;
  columns?: TableColumn[];
  error?: string;
  durationMs: number;
}

/** Create a table from the New Table dialog (capability-gated server-side). */
export function createTable(body: CreateTableRequest): Promise<CreateTableResult> {
  return api<CreateTableResult>("/api/session/create-table", { method: "POST", body: JSON.stringify(body) });
}

/** Create an agent-proposed table after the user approves it on the card. */
export function runAgentCreateTable(body: CreateTableRequest): Promise<CreateTableResult> {
  return api<CreateTableResult>("/api/agent/create-table", {
    method: "POST",
    body: JSON.stringify({ ...body, approved: true }),
  });
}

/** Read one page of a table's rows for the Data view (BASED-TABLE-BROWSE); optional server-side
 *  sort + filters for engines with `orderedBrowse` (BASED-TABLE-ORDERBY). */
export function fetchTablePage(
  schema: string,
  table: string,
  offset: number,
  limit: number,
  sort?: TableSort[],
  filters?: TableFilter[],
  where?: string,
): Promise<TablePage> {
  let qs = `schema=${encodeURIComponent(schema)}&table=${encodeURIComponent(table)}&offset=${offset}&limit=${limit}`;
  if (sort && sort.length > 0) qs += `&sort=${encodeURIComponent(JSON.stringify(sort))}`;
  if (filters && filters.length > 0) qs += `&filters=${encodeURIComponent(JSON.stringify(filters))}`;
  if (where) qs += `&where=${encodeURIComponent(where)}`;
  return api<TablePage>(`/api/session/table-data?${qs}`);
}

/** Traces: BASED-INDEX-INTROSPECT — a table's indexes, on any engine that exposes them (unlike
 *  fetchTableDetails this is not gated on DDL scripting, so LanceDB gets it too). */
export function fetchTableIndexes(schema: string, table: string): Promise<{ indexes: TableIndex[] }> {
  return api<{ indexes: TableIndex[] }>(
    `/api/session/indexes?schema=${encodeURIComponent(schema)}&table=${encodeURIComponent(table)}`,
  );
}

/** Traces: BASED-LANCE-SCAN — exact row count, optionally narrowed. */
export function fetchRowCount(schema: string, table: string, opts?: { where?: string; filters?: TableFilter[] }): Promise<{ count: number }> {
  let qs = `schema=${encodeURIComponent(schema)}&table=${encodeURIComponent(table)}`;
  if (opts?.where) qs += `&where=${encodeURIComponent(opts.where)}`;
  if (opts?.filters?.length) qs += `&filters=${encodeURIComponent(JSON.stringify(opts.filters))}`;
  return api<{ count: number }>(`/api/session/row-count?${qs}`);
}

/** Full table introspection + server-computed CREATE script (BASED-TABLE-DETAILS). */
export function fetchTableDetails(schema: string, table: string): Promise<{ details: TableDetails; createScript: string | null }> {
  return api<{ details: TableDetails; createScript: string | null }>(
    `/api/session/table-details?schema=${encodeURIComponent(schema)}&table=${encodeURIComponent(table)}`,
  );
}

// Traces: BASED-EXPLORER-CATALOG
export function fetchCatalog(kind: CatalogKind): Promise<CatalogObject[]> {
  return api<CatalogObject[]>(`/api/session/catalog?kind=${kind}`);
}

// Traces: BASED-SESSION-MONITOR
export const fetchActivity = (): Promise<ServerActivity> => api("/api/session/activity");
export const fetchLocks = (id: string): Promise<ServerLock[]> => api(`/api/session/activity/locks?id=${encodeURIComponent(id)}`);
export const stopServerSession = (target: StopSession): Promise<unknown> => api("/api/session/activity/stop", { method: "POST", body: JSON.stringify(target) });

/** Script one or more objects as CREATE/DROP/etc. (BASED-SCRIPT-API). */
export function postScript(
  objects: ScriptTarget[],
  action: ScriptAction,
): Promise<{ sql: string; errors: Array<{ schema: string; name: string; message: string }> }> {
  return api("/api/session/script", { method: "POST", body: JSON.stringify({ objects, action }) });
}

// Traces: BASED-TABLE-DESIGN
export function fetchTableDesign(schema: string, table: string): Promise<TableDesign> {
  return api(`/api/session/table-design?schema=${encodeURIComponent(schema)}&table=${encodeURIComponent(table)}`);
}

/** The script for the change; nothing runs. `problem` says why there is none. */
export function fetchDesignSql(before: TableDesign | null, after: TableDesign): Promise<{ sql: string; problem: string | null }> {
  return api("/api/session/table-design", { method: "POST", body: JSON.stringify({ before, after }) });
}

export function fetchTableRelations(schema: string, table: string): Promise<{ foreignKeys: RelationsForeignKey[] }> {
  return api(`/api/session/table-relations?schema=${encodeURIComponent(schema)}&table=${encodeURIComponent(table)}`);
}

/** Bulk tables + FK edges for the ER diagram (BASED-RELATIONS). Empty schema = whole database. */
export function fetchRelations(schema?: string): Promise<RelationsGraph> {
  return api<RelationsGraph>(`/api/session/relations${schema ? `?schema=${encodeURIComponent(schema)}` : ""}`);
}

/** Build (but do not run) the parameterized commands for a change set — the Review SQL peek. */
export function previewTableEdit(change: TableChangeSet): Promise<{ commands: DbCommandPreview[] }> {
  return api<{ commands: DbCommandPreview[] }>("/api/session/table-edit", {
    method: "POST",
    body: JSON.stringify({ ...change, preview: true }),
  });
}

/** Commit a change set in one transaction (BASED-TABLE-COMMIT). */
export function commitTableEdit(change: TableChangeSet): Promise<TableEditResult> {
  return api<TableEditResult>("/api/session/table-edit", {
    method: "POST",
    body: JSON.stringify(change),
  });
}

/** SQL definition text for a view/procedure/function (BASED-VIEW-DEFINITION, BASED-ROUTINE-DETAILS). */
export function fetchObjectDefinition(schema: string, name: string): Promise<{ definition: string | null }> {
  const qs = `schema=${encodeURIComponent(schema)}&name=${encodeURIComponent(name)}`;
  return api<{ definition: string | null }>(`/api/session/definition?${qs}`);
}

/** Parameter list for a stored procedure or function (BASED-ROUTINE-DETAILS). */
export function fetchRoutineParameters(schema: string, name: string): Promise<RoutineParameter[]> {
  const qs = `schema=${encodeURIComponent(schema)}&name=${encodeURIComponent(name)}`;
  return api<RoutineParameter[]>(`/api/session/parameters?${qs}`);
}

/** Unified vector/keyword/hybrid search for the Data tab (BASED-LANCE-SEARCH-UNIFIED). */
export function searchTable(req: SearchRequest): Promise<SearchRows> {
  return api<SearchRows>("/api/session/search", { method: "POST", body: JSON.stringify(req) });
}

/** Full-precision vector sample for the Embeddings view (BASED-EMBED-VECTORS). Binary response
 *  (BASED-EMBED-WIRE): [u32 headerLen][JSON header, 4-byte padded][raw f32 block] — the padding
 *  makes the Float32Array view over the response buffer legal without a copy. */
export async function fetchTableVectors(
  schema: string,
  table: string,
  column: string,
  limit: number,
  retry = true,
): Promise<{ header: VectorSampleHeader; vectors: Float32Array }> {
  const qs = `schema=${encodeURIComponent(schema)}&table=${encodeURIComponent(table)}&column=${encodeURIComponent(column)}&limit=${limit}`;
  const res = await fetch(apiUrl(`/api/session/table-vectors?${qs}`), {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    if (retry && isSessionLost(res.status, body.error) && sessionHealer && (await sessionHealer())) {
      return fetchTableVectors(schema, table, column, limit, false);
    }
    throw new Error(body.error ?? `${res.status} ${res.statusText}`);
  }
  const buf = await res.arrayBuffer();
  const headerLen = new DataView(buf).getUint32(0, true);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, headerLen))) as VectorSampleHeader;
  const vectors = new Float32Array(buf, 4 + headerLen, (buf.byteLength - 4 - headerLen) / 4);
  return { header, vectors };
}

/** One-shot AI naming for embedding clusters (BASED-EMBED-LABELS-AI). */
export function labelClusters(req: LabelClustersRequest): Promise<LabelClustersResponse> {
  return api<LabelClustersResponse>("/api/session/label-clusters", { method: "POST", body: JSON.stringify(req) });
}

/** Named embedding profiles (BASED-LANCE-EMBED-PROFILES). */
export function listEmbeddingProfiles(): Promise<EmbeddingProfile[]> {
  return api<EmbeddingProfile[]>("/api/embedding-profiles");
}

export function saveEmbeddingProfile(input: EmbeddingProfileInput): Promise<EmbeddingProfile> {
  return api<EmbeddingProfile>("/api/embedding-profiles", { method: "POST", body: JSON.stringify(input) });
}

export function deleteEmbeddingProfile(id: string): Promise<{ ok: boolean }> {
  return api<{ ok: boolean }>(`/api/embedding-profiles/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/** Named reranker profiles (BASED-LANCE-RERANK-PROFILES). */
export function listRerankerProfiles(): Promise<RerankerProfile[]> {
  return api<RerankerProfile[]>("/api/reranker-profiles");
}

export function saveRerankerProfile(input: RerankerProfileInput): Promise<RerankerProfile> {
  return api<RerankerProfile>("/api/reranker-profiles", { method: "POST", body: JSON.stringify(input) });
}

export function deleteRerankerProfile(id: string): Promise<{ ok: boolean }> {
  return api<{ ok: boolean }>(`/api/reranker-profiles/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/** Traces: BASED-ENGINE-PROFILE-WIRE — the engine catalog the connection dialog renders from. The
 *  UI holds no list of engines of its own, so a newly registered engine appears here with no UI
 *  change at all. */
export function listEngines(): Promise<EngineProfile[]> {
  return api<{ engines: EngineProfile[] }>("/api/engines").then((r) => r.engines);
}

/** Native folder picker for the LanceDB directory-path field (BASED-LANCE-FOLDER-BROWSE). */
export function browseFolder(startingFolder?: string): Promise<{ path: string | null }> {
  return api<{ path: string | null }>("/api/dialog/folder", {
    method: "POST",
    body: JSON.stringify({ startingFolder }),
  });
}

export function openEvents(onEvent: (event: Record<string, unknown>) => void): EventSource {
  const es = new EventSource(apiUrl("/api/events"));
  es.onmessage = (e) => {
    try {
      onEvent(JSON.parse(e.data));
    } catch {
      // ignore malformed frames
    }
  };
  return es;
}
