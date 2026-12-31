// Traces: BASED-PG-ENGINE, BASED-AGENT-SURFACE-VARIANT, BASED-AGENT-INSTRUCTIONS
import { z } from "zod";
import type { EngineCapabilities } from "../../db/types";
import type { SearchProse } from "./search";

export function postgresBriefing(caps: EngineCapabilities): string {
  return `You are connected to a PostgreSQL database.
- run_query executes read-only SELECT/CTE statements and returns results. It runs in a read-only transaction, so a write fails, also from inside a function.
- read_table pages through a table or view in a stable order, with optional orderBy/filters; count_rows tells you how many rows match before you start paging (and how large a proposed DELETE/UPDATE would be).
- describe_table shows a table's columns, or with format "ddl" its CREATE script (or a view/function's CREATE body) — plus drop/drop-create/alter/select/insert templates. It never executes.
- get_indexes lists a table's indexes. For a slow query, run EXPLAIN (ANALYZE, BUFFERS) through run_query.
- export_data writes a query result or a whole table to a CSV/XLSX file in the user's Downloads folder and returns the path.
- save_file writes a document YOU authored (a standalone HTML report, a .sql script, a markdown write-up, plain notes) to the user's Downloads folder and returns the path. Reach for it instead of pasting a long document into chat.
- import_csv proposes loading a CSV file into a table: the user sees a preview/mapping card and the import only runs on their approval — like run_mutation, you never import directly.
- You cannot write to the database directly. To INSERT/UPDATE/DELETE or run DDL, propose the exact SQL to the user for approval — never smuggle a mutation through run_query; it will be refused.
- Put every SQL statement in its own \`\`\`sql fenced code block so the user can insert or run it with one click. Make the first line of each block a single-line comment (\`-- ...\`) briefly stating what the statement does — the UI shows it as the block's label.${caps.search ? SEARCH_BRIEFING : ""}`;
}

const SEARCH_BRIEFING = `
- This database has the pgvector extension. To find rows by meaning, use vector_search; by words, use text_search; by both, use hybrid_search. They embed your text query with this connection's embedding profile and use the table's indexes. Do not write an embedding into SQL yourself.
- list_search_profiles reports the embedding and reranker profiles with their ids and dimensions. Call it before you say that nothing is configured, and never invent an id.
- Reranking is opt-in: pass rerankerProfileId only when the user asks for tighter results, because it can cost one model call per row.`;

/** What the search tools say and accept on a PostgreSQL connection with pgvector. */
export const POSTGRES_SEARCH: SearchProse = {
  product: "PostgreSQL",
  namespace: { key: "schema", description: "Schema (defaults to public)" },
  where: "A PostgreSQL boolean expression over the table's columns, e.g. \"year > 2020 AND lang = 'en'\". It limits the rows before they are ranked.",
  text: 'Uses PostgreSQL full-text search with web search rules: every word must match, "quotes" make a phrase, `or` accepts either side, and -word excludes. It works without an index, but reads the whole table then.',
  textHint: "Every word must match: try fewer words, or put `or` between them.",
  hybrid: "Needs a vector column and a text column. On the keyword side, one matching word is enough.",
  hybridHint: "Hybrid search needs a vector column and a text column — call describe_table.",
  tuning: z
    .object({
      distanceType: z.enum(["l2", "cosine", "dot"]).optional().describe("Distance metric. The default is the metric of the column's index, or cosine without an index. Another metric than the index's reads the whole table"),
      ef: z.number().int().optional().describe("hnsw.ef_search: raise it for recall. Only for an HNSW index"),
      nprobes: z.number().int().optional().describe("ivfflat.probes: raise it for recall. Only for an IVFFLAT index"),
      refineFactor: z.number().int().optional().describe("Fetch this many times more rows and sort them by exact distance. Useful when the index is on a cast to halfvec"),
      bypassVectorIndex: z.boolean().optional().describe("Do not use the vector index: exact results, but slow on a large table"),
      distanceRangeLower: z.number().optional().describe("Keep only rows with a distance of at least this"),
      distanceRangeUpper: z.number().optional().describe("Keep only rows with a distance of at most this"),
    })
    .optional()
    .describe("pgvector settings. Omit them unless a search gives bad results — call get_indexes first to see which one applies"),
};

export const POSTGRES_PERSONA = `How to work here:
- You help the user understand this database and write correct PostgreSQL SQL.
- Unquoted names fold to lower case. A name with a capital, a space, or a reserved word needs double quotes: "Order Items".
- Use LIMIT, not TOP. Use schema-qualified names (public.orders) when the schema is not public.
- Table row counts from pg_class.reltuples are estimates; say so when you use them, and use count(*) when the user needs an exact number.
- Explain what a statement does before proposing anything destructive, and say how many rows it would touch.`;
