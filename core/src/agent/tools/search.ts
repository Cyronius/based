// Traces: BASED-LANCE-VECTOR-SEARCH, BASED-LANCE-FTS, BASED-LANCE-HYBRID, BASED-LANCE-VECTOR-COLUMN,
//         BASED-SEARCH-PARAM-NAMES, BASED-PGVECTOR-AGENT
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import type { SearchMode, SearchParams, SearchRows } from "../../db/types";
import { resolveEmbeddingProfile, resolveRerankerProfile } from "../../db/searchProfileResolve";
import { auditRead, SEARCH_PIPELINE_ORDER, TOOL_PREVIEW_ROWS, type ToolDeps } from "./shared";
import { boundRows } from "../toolPayload";

/** The parts of the search tools that differ between engines. */
export interface SearchProse {
  product: string;
  /** The searches that the engine has. Default: all three. */
  modes?: SearchMode[];
  /** The parameter that places a table, when the engine has one. */
  namespace: { key: "folder" | "schema"; description: string } | null;
  where: string;
  text: string;
  textHint: string;
  hybrid: string;
  hybridHint: string;
  /** The engine's own vector settings, in one optional object. */
  tuning: z.ZodTypeAny;
}

function formatResult(res: SearchRows) {
  // Traces: BASED-AGENT-TOOL-PAYLOAD-CAP — the row cap alone doesn't bound this: search hits are
  // usually document chunks, which is exactly the wide-text case that overruns a context window.
  const bounded = boundRows(res.rows.slice(0, TOOL_PREVIEW_ROWS));
  return {
    columns: res.columns.map((c) => c.name),
    rows: bounded.rows,
    rowCount: res.rows.length,
    truncated: res.rows.length > TOOL_PREVIEW_ROWS || bounded.truncated,
    ...(bounded.note ? { note: bounded.note } : {}),
  };
}

// Options every search mode accepts. Traces: BASED-SEARCH-PARAM-NAMES — `candidatePool` was
// `sampleSize` (it reads as row sampling but is a candidate over-fetch pool), and
// `minScore`/`maxScoreGapFromTop` were `floor`/`delta` (for `_distance`, lower is better, so a
// parameter called "floor" that functions as a ceiling gets used backwards).
const searchOptionFields = {
  candidatePool: z
    .number()
    .int()
    .optional()
    .describe("How many candidates to over-fetch before reranking and thresholding (default 50). Not a row sample — raise it when a selective `where` or a reranker is starving the result set."),
  embeddingProfileId: z.string().optional().describe("Named embedding profile to use if a text query needs embedding"),
  rerankerProfileId: z.string().optional().describe("Named reranker profile to narrow results"),
  rerankTopN: z.number().int().optional().describe("How many candidates the rerank endpoint scores/returns — never more than candidatePool"),
  rerankTemperature: z.number().optional().describe("Reranker temperature, passed through if the endpoint accepts it"),
  rerankTextColumn: z.string().optional().describe("Column supplying document text for the reranker (default: first non-vector text column)"),
  minScore: z
    .number()
    .optional()
    .describe("Drop results scoring worse than this. Direction-aware: for `_distance` (lower is better) it acts as an upper bound, for relevance/rerank scores as a lower bound."),
  maxScoreGapFromTop: z.number().optional().describe("Drop results whose score trails the #1 result by more than this"),
};

type SearchArgs = Pick<
  SearchParams,
  "table" | "query" | "vector" | "vectorColumn" | "columns" | "candidatePool" | "where" | "rerankTextColumn" | "minScore" | "maxScoreGapFromTop"
> & {
  folder?: string;
  schema?: string;
  k?: number;
  embeddingProfileId?: string;
  rerankerProfileId?: string;
  rerankTopN?: number;
  rerankTemperature?: number;
  tuning?: Partial<SearchParams>;
};

/** Map the flat tool args (+ the nested tuning object) onto the adapter's SearchParams. */
function searchOptions(args: SearchArgs) {
  return {
    schema: args.folder ?? args.schema,
    candidatePool: args.candidatePool,
    where: args.where,
    vectorColumn: args.vectorColumn,
    rerankerOptions:
      args.rerankTopN != null || args.rerankTemperature != null
        ? { topN: args.rerankTopN, temperature: args.rerankTemperature }
        : undefined,
    rerankTextColumn: args.rerankTextColumn,
    minScore: args.minScore,
    maxScoreGapFromTop: args.maxScoreGapFromTop,
    ...(args.tuning ?? {}),
  };
}

/** The search tools, bound to the live session adapter. */
export function searchTools(deps: ToolDeps, prose: SearchProse) {
  const { product } = prose;
  const namespaceField: z.ZodRawShape = prose.namespace ? { [prose.namespace.key]: z.string().optional().describe(prose.namespace.description) } : {};
  const optionFields = { ...searchOptionFields, where: z.string().optional().describe(prose.where) };

  // Traces: BASED-LANCE-CONN-DEFAULT-PROFILES — an omitted embeddingProfileId falls back to the
  // connection's profile, because embedding is required for the search to run at all and the model
  // has no way to know a uuid. The reranker deliberately gets NO fallback: on the openai api it
  // costs one chat completion per candidate (up to candidatePool per search), so it stays opt-in and
  // the agent must name it — list_search_profiles is how it learns the id.
  function resolveProfiles(embeddingProfileId?: string, rerankerProfileId?: string) {
    const embeddingProfile =
      deps.embeddingProfiles && deps.getEmbeddingKey
        ? resolveEmbeddingProfile(
            deps.embeddingProfiles,
            deps.getEmbeddingKey,
            embeddingProfileId,
            deps.defaultEmbeddingProfileId?.(),
          )
        : undefined;
    const rerankerProfile =
      deps.rerankerProfiles && deps.getRerankerKey
        ? resolveRerankerProfile(deps.rerankerProfiles, deps.getRerankerKey, rerankerProfileId)
        : undefined;
    return { embeddingProfile, rerankerProfile };
  }

  // Traces: BASED-LANCE-PROFILE-DISCOVERY — profile ids are uuids the model cannot guess and the
  // persona tells it to ask rather than assume a reranker exists; without this tool it can do
  // neither. Returns metadata only: no API keys, not even a hasKey flag the model could act on.
  const listSearchProfiles = createTool({
    id: "list_search_profiles",
    description:
      "List the user's configured embedding and reranker profiles (id, name, model, and — for embedding profiles that have been used at least once — the vector dimension they produce), marking which ones this connection uses by default. Call this to get a profile id before passing embeddingProfileId/rerankerProfileId, and to check a profile's dimension against the target column's before searching. The connection's embedding profile is already applied automatically to text queries; its reranker is not — pass the id to use it.",
    inputSchema: z.object({}),
    execute: async () => {
      const defaultEmbeddingId = deps.defaultEmbeddingProfileId?.() ?? null;
      const defaultRerankerId = deps.defaultRerankerProfileId?.() ?? null;
      return {
        embedding: (deps.embeddingProfiles?.list() ?? []).map((p) => ({
          id: p.id,
          name: p.name,
          model: p.model,
          // Traces: BASED-LANCE-EMBED-DIM — null until the profile has produced an embedding once.
          dimension: p.dimension ?? null,
          isConnectionDefault: p.id === defaultEmbeddingId,
        })),
        reranker: (deps.rerankerProfiles?.list() ?? []).map((p) => ({
          id: p.id,
          name: p.name,
          model: p.model,
          api: p.api ?? "rerank",
          isConnectionDefault: p.id === defaultRerankerId,
        })),
        note: "Match an embedding profile's dimension to the target table's vector column (describe_table shows it). A same-dimension mismatch between different models returns plausible garbage no check can catch.",
      };
    },
  });

  const vectorSearch = createTool({
    id: "vector_search",
    description: `Semantic (nearest-neighbour) search over a ${product} table's vector column. Provide \`query\` text (embedded via an embedding profile) or a raw \`vector\`. Returns the most similar rows with a \`_distance\` column (smaller is closer). Pass \`vectorColumn\` when the table has more than one embedding. ${SEARCH_PIPELINE_ORDER}`,
    inputSchema: z.object({
      table: z.string(),
      ...namespaceField,
      query: z.string().optional().describe("Text query, embedded via embeddingProfileId (or the default profile)"),
      vector: z.array(z.number()).optional().describe("Raw query embedding vector"),
      vectorColumn: z.string().optional().describe("Which vector column to search — required only when the table has more than one"),
      k: z.number().int().optional().describe("Number of results (default 10, clamped to candidatePool)"),
      columns: z.array(z.string()).optional().describe("Restrict to these columns"),
      ...optionFields,
      tuning: prose.tuning,
    }),
    execute: async (raw) => {
      const args = raw as SearchArgs;
      const adapter = deps.getAdapter();
      if (!adapter.search) return { error: "This connection does not support vector search." };
      const t0 = performance.now();
      try {
        const { embeddingProfile, rerankerProfile } = resolveProfiles(args.embeddingProfileId, args.rerankerProfileId);
        const res = await adapter.search({
          table: args.table,
          mode: "vector",
          query: args.query,
          vector: args.vector,
          keepSize: args.k,
          columns: args.columns,
          embeddingProfile,
          rerankerProfile,
          ...searchOptions(args),
        });
        auditRead(deps, `vector_search(${args.table}, k=${args.k ?? 10})`, "ok", Math.round(performance.now() - t0), null);
        return formatResult(res);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        auditRead(deps, `vector_search(${args.table}, k=${args.k ?? 10})`, "error", Math.round(performance.now() - t0), msg);
        return {
          error: msg,
          hint: `If the connection has no embedding profile, call list_search_profiles and pass an embeddingProfileId, supply a raw \`vector\`${prose.modes ? "" : ", or use text_search"}. If the table has several vector columns, name one with \`vectorColumn\`.`,
        };
      }
    },
  });

  const textSearch = createTool({
    id: "text_search",
    description: `Full-text (keyword) search over a ${product} table. ${prose.text} Returns the best-matching rows. ${SEARCH_PIPELINE_ORDER}`,
    inputSchema: z.object({
      table: z.string(),
      ...namespaceField,
      query: z.string().describe("Keyword / phrase query"),
      k: z.number().int().optional().describe("Number of results (default 10, clamped to candidatePool)"),
      columns: z.array(z.string()).optional(),
      // No tuning object here: FTS has no vector query to tune (BASED-LANCE-SEARCH-KNOBS).
      ...optionFields,
    }),
    execute: async (raw) => {
      const args = raw as SearchArgs;
      const adapter = deps.getAdapter();
      if (!adapter.search) return { error: "This connection does not support full-text search." };
      const t0 = performance.now();
      try {
        const { rerankerProfile } = resolveProfiles(args.embeddingProfileId, args.rerankerProfileId);
        const res = await adapter.search({
          table: args.table,
          mode: "text",
          query: args.query,
          keepSize: args.k,
          columns: args.columns,
          rerankerProfile,
          ...searchOptions(args),
        });
        auditRead(deps, `text_search(${args.table}, k=${args.k ?? 10})`, "ok", Math.round(performance.now() - t0), null);
        return formatResult(res);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        auditRead(deps, `text_search(${args.table}, k=${args.k ?? 10})`, "error", Math.round(performance.now() - t0), msg);
        return { error: msg, hint: prose.textHint };
      }
    },
  });

  const hybridSearch = createTool({
    id: "hybrid_search",
    description: `Hybrid search: runs vector + full-text search and fuses them (reciprocal rank fusion), returning a \`_relevance_score\` (higher is better). Provide \`query\` text (embedded via an embedding profile, or supply a raw \`vector\`). ${prose.hybrid} ${SEARCH_PIPELINE_ORDER}`,
    inputSchema: z.object({
      table: z.string(),
      ...namespaceField,
      query: z.string().describe("Text query for both the semantic and keyword sides"),
      vector: z.array(z.number()).optional().describe("Raw query embedding (used if no embedding profile is configured)"),
      vectorColumn: z.string().optional().describe("Which vector column to search — required only when the table has more than one"),
      k: z.number().int().optional().describe("Number of results (default 10, clamped to candidatePool)"),
      columns: z.array(z.string()).optional(),
      ...optionFields,
      tuning: prose.tuning,
    }),
    execute: async (raw) => {
      const args = raw as SearchArgs;
      const adapter = deps.getAdapter();
      if (!adapter.search) return { error: "This connection does not support hybrid search." };
      const t0 = performance.now();
      try {
        const { embeddingProfile, rerankerProfile } = resolveProfiles(args.embeddingProfileId, args.rerankerProfileId);
        const res = await adapter.search({
          table: args.table,
          mode: "hybrid",
          query: args.query,
          vector: args.vector,
          keepSize: args.k,
          columns: args.columns,
          embeddingProfile,
          rerankerProfile,
          ...searchOptions(args),
        });
        auditRead(deps, `hybrid_search(${args.table}, k=${args.k ?? 10})`, "ok", Math.round(performance.now() - t0), null);
        return formatResult(res);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        auditRead(deps, `hybrid_search(${args.table}, k=${args.k ?? 10})`, "error", Math.round(performance.now() - t0), msg);
        return { error: msg, hint: prose.hybridHint };
      }
    },
  });

  const has = (mode: SearchMode) => !prose.modes || prose.modes.includes(mode);
  return {
    vector_search: vectorSearch,
    ...(has("text") ? { text_search: textSearch } : {}),
    ...(has("hybrid") ? { hybrid_search: hybridSearch } : {}),
    list_search_profiles: listSearchProfiles,
  };
}
