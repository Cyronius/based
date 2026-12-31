// Traces: BASED-SAVED-QUERIES
import type { Database } from "bun:sqlite";

export interface SavedQuery {
  id: string;
  name: string;
  sql: string;
  /** Null: every connection sees it. */
  connectionId: string | null;
  updatedAt: string;
}

export type SavedQueryInput = Omit<SavedQuery, "id" | "updatedAt"> & { id?: string };

const COLUMNS = "id, name, sql, connection_id AS connectionId, updated_at AS updatedAt";

export class SavedQueryStore {
  constructor(private readonly db: Database) {}

  /** The connection's own queries and those for every connection, by name. */
  list(connectionId: string): SavedQuery[] {
    return this.db
      .query<SavedQuery, [string]>(`SELECT ${COLUMNS} FROM saved_queries WHERE connection_id IS NULL OR connection_id = ? ORDER BY name COLLATE NOCASE, id`)
      .all(connectionId);
  }

  save(input: SavedQueryInput): SavedQuery {
    const name = input.name.trim();
    if (!name) throw new Error("Give the query a name.");
    if (!input.sql.trim()) throw new Error("The query has no SQL.");
    const id = input.id ?? crypto.randomUUID();
    this.db
      .query(
        `INSERT INTO saved_queries (id, name, sql, connection_id, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET name = excluded.name, sql = excluded.sql, connection_id = excluded.connection_id, updated_at = excluded.updated_at`,
      )
      .run(id, name, input.sql, input.connectionId, new Date().toISOString());
    return this.db.query<SavedQuery, [string]>(`SELECT ${COLUMNS} FROM saved_queries WHERE id = ?`).get(id)!;
  }

  delete(id: string): void {
    this.db.query("DELETE FROM saved_queries WHERE id = ?").run(id);
  }

  /** A deleted connection must not take the user's queries with it. */
  release(connectionId: string): void {
    this.db.query("UPDATE saved_queries SET connection_id = NULL WHERE connection_id = ?").run(connectionId);
  }
}
