// Traces: BASED-LANCE-CONN-DEFAULT-PROFILES
import type { FieldSpec } from "./descriptor";

/** The model that made a database's vectors belongs to the connection, not to the app's settings. */
export const searchProfileFields = (section?: FieldSpec["section"], when = ""): FieldSpec[] => [
  {
    key: "defaultEmbeddingProfileId",
    label: "Embedding profile",
    kind: "embedding-profile",
    section,
    help: `${when}Capi embeds text queries for this connection with this profile, and the Data tab's search preselects it.`,
  },
  {
    key: "defaultRerankerProfileId",
    label: "Reranker profile",
    kind: "reranker-profile",
    section,
    help: "Only applied when explicitly asked for — it can cost one model call per candidate row.",
  },
];
