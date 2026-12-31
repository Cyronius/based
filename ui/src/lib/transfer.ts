// Traces: BASED-TRANSFER-UI
import type { TransferResult } from "../api/client";
import { plural } from "./plural";

/** The status bar's words for a finished copy. */
export function transferOutcome(tables: TransferResult[]): { state: "done" | "error"; rows: number; message: string } {
  const copied = tables.filter((t) => t.outcome === "copied");
  const skipped = tables.filter((t) => t.outcome === "skipped");
  const failed = tables.filter((t) => t.outcome === "failed");
  const rows = copied.reduce((n, t) => n + t.rows, 0);
  const parts = [
    ...failed.map((t) => `${t.name} failed: ${t.error}`),
    ...(copied.length > 0 ? [`${plural(copied.length, "table")}, ${plural(rows, "row")}`] : []),
    ...(skipped.length > 0 ? [`not copied, because the target has them: ${skipped.map((t) => t.target).join(", ")}`] : []),
  ];
  return { state: failed.length > 0 ? "error" : "done", rows, message: parts.join(". ") };
}
