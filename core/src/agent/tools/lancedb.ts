// Traces: BASED-LANCE-AGENT-SURFACE, BASED-LANCE-AGENT-SQL
import { z } from "zod";
import type { EngineCapabilities } from "../../db/types";
import type { SearchProse } from "./search";
import { WHERE_GRAMMAR } from "./whereGrammar";

// Traces: BASED-AGENT-INSTRUCTIONS — the persona splits in two, and the split is the whole point:
//
//   lanceBriefing(caps)  — FACTS about this connection. Generated, never user-editable. Which tools
//                          exist, what the connection can and cannot do, how to qualify a table.
//   LANCE_PERSONA        — VOICE and policy. User-editable, and deliberately variant-NEUTRAL: every
//                          line must be true on local, base-folder and cloud alike.
//
// Facts aren't opinion, so they can't be forked into a fixed string that then goes stale against the
// connection. Before the split, editing one line of tone meant pinning the whole thing — including
// "run_query runs DuckDB SQL", which is false on Cloud.

/** The generated capability briefing for a LanceDB session. Every line is unconditionally true for
 *  THIS connection — no "on local connections…" the model has to decide whether it is on. */
export function lanceBriefing(caps: EngineCapabilities): string {
  const lines = [
    "You are connected to a LanceDB vector database.",
    "- Tables hold rows with regular columns plus one or more vector (embedding) columns; call describe_table to see which columns are vectors, their dimension, and their index metric.",
    // Traces: BASED-AGENT-LANCE-CREATE — every line stays unconditionally true for THIS connection:
    // rows are read-only either way; create_table exists only where the capability says so.
    caps.createTable
      ? "- Tables have no primary key and are search/append-oriented. Rows are read-only: you cannot insert, update, or delete them, and there is no tool to propose it — say so plainly rather than offering a fix you can't apply. You CAN propose creating a brand-new empty table with create_table; the user approves it on a card before anything is created."
      : "- Tables have no primary key and are search/append-oriented. This connection is read-only: you cannot insert, update, or delete rows, and there is no tool to propose it. Say so plainly rather than offering a fix you can't apply.",
    "- To find rows by meaning, use vector_search. To find rows by keyword, use text_search (needs a full-text index — get_indexes tells you whether one exists). To combine both with reranking, use hybrid_search.",
    "- To find rows by an exact condition rather than by relevance, use read_table with a `where` predicate — it returns rows in table order. Do not run a throwaway search just to filter. Use count_rows before paging so you know the scale, and take_rows to fetch specific ids (e.g. the ids a search just returned).",
    "- vector_search and hybrid_search embed your text query automatically using the embedding profile this connection is configured with (pass embeddingProfileId to override it), or a raw vector you supply. If the connection has no embedding profile and no vector is given, the tool errors — call list_search_profiles to see what exists, and either name one or fall back to text_search.",
    "- list_search_profiles reports the configured embedding and reranker profiles with their ids, models, and embedding dimensions, and flags which the connection defaults to. Call it before claiming nothing is configured, and to get an id — never invent one.",
    "- vector_search/hybrid_search expose the Lance tuning knobs under `tuning` — call get_indexes first, since nprobes only does something on an IVF index and ef only on HNSW.",
    "- export_data writes a table" + (caps.sql ? " or SQL result" : "") + " to a CSV/XLSX file and returns the path.",
    "- save_file writes a document YOU authored (a standalone HTML report, a markdown write-up, plain notes) to the user's Downloads folder and returns the path. Reach for it instead of pasting a long document into chat.",
  ];
  if (caps.sql) {
    lines.push(
      caps.variant === "lancedb-basefolder"
        ? "- This is a base-folder connection: run_query runs read-only DuckDB SQL over the attached Lance tables, and every table must be qualified as `folder.main.table`. The base folders are: " +
            (caps.containers ?? []).join(", ") +
            ". When a bare table name is ambiguous, pass `folder` to the other tools."
        : "- run_query runs read-only DuckDB SQL over this connection's Lance tables — use it for aggregates, JOINs, and anything a `where` predicate can't express.",
      "- DuckDB SQL and LanceDB `where` predicates are two different grammars this one connection exposes at once. Don't carry phrasing between them.",
      "- Put every SQL statement in its own ```sql fenced code block so the user can insert or run it with one click. Make the first line a single-line comment (`-- ...`) briefly stating what it does.",
    );
  } else {
    // Naming the missing tool ("there is no run_query") is itself a suggestion — a model that reads
    // a tool name will eventually reach for it. State the limit in terms of what IS available.
    lines.push(
      "- This connection has no SQL and no server-side aggregation: answer counting questions with count_rows (call it once per group to build a breakdown), and narrow rows with read_table's `where`.",
    );
  }
  return lines.join("\n");
}

/** The editable half of a LanceDB session's prompt: how to behave, not what exists. Nothing here
 *  may name a tool or capability that varies by variant — a user who forks this must not inherit a
 *  claim that is false on their connection. */
export const LANCE_PERSONA = `How to work here:
- Reranking is opt-in: pass rerankerProfileId when the user asks to tighten or narrow noisy results. It is never applied automatically, even when the connection names a reranker, because it can cost one model call per candidate row.
- Before reaching for the search tuning knobs, load the lance-search skill.
- When a search needs an embedding profile the connection doesn't have, tell the user to set the connection's embedding profile in connection settings rather than asking them for one every time.
- Present results as a concise markdown table of the most relevant rows; summarize rather than dumping raw vectors.`;

// Traces: BASED-LANCE-SEARCH-KNOBS — vector-query tuning, valid only where a vector query exists
// (vector_search / hybrid_search). text_search deliberately omits these at the schema level.
// Nested under one `tuning` object rather than flattened: the schema-compat layer marks every
// property required with an `anyOf: [..., null]`, and a model under that pressure fills plausible
// values instead of nulls — so a flat 22-parameter surface produces spurious nprobes on tables with
// no index. One optional object is one decision, not eight.
const tuning = z
  .object({
    distanceType: z
      .enum(["l2", "cosine", "dot"])
      .optional()
      .describe("Distance metric. With an ANN index the index's own metric governs — mismatches give surprising scores"),
    nprobes: z.number().int().optional().describe("IVF partitions to probe — raise for recall, lower for speed. No effect unless get_indexes reports an IVF index"),
    refineFactor: z.number().int().optional().describe("Re-rank this×k candidates with exact vectors (recall fixup)"),
    ef: z.number().int().optional().describe("HNSW candidate-list size (the HNSW equivalent of nprobes). No effect unless get_indexes reports an HNSW index"),
    postfilter: z
      .boolean()
      .optional()
      .describe("Apply `where` AFTER the ANN search instead of prefiltering, so fewer than k rows may come back even when many rows match. Prefer prefiltering unless you have a reason not to"),
    bypassVectorIndex: z.boolean().optional().describe("Skip the ANN index: exact ground-truth search (slow but precise)"),
    distanceRangeLower: z.number().optional().describe("Engine-side bound: keep only results with distance ≥ this. The pushdown variant of minScore"),
    distanceRangeUpper: z.number().optional().describe("Engine-side bound: keep only results with distance ≤ this. The pushdown variant of minScore"),
  })
  .optional()
  .describe("Lance vector-index tuning. Omit it unless a search is actually misbehaving — call get_indexes first to see which knobs apply");

/** What the search tools say and accept on a LanceDB connection. */
export function lanceSearchProse(caps: EngineCapabilities): SearchProse {
  const names = (caps.containers ?? []).join(", ");
  return {
    product: "LanceDB",
    namespace:
      caps.variant === "lancedb-basefolder"
        ? {
            key: "folder",
            description: `Base folder holding the table${names ? ` — one of: ${names}` : ""}. Required only when the same table name exists in more than one folder.`,
          }
        : null,
    where: `Filter predicate applied before the search, e.g. "year > 2020". ${WHERE_GRAMMAR} Same grammar as read_table's \`where\`.`,
    text: "Requires a full-text index on a text column — call get_indexes first to check one exists, because without it this tool cannot run at all.",
    textHint: "Call get_indexes — the table may lack a full-text index on the searched column.",
    hybrid: "Requires both a vector column and a full-text index — get_indexes tells you whether both exist.",
    hybridHint: "Hybrid search needs both a vector column and a full-text index on the table — call get_indexes.",
    tuning,
  };
}
