// Traces: BASED-READONLY-CONNECTION
import { findWrite } from "@based/sql";
import type { ConnectionConfig, DatabaseAdapter, QueryChunk } from "./types";
import { settingBool } from "./connectionSettings";

export const READ_ONLY_KEY = "readOnly";

const refusal = (what: string) => `This connection is read-only, so based did not run ${what}. You can change this in the connection's settings.`;

export function isReadOnlyConnection(cfg: ConnectionConfig): boolean {
  return settingBool(cfg, READ_ONLY_KEY, false);
}

/** The adapter with every write path closed. The text check stops the whole run; the engine gets `readOnly` too. */
export function guardReads(adapter: DatabaseAdapter): DatabaseAdapter {
  const execute: DatabaseAdapter["execute"] = (sql, onChunk, opts) => {
    const write = findWrite(sql, adapter.dialect.id);
    if (!write) return adapter.execute(sql, onChunk, { ...opts, readOnly: true });
    const chunks: QueryChunk[] = [
      { type: "error", message: refusal(write.word ? `the text. Reason: ${write.word}` : "the text. Reason: a part of it is not clear"), textLine: write.line },
      { type: "done", durationMs: 0, status: "error" },
    ];
    const completion = Promise.resolve().then(() => {
      chunks.forEach(onChunk);
      return { status: "error" as const, durationMs: 0 };
    });
    return { cancel() {}, completion };
  };
  const closed: Partial<DatabaseAdapter> = {
    execute,
    runCommands: async () => ({ rowsAffected: [], error: refusal("the change") }),
    openSession: undefined,
    createTable: undefined,
    stopSession: async () => {
      throw new Error(refusal("the stop of a session"));
    },
  };
  return new Proxy(adapter, {
    get(target, key, proxy) {
      if (key === "capabilities") {
        const { stopSession, ...rest } = target.capabilities;
        return { ...rest, write: false, createTable: false, tableDesign: false, transactions: false, ...(stopSession && { stopSession: [] }) };
      }
      return key in closed ? closed[key as keyof DatabaseAdapter] : Reflect.get(target, key, proxy);
    },
  });
}
