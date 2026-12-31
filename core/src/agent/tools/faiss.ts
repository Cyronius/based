// Traces: BASED-FAISS-ENGINE, BASED-AGENT-INSTRUCTIONS
import { z } from "zod";
import type { EngineCapabilities } from "../../db/types";
import type { SearchProse } from "./search";

export function faissBriefing(_caps: EngineCapabilities): string {
  return `You are connected to a FAISS index file. It has one table: a row for each vector, with its ID in faiss_id and the columns of the connection's metadata file, if there is one.
- The connection is read-only: you cannot insert, update, or delete rows, and there is no tool to propose it. Say so plainly.
- To find rows by meaning, use vector_search. It embeds your text query with this connection's embedding profile, or takes a raw vector. FAISS has no keyword search: for exact words, use run_query with ILIKE on a metadata column.
- run_query runs read-only DuckDB SQL over faiss_id and the metadata columns. The vectors are not visible in SQL.
- describe_table shows the columns and the size of the vectors. get_indexes shows the kind of the index and its metric.
- If the only column besides the vector is faiss_id, the connection has no metadata file. Then you can give IDs and distances but no content: tell the user to add the file to the connection.
- list_search_profiles reports the embedding profiles with their ids and dimensions. Never invent an id.
- export_data writes the table or an SQL result to a CSV/XLSX file and returns the path. save_file writes a document YOU authored and returns the path.
- Put every SQL statement in its own \`\`\`sql fenced code block. Make the first line a single-line comment (\`-- ...\`) briefly stating what it does.`;
}

export const FAISS_PERSONA = `How to work here:
- Present results as a concise markdown table of the most relevant rows; summarize rather than dumping raw vectors.
- When a search needs an embedding profile the connection doesn't have, tell the user to set it in the connection settings.
- The embedding model must be the one that made the index. A different model with the same size gives results that look right but are not.`;

export const FAISS_SEARCH: SearchProse = {
  product: "FAISS",
  modes: ["vector"],
  namespace: null,
  where: "A DuckDB SQL condition over the metadata columns, e.g. \"year > 2020 AND lang = 'en'\". It limits the rows before they are ranked.",
  text: "",
  textHint: "",
  hybrid: "",
  hybridHint: "",
  tuning: z
    .object({
      distanceType: z.enum(["l2", "cosine", "dot"]).optional().describe("Distance metric. The default is the index's own. With dot, the score column is _score, and more is better"),
      nprobes: z.number().int().optional().describe("How many lists of a compressed IVF index to search. Other kinds are searched exactly, so this does nothing there"),
    })
    .optional()
    .describe("Omit it unless a search gives bad results"),
};
