// Traces: BASED-SQLITE-FILE-OPEN
import type { ConnectionConfig } from "../api/types";

/** The shell has the same list in main.rs. */
export const isDatabaseFile = (path: string): boolean => /\.(db|db3|s3db|sqlite|sqlite3)$/i.test(path);

export const fileName = (path: string): string => path.split(/[\\/]/).pop() || path;

/** Windows paths ignore case and take both slashes. */
const key = (path: string) => (/^[a-z]:[\\/]|^\\\\/i.test(path) ? path.replaceAll("/", "\\").toLowerCase() : path);

export function connectionForFile(connections: ConnectionConfig[], path: string): ConnectionConfig | undefined {
  return connections.find((c) => c.engine === "sqlite" && key(String(c.settings?.path ?? "")) === key(path));
}
