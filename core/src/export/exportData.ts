// Traces: BASED-EXPORT-FULL, BASED-AGENT-EXPORT
// Reads a query or a table and writes each row to disk as it arrives.
import { renameSync, rmSync } from "node:fs";
import { basename, extname } from "node:path";
import type { ParamValues } from "@based/sql";
import type { ColumnInfo, DatabaseAdapter, QuerySession, TableFilter, TableSort, WireValue } from "../db/types";
import { typedIdent } from "../db/dialect";
import { InsertScript, insertTarget } from "./insert";
import { rowWriter, type ExportFormat, type RowWriter } from "./rowWriter";

export const EXPORT_ROW_CAP = 100_000;
const EXPORT_PAGE_SIZE = 5_000;

export type ExportSource =
  | { kind: "sql"; sql: string; /** Which result set to write; the first when absent. */ result?: number; params?: ParamValues }
  | { kind: "table"; schema: string; table: string; sort?: TableSort[]; filters?: TableFilter[]; where?: string };

export interface ExportOptions {
  rowCap?: number;
  pageSize?: number;
  /** Run in this tab's session, where its temporary tables and open transaction are. */
  session?: QuerySession | null;
  signal?: AbortSignal;
  onProgress?: (rows: number) => void;
}

export interface ExportResult {
  path: string;
  rowCount: number;
  truncated: boolean;
  columns: string[];
  note: string | null;
}

export class ExportCancelled extends Error {
  constructor() {
    super("Export cancelled.");
  }
}

/** Reject anything that could escape the export folder; enforce the format's extension. */
export function sanitizeExportFileName(name: string, format: ExportFormat): string {
  if (/[/\\]/.test(name) || name.includes("..")) {
    throw new Error("fileName must be a bare file name (no directories or '..')");
  }
  const trimmed = name.trim();
  if (!trimmed) throw new Error("fileName must not be empty");
  return trimmed.toLowerCase().endsWith(`.${format}`) ? trimmed : `${trimmed}.${format}`;
}

export interface Sink {
  start(columns: ColumnInfo[]): void;
  rows(rows: WireValue[][]): void;
}

async function readSql(adapter: DatabaseAdapter, sql: string, params: ParamValues | undefined, wanted: number, sink: Sink, rowCap: number, opts: ExportOptions): Promise<boolean> {
  if (!adapter.capabilities.sql) throw new Error("This connection does not support SQL — export a table instead.");
  const errors: string[] = [];
  let index = -1;
  let truncated = false;
  let failure: unknown = null;
  let exec: { cancel(): void } | null = null;
  const stop = () => exec?.cancel();
  const run = (opts.session ?? adapter).execute(
    sql,
    (chunk) => {
      if (failure) return;
      try {
        if (chunk.type === "resultset" && ++index === wanted) sink.start(chunk.columns);
        else if (chunk.type === "rows" && index === wanted) sink.rows(chunk.rows);
        else if (chunk.type === "resultsetEnd" && index === wanted) truncated = chunk.truncated;
        else if (chunk.type === "error") errors.push(chunk.message);
      } catch (err) {
        failure = err; // a full disk, for example
        stop();
      }
    },
    { rowCap, fullValues: true, params, readOnly: !opts.session },
  );
  exec = run;
  opts.signal?.addEventListener("abort", stop);
  if (opts.signal?.aborted || failure) stop();
  const { status } = await run.completion.finally(() => opts.signal?.removeEventListener("abort", stop));
  if (failure) throw failure;
  if (opts.signal?.aborted || status === "cancelled") throw new ExportCancelled();
  if (status !== "ok") throw new Error(errors.join("; ") || "Query failed");
  if (index < wanted) throw new Error("The query returned no result set.");
  return truncated;
}

type TableSource = Extract<ExportSource, { kind: "table" }>;

async function readPages(adapter: DatabaseAdapter, source: TableSource, sink: Sink, rowCap: number, opts: ExportOptions): Promise<boolean> {
  const pageSize = opts.pageSize ?? EXPORT_PAGE_SIZE;
  let count = 0;
  for (let offset = 0; ; offset += pageSize) {
    if (opts.signal?.aborted) throw new ExportCancelled();
    const page = await adapter.readTablePage(source.schema, source.table, {
      offset,
      limit: pageSize,
      orderBy: source.sort,
      filters: source.filters,
      where: source.where,
      fullValues: true,
    });
    if (offset === 0) sink.start(page.columns.map((c) => ({ name: c.name, type: c.type })));
    const rows = page.rows.slice(0, rowCap - count);
    if (rows.length > 0) sink.rows(rows);
    count += rows.length;
    if (rows.length < page.rows.length) return true;
    if (page.rows.length < pageSize) return false;
  }
}

/** One SELECT reads a whole table. Pages would make the server skip more rows each time. DuckDB
 *  engines keep their pages, because only those carry the stored vectors. */
function wholeTableSql({ capabilities, dialect }: DatabaseAdapter, source: TableSource): string | null {
  if (!capabilities.sql || !capabilities.orderedBrowse || dialect.id === "duckdb" || source.filters?.length || source.where) return null;
  const order = (source.sort ?? []).map((s) => `${dialect.escapeIdent(s.column)} ${s.dir === "desc" ? "DESC" : "ASC"}`);
  return `SELECT * FROM ${dialect.qualified(source.schema, source.table)}${order.length > 0 ? ` ORDER BY ${order.join(", ")}` : ""}`;
}

/** Returns true when the row cap cut the result. */
export function readSource(adapter: DatabaseAdapter, source: ExportSource, sink: Sink, rowCap: number, opts: ExportOptions): Promise<boolean> {
  const sql = source.kind === "sql" ? source.sql : wholeTableSql(adapter, source);
  return sql !== null
    ? readSql(adapter, sql, source.kind === "sql" ? source.params : undefined, source.kind === "sql" ? (source.result ?? 0) : 0, sink, rowCap, opts)
    : readPages(adapter, source as TableSource, sink, rowCap, opts);
}

export async function exportData(
  adapter: DatabaseAdapter,
  source: ExportSource,
  format: ExportFormat,
  targetPath: string,
  opts: ExportOptions = {},
): Promise<ExportResult> {
  const rowCap = opts.rowCap ?? Infinity;
  let insert: InsertScript | null = null;
  if (format === "sql") {
    // A query names no single table, so the script takes the name of its file.
    const target =
      source.kind === "table"
        ? await insertTarget(adapter, source.schema, source.table)
        : { table: typedIdent(adapter.dialect, basename(targetPath, extname(targetPath))), skip: new Set<string>(), identity: false };
    insert = new InsertScript(target, adapter.dialect);
  }
  // A failed or cancelled export must leave the file that was there before as it was.
  const part = `${targetPath}.part`;
  let writer: RowWriter | null = null;
  let columns: string[] = [];
  let rowCount = 0;
  let truncated = false;
  let note: string | null = null;
  const sink: Sink = {
    start(cols) {
      columns = cols.map((c) => c.name);
      writer = rowWriter(format, part, insert);
      writer.start(cols);
    },
    rows(rows) {
      writer!.rows(rows);
      rowCount += rows.length;
      opts.onProgress?.(rowCount);
    },
  };
  try {
    truncated = await readSource(adapter, source, sink, rowCap, opts);
    note = await (writer as RowWriter | null)!.finish();
  } catch (err) {
    if (writer) {
      await (writer as RowWriter).abandon().catch(() => {});
      rmSync(part, { force: true });
    }
    throw err;
  }
  try {
    renameSync(part, targetPath);
  } catch (err) {
    throw new Error(`Could not replace ${targetPath}. Is it open in another program? The new data is in ${part}. (${err instanceof Error ? err.message : err})`);
  }
  return { path: targetPath, rowCount, truncated, columns, note };
}
