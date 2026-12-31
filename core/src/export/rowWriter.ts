// Traces: BASED-EXPORT-FULL, BASED-EXPORT-JSON
import { closeSync, openSync, writeSync } from "node:fs";
import ExcelJS from "exceljs";
import type { ColumnInfo, WireValue } from "../db/types";
import { csvLine, fullText } from "./csv";
import type { InsertScript } from "./insert";
import { xmlSafe } from "./xlsx";

export const EXPORT_FORMATS = ["csv", "json", "jsonl", "sql", "xlsx"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

const SHEET_ROWS = 1_048_576;
const CELL_CHARS = 32_767;

export interface RowWriter {
  start(columns: ColumnInfo[]): void;
  rows(rows: WireValue[][]): void;
  /** Returns a note when the format could not hold every value. */
  finish(): Promise<string | null>;
  /** Closes the file without its end. */
  abandon(): Promise<void>;
}

/** Text goes to disk at once, so a fast query never fills the memory. */
interface TextFormat {
  start(columns: ColumnInfo[]): string;
  row(row: WireValue[]): string;
  end(): string;
}

/** JSON keeps one value for each key, so a second "id" becomes "id_2". */
export function jsonKeys(names: string[]): string[] {
  const used = new Set(names);
  const seen = new Set<string>();
  return names.map((name) => {
    let key = name;
    for (let n = 2; seen.has(key) || (key !== name && used.has(key)); n++) key = `${name}_${n}`;
    seen.add(key);
    return key;
  });
}

const csv = (): TextFormat => ({
  start: (columns) => csvLine(columns.map((c) => c.name)),
  row: (row) => csvLine(row.map(fullText)),
  end: () => "",
});

function json(lines: boolean): TextFormat {
  let keys: string[] = [];
  let first = true;
  const value = (v: WireValue) => JSON.stringify(v !== null && typeof v === "object" ? v.preview : v);
  return {
    start(columns) {
      keys = jsonKeys(columns.map((c) => c.name)).map((k) => JSON.stringify(k));
      return lines ? "" : "[";
    },
    row(row) {
      const object = `{${row.map((v, i) => `${keys[i]}:${value(v)}`).join(",")}}`;
      if (lines) return `${object}\n`;
      const out = `${first ? "" : ","}\n${object}`;
      first = false;
      return out;
    },
    end: () => (lines ? "" : "\n]\n"),
  };
}

function textWriter(path: string, format: TextFormat): RowWriter {
  const fd = openSync(path, "w");
  const write = (text: string) => {
    const bytes = Buffer.from(text);
    for (let at = 0; at < bytes.length; ) at += writeSync(fd, bytes, at);
  };
  return {
    start: (columns) => write(format.start(columns)),
    rows: (rows) => write(rows.map((row) => format.row(row)).join("")),
    async finish() {
      write(format.end());
      closeSync(fd);
      return null;
    },
    abandon: async () => closeSync(fd),
  };
}

function xlsxWriter(path: string): RowWriter {
  const book = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: path, useStyles: true });
  let names: string[] = [];
  let sheet: ExcelJS.Worksheet;
  let sheets = 0;
  let used = 0;
  let cut = 0;
  const cell = (v: WireValue) => {
    if (v === null || typeof v === "number" || typeof v === "boolean") return v;
    const text = xmlSafe(fullText(v));
    if (text.length <= CELL_CHARS) return text;
    cut++;
    return text.slice(0, CELL_CHARS);
  };
  const addSheet = () => {
    if (sheets > 0) sheet.commit();
    sheet = book.addWorksheet(++sheets === 1 ? "Results" : `Results ${sheets}`);
    const header = sheet.addRow(names);
    header.font = { bold: true };
    header.commit();
    used = 1;
  };
  return {
    start(columns) {
      names = columns.map((c) => xmlSafe(c.name));
      addSheet();
    },
    rows(rows) {
      for (const row of rows) {
        if (used === SHEET_ROWS) addSheet();
        sheet.addRow(row.map(cell)).commit();
        used++;
      }
    },
    async finish() {
      await book.commit();
      return cut > 0 ? `${cut.toLocaleString("en-US")} ${cut === 1 ? "value was" : "values were"} longer than an Excel cell can hold and ${cut === 1 ? "was" : "were"} cut.` : null;
    },
    abandon: () => book.commit(),
  };
}

export function rowWriter(format: ExportFormat, path: string, insert: InsertScript | null): RowWriter {
  if (format === "xlsx") return xlsxWriter(path);
  if (format === "sql") return textWriter(path, insert!);
  return textWriter(path, format === "csv" ? csv() : json(format === "jsonl"));
}
