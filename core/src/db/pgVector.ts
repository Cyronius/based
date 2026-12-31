// Traces: BASED-PGVECTOR-SEARCH, BASED-PGVECTOR-COLUMNS
import type { SqlDialect } from "./dialect";
import type { SearchRecord } from "./searchPipeline";
import type { SearchParams, TableIndex, WireValue } from "./types";

type Metric = NonNullable<TableIndex["distanceType"]>;

const OPERATORS: Record<Metric, string> = { l2: "<->", cosine: "<=>", dot: "<#>", l1: "<+>" };
const OPCLASS_METRIC: Record<string, Metric> = { l2: "l2", cosine: "cosine", ip: "dot", l1: "l1" };
const PREVIEW_VALUES = 8;
/** pgvector's own limit for hnsw.ef_search. */
const MAX_EF = 1000;
/** Rank constant of reciprocal rank fusion. */
const RRF_K = 60;

export interface PgVectorColumn {
  name: string;
  /** "vector" or "halfvec". */
  type: string;
  dimension: number | null;
}

export interface PgSearchTable {
  /** Quoted, with its schema. */
  target: string;
  vectors: PgVectorColumn[];
  text: { tsvectors: Array<{ name: string; config: string | null }>; columns: string[] };
  indexes: TableIndex[];
  /** The rows have a physical place that names them; a view's rows do not. */
  hasRowId: boolean;
  /** Schema and version of the extension. */
  extension: { schema: string; version: string };
  defaultConfig: string;
}

export interface PgSearchQuery {
  sql: string;
  values: string[];
  /** Server settings for this transaction only. */
  settings: Record<string, string>;
}

/** The metric of an index's operator class, e.g. "vector_cosine_ops". */
export function opclassMetric(opclass: string): Metric | null {
  return OPCLASS_METRIC[/^(?:vector|halfvec)_(l2|cosine|ip|l1)_ops$/.exec(opclass)?.[1] ?? ""] ?? null;
}

/** A vector cell as its size and first values, so that a page does not carry every number. */
export function previewSql(dialect: SqlDialect, extension: string, column: string): string {
  const c = dialect.escapeIdent(column);
  return `${dialect.escapeIdent(extension)}.vector_dims(${c})::text || ':' || left(${c}::text, 200)`;
}

export function parsePreview(text: WireValue): WireValue {
  if (typeof text !== "string") return null;
  const [dim, values] = [text.slice(0, text.indexOf(":")), text.slice(text.indexOf("[") + 1)];
  return { $: "vec", dim: Number(dim), preview: values.replace(/\]$/, "").split(",").slice(0, PREVIEW_VALUES).map(Number) };
}

const atLeast = (version: string, major: number, minor: number) => {
  const [a = 0, b = 0] = version.split(".").map(Number);
  return a > major || (a === major && b >= minor);
};

/** The user's filter on its own line, so that a comment in it cannot hide the closing parenthesis. */
const and = (where: string | undefined) => (where?.trim() ? ` AND (${where}\n)` : "");

const list = (columns: string[], rowId: boolean) => [...columns, ...(rowId ? [`tableoid::text || ':' || ctid::text AS _row_id`] : [])].join(", ");

interface UsableIndex {
  index: TableIndex;
  /** The indexed expression; the query must repeat it for the index to be used. */
  key: string;
  cast: { type: string; dimension: number } | null;
}

/** An index on the column, or on a cast of it such as (v::halfvec(3072)), which gives the size too. */
function indexesOf(table: PgSearchTable, column: PgVectorColumn, dialect: SqlDialect): UsableIndex[] {
  return table.indexes.flatMap((i): UsableIndex[] => {
    const key = i.keyColumns[0]?.name ?? "";
    if (!i.distanceType) return [];
    if (key === column.name) return [{ index: i, key: dialect.escapeIdent(column.name), cast: null }];
    const cast = /^\(?(.+)::((?:.+\.)?(?:vector|halfvec)\((\d+)\))\)?$/.exec(key);
    const plain = cast?.[1]!.replace(/^"(.*)"$/s, "$1").replaceAll('""', '"');
    return plain === column.name ? [{ index: i, key: `(${dialect.escapeIdent(column.name)}::${cast![2]})`, cast: { type: cast![2]!, dimension: Number(cast![3]) } }] : [];
  });
}

function pickColumn(table: PgSearchTable, params: SearchParams, size: number, dialect: SqlDialect): PgVectorColumn {
  if (table.vectors.length === 0) throw new Error(`${params.table} has no vector column.`);
  if (params.vectorColumn) return table.vectors.find((c) => c.name === params.vectorColumn)!;
  const fit = table.vectors.filter((c) => c.dimension == null || c.dimension === size);
  const indexed = fit.filter((c) => indexesOf(table, c, dialect).length > 0);
  const [only, ...rest] = indexed.length > 0 ? indexed : fit;
  if (rest.length > 0) throw new Error(`${params.table} has more than one vector column of this size. Name one: ${[only!, ...rest].map((c) => c.name).join(", ")}.`);
  return only!;
}

export function vectorQuery(table: PgSearchTable, params: SearchParams, vector: number[], limit: number, columns: string[], rowId: boolean, dialect: SqlDialect): PgSearchQuery {
  if (params.postfilter) throw new Error("postfilter is a LanceDB setting. PostgreSQL applies `where` while it reads the index.");
  const ext = dialect.escapeIdent(table.extension.schema);
  const column = pickColumn(table, params, vector.length, dialect);
  const usable = indexesOf(table, column, dialect).filter((i) => i.cast == null || i.cast.dimension === vector.length);
  const match = usable.find((i) => !params.distanceType || i.index.distanceType === params.distanceType);
  const metric = params.distanceType ?? match?.index.distanceType ?? "cosine";
  const operator = `OPERATOR(${ext}.${OPERATORS[metric]})`;
  const quoted = dialect.escapeIdent(column.name);
  const exact = `(${quoted} ${operator} $1::${ext}.${column.type})`;
  const ranked = match?.cast ? `(${match.key} ${operator} $1::${match.cast.type})` : exact;
  const refine = Math.max(1, Math.floor(params.refineFactor ?? 1));

  let where = ` WHERE ${quoted} IS NOT NULL`;
  if (column.dimension == null) where += ` AND ${ext}.vector_dims(${quoted}) = ${vector.length}`;
  where += and(params.where);
  if (params.distanceRangeLower != null) where += ` AND ${exact} >= ${Number(params.distanceRangeLower)}`;
  if (params.distanceRangeUpper != null) where += ` AND ${exact} <= ${Number(params.distanceRangeUpper)}`;

  const settings: Record<string, string> = {};
  if (params.bypassVectorIndex) settings.enable_indexscan = "off";
  else if (match?.index.typeDesc === "HNSW") {
    // HNSW returns at most ef_search rows, so a smaller value would cut the candidates.
    settings["hnsw.ef_search"] = String(Math.min(MAX_EF, Math.max(40, params.ef ?? 0, limit * refine)));
  } else if (match && params.nprobes != null) settings["ivfflat.probes"] = String(params.nprobes);
  if (match && !params.bypassVectorIndex && params.where?.trim() && atLeast(table.extension.version, 0, 8)) {
    // Without this, a filter that rejects the nearest rows gives too few results.
    if (match.index.typeDesc === "HNSW") settings["hnsw.iterative_scan"] = "strict_order";
    else settings["ivfflat.iterative_scan"] = "relaxed_order";
  }

  const inner = `SELECT ${list(columns, rowId)}, ${refine > 1 ? exact : ranked}::float8 AS _distance FROM ${table.target}${where} ORDER BY ${ranked} LIMIT ${limit * refine}`;
  const sql = refine > 1 ? `SELECT * FROM (${inner}) AS candidates ORDER BY _distance LIMIT ${limit}` : inner;
  return { sql, values: [`[${vector.join(",")}]`], settings };
}

/** The best source of words: an indexed tsvector column, an indexed to_tsvector(...), a tsvector column, the text. */
export function textSource(table: PgSearchTable, dialect: SqlDialect): { expr: string; config: string } {
  const keys = table.indexes.filter((i) => i.typeDesc === "GIN" || i.typeDesc === "GIST").flatMap((i) => i.keyColumns.map((k) => k.name));
  const config = (expr: string | null) => /'([^']+)'::regconfig/.exec(expr ?? "")?.[1] ?? table.defaultConfig;
  const { tsvectors, columns } = table.text;
  const column = tsvectors.find((c) => keys.includes(c.name));
  if (column) return { expr: dialect.escapeIdent(column.name), config: config(column.config) };
  const indexed = keys.find((k) => k.includes("to_tsvector("));
  if (indexed) return { expr: indexed, config: config(indexed) };
  if (tsvectors[0]) return { expr: dialect.escapeIdent(tsvectors[0].name), config: config(tsvectors[0].config) };
  if (columns.length === 0) throw new Error("This table has no text column for a keyword search.");
  // PostgreSQL refuses to make a tsvector from a very long text.
  const text = `left(concat_ws(' ', ${columns.map((c) => dialect.escapeIdent(c)).join(", ")}), 200000)`;
  return { expr: `to_tsvector('${table.defaultConfig.replaceAll("'", "''")}'::regconfig, ${text})`, config: table.defaultConfig };
}

export function textQuery(table: PgSearchTable, params: SearchParams, tsquery: string, limit: number, columns: string[], rowId: boolean, dialect: SqlDialect): PgSearchQuery {
  const { expr } = textSource(table, dialect);
  return {
    sql:
      `SELECT ${list(columns, rowId)}, ts_rank_cd(${expr}, $1::tsquery)::float8 AS _score FROM ${table.target}` +
      ` WHERE ${expr} @@ $1::tsquery${and(params.where)} ORDER BY _score DESC LIMIT ${limit}`,
    values: [tsquery],
    settings: {},
  };
}

/** In a hybrid search, one of the words is enough. A query that excludes a word stays as it is. */
export function anyWord(tsquery: string): string {
  return tsquery.includes("!") ? tsquery : tsquery.replaceAll(" & ", " | ");
}

/** Reciprocal rank fusion: a row's score comes from its place in each list, not from the two scores. */
export function fuse(lists: SearchRecord[][], limit: number): SearchRecord[] {
  const byRow = new Map<string, SearchRecord>();
  for (const records of lists) {
    records.forEach(({ _distance, _score, ...row }, rank) => {
      const id = typeof row._row_id === "string" ? row._row_id : JSON.stringify(row);
      const known = byRow.get(id) ?? { ...row, _relevance_score: 0 };
      byRow.set(id, { ...known, _relevance_score: (known._relevance_score as number) + 1 / (RRF_K + rank + 1) });
    });
  }
  return [...byRow.values()].sort((a, b) => (b._relevance_score as number) - (a._relevance_score as number)).slice(0, limit);
}

/** pgvector's binary form: size (2 bytes), 2 unused bytes, then big-endian 32-bit floats. */
export function decodeVector(base64: string, dim: number): Float32Array | null {
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length !== 4 + dim * 4) return null;
  const out = new Float32Array(dim);
  for (let i = 0; i < dim; i++) out[i] = bytes.readFloatBE(4 + i * 4);
  return out;
}
