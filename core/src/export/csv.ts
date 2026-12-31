// Traces: BASED-EXPORT-CSV
import type { ColumnInfo, WireValue } from "../db/types";

export function cellText(v: WireValue): string {
  if (v === null) return "";
  if (typeof v === "object") {
    return v.$ === "vec" ? `<vector ${v.dim}>` : `<binary ${v.len} bytes>`;
  }
  return String(v);
}

function csvField(s: string): string {
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** The whole value as text, for rows that were read with `fullValues`. */
export function fullText(v: WireValue): string {
  if (v === null) return "";
  if (typeof v === "object") return v.$ === "vec" ? `[${v.preview.join(",")}]` : v.preview;
  return String(v);
}

export function csvLine(cells: string[]): string {
  return `${cells.map(csvField).join(",")}\r\n`;
}

export function toCsv(columns: ColumnInfo[], rows: WireValue[][]): string {
  return csvLine(columns.map((c) => c.name)) + rows.map((row) => csvLine(row.map(cellText))).join("");
}
