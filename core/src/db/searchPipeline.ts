// Traces: BASED-LANCE-SEARCH-UNIFIED, BASED-LANCE-EMBED-DIM-GUARD, BASED-SEARCH-PARAM-NAMES, BASED-PGVECTOR-SEARCH
import { embedQuery } from "./embeddings";
import { rerank } from "./reranker";
import type { ColumnInfo, SearchMode, SearchParams, SearchRows, TableColumn, WireValue } from "./types";

export type SearchRecord = Record<string, unknown>;

/** What an engine adds to the shared search: its candidates, with a score column on each. */
export interface SearchSource {
  columns: TableColumn[];
  rowCap: number;
  fetch(q: { mode: SearchMode; query: string; vector: number[]; limit: number }): Promise<SearchRecord[]>;
  toWire(value: unknown, isVector: boolean): WireValue;
}

const VECTOR_KNOBS = [
  "distanceType", "nprobes", "refineFactor", "ef", "postfilter", "bypassVectorIndex", "distanceRangeLower", "distanceRangeUpper",
] as const;

const CONTENT_COLUMN = /^(text|content|body|document|chunk|passage|summary|description|message)$/i;
export const TEXT_TYPE = /utf8|string|text|char/i;
/** A longer document overflows small local rerankers, which then return nothing. */
const RERANK_DOC_MAX_CHARS = 6000;

/** The order, in one place: candidates (filtered by `where`), rerank, threshold, keep. */
export async function runSearch(params: SearchParams, source: SearchSource): Promise<SearchRows> {
  const { mode, query } = params;
  if (mode === "text") {
    const used = VECTOR_KNOBS.filter((k) => params[k] != null && params[k] !== false);
    if (used.length > 0) throw new Error(`${used.join("/")} require vector or hybrid mode — text (FTS) search has no vector query to tune.`);
  }
  if (mode !== "vector" && !query) throw new Error(mode === "text" ? "text search needs a query" : "hybrid search needs both a text query and a vector");
  const limit = Math.min(Math.max(1, Math.floor(params.candidatePool ?? 50)), source.rowCap);
  const keep = Math.min(Math.max(1, Math.floor(params.keepSize ?? 10)), limit);

  let vector: number[] = [];
  if (mode !== "text") {
    vector = params.vector ?? (await embed(params));
    assertVectorDimension(vector, source.columns, params);
  }

  let records = await source.fetch({ mode, query: query ?? "", vector, limit });
  let scoreKey = scoreColumn(records, source.columns);
  if (params.rerankerProfile && query && records.length > 0) {
    const column = params.rerankTextColumn ?? guessTextColumn(source.columns, records, params.columns);
    const documents = records.map((r) => documentText(r, column, source.columns).slice(0, RERANK_DOC_MAX_CHARS));
    const candidates = records;
    const scored = await rerank(params.rerankerProfile, query, documents, params.rerankerOptions);
    records = scored.map(({ index, relevanceScore }) => ({ ...candidates[index], _rerank_score: relevanceScore }));
    scoreKey = "_rerank_score";
  }
  if (scoreKey) {
    const key = scoreKey;
    const sign = isAscending(key) ? 1 : -1;
    records = [...records].sort((a, b) => sign * ((a[key] as number) - (b[key] as number)));
  }
  records = applyThresholds(records, scoreKey, params.minScore, params.maxScoreGapFromTop).slice(0, keep);

  const base = params.columns?.length ? source.columns.filter((c) => params.columns!.includes(c.name)) : source.columns;
  const columns = resultColumns(records, base);
  const vectors = new Set(source.columns.filter((c) => c.isVector).map((c) => c.name));
  return { columns, rows: records.map((r) => columns.map((c) => source.toWire(r[c.name], vectors.has(c.name)))) };
}

async function embed(params: SearchParams): Promise<number[]> {
  if (!params.query) throw new Error(`${params.mode} search needs a query vector or a text query`);
  if (!params.embeddingProfile) {
    throw new Error("No embedding profile selected — set this connection's embedding profile, pass an embedding profile id, or supply a raw vector");
  }
  return embedQuery(params.embeddingProfile, params.query);
}

const isAscending = (scoreKey: string) => scoreKey === "_distance";

/** The score column that the engine added: a known name first, else any extra number. */
function scoreColumn(records: SearchRecord[], base: TableColumn[]): string | null {
  if (records.length === 0) return null;
  const names = new Set(base.map((c) => c.name));
  const extra = Object.keys(records[0]!).filter((k) => !names.has(k) && typeof records[0]![k] === "number");
  return ["_distance", "_relevance_score"].find((k) => extra.includes(k)) ?? extra[0] ?? null;
}

/** The reranker's document column: a usual content name, else the text column with the longest values. */
function guessTextColumn(base: TableColumn[], records: SearchRecord[], preferred?: string[]): string | null {
  const candidates = preferred?.length ? base.filter((c) => preferred.includes(c.name)) : base;
  const strings = candidates.filter((c) => !c.isVector && TEXT_TYPE.test(c.type));
  const named = strings.find((c) => CONTENT_COLUMN.test(c.name));
  if (named) return named.name;
  let best: TableColumn | undefined;
  let bestLen = 0;
  for (const c of strings) {
    const total = records.reduce((sum, r) => sum + String(r[c.name] ?? "").length, 0);
    if (total > bestLen) [best, bestLen] = [c, total];
  }
  return best?.name ?? strings[0]?.name ?? candidates.find((c) => !c.isVector)?.name ?? null;
}

function documentText(record: SearchRecord, column: string | null, base: TableColumn[]): string {
  if (column) return String(record[column] ?? "");
  const vectors = new Set(base.filter((c) => c.isVector).map((c) => c.name));
  return Object.entries(record).filter(([k]) => !vectors.has(k)).map(([k, v]) => `${k}: ${v}`).join(" | ");
}

/** "min" is about quality, not about the number: for `_distance` it is an upper bound. */
function applyThresholds(records: SearchRecord[], scoreKey: string | null, minScore?: number, maxGap?: number): SearchRecord[] {
  if (!scoreKey || (minScore == null && maxGap == null)) return records;
  const sign = isAscending(scoreKey) ? -1 : 1;
  const top = records[0]?.[scoreKey] as number | undefined;
  return records.filter((r) => {
    const score = r[scoreKey] as number;
    if (minScore != null && sign * (score - minScore) < 0) return false;
    return maxGap == null || top == null || sign * (top - score) <= maxGap;
  });
}

/** Names the column and the model, because the engine's own error names neither. */
function assertVectorDimension(vector: number[], base: TableColumn[], params: SearchParams): void {
  const { table, vectorColumn } = params;
  let columns = base.filter((c) => c.isVector && typeof c.vectorDimension === "number");
  if (vectorColumn) {
    const named = base.find((c) => c.name === vectorColumn);
    if (!named?.isVector) {
      throw new Error(`"${vectorColumn}" is not a vector column of ${table}. Vector columns: ${columns.map((c) => `"${c.name}" (${c.vectorDimension})`).join(", ") || "none"}`);
    }
    if (typeof named.vectorDimension !== "number") return;
    columns = [named];
  } else if (base.some((c) => c.isVector && typeof c.vectorDimension !== "number")) return;
  if (columns.length === 0 || columns.some((c) => c.vectorDimension === vector.length)) return;
  const expected =
    columns.length === 1
      ? `the "${columns[0]!.name}" column of ${table} holds ${columns[0]!.vectorDimension}`
      : `${table}'s vector columns hold ${columns.map((c) => `"${c.name}" (${c.vectorDimension})`).join(", ")}`;
  const model = params.vector ? undefined : params.embeddingProfile?.model;
  const blame = model ? ` Embedding model "${model}" produced the wrong size — pick a profile whose model matches the column.` : "";
  throw new Error(`Query vector has ${vector.length} dimensions but ${expected}.${blame}`);
}

/** The table's own columns, then the columns that the search added. */
function resultColumns(records: SearchRecord[], base: TableColumn[]): ColumnInfo[] {
  const names = new Set(base.map((c) => c.name));
  for (const r of records) for (const k of Object.keys(r)) names.add(k);
  return [...names].map((name) => ({ name, type: base.find((c) => c.name === name)?.type ?? "" }));
}
