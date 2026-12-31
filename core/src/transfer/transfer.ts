// Traces: BASED-TRANSFER, BASED-TRANSFER-PLAN
// Copies tables from one open adapter to another. The caller opens and closes both.
import { closeSync, createReadStream, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { designSql } from "../db/tableDesign";
import type { DatabaseAdapter, DesignColumn, QuerySession, RelationsForeignKey, TableColumn, WireValue } from "../db/types";
import { ExportCancelled, readSource, type ExportSource, type Sink } from "../export/exportData";
import { InsertScript, insertTarget } from "../export/insert";
import { lossOf, meaningOf, transferLiteral, typeFor, type Meaning } from "./columnTypes";

const MEMORY_CHARS = 16_000_000;

export type WhenExists = "skip" | "append" | "replace";

export interface TransferTable {
  schema: string;
  name: string;
  /** The name in the target. */
  target: string;
  /** Types that the user changed, by source column. Only for a new table. */
  types?: Record<string, string>;
}

export interface TransferColumn {
  name: string;
  sourceType: string;
  /** The column that gets the values, or null when the target has none. */
  target: string | null;
  type: string;
  nullable: boolean;
  key: boolean;
  identity: boolean;
  note: string | null;
}

export interface TransferPlanTable {
  schema: string;
  name: string;
  target: string;
  exists: boolean;
  columns: TransferColumn[];
  error: string | null;
}

export interface TransferResult {
  name: string;
  target: string;
  rows: number;
  outcome: "copied" | "skipped" | "failed" | "cancelled";
  error: string | null;
}

export interface TransferProgress {
  name: string;
  phase: "read" | "write";
  rows: number;
}

interface SourceColumn {
  name: string;
  type: string;
  meaning: Meaning;
  nullable: boolean;
  identity: boolean;
}

function fullType(c: TableColumn): string {
  if (/char|binary/i.test(c.type) && c.maxLength != null) return `${c.type}(${c.maxLength === -1 ? "max" : c.maxLength})`;
  if (/^(decimal|numeric|number)$/i.test(c.type) && c.precision != null) return `${c.type}(${c.precision},${c.scale ?? 0})`;
  return c.type;
}

async function sourceTable(source: DatabaseAdapter, schema: string, name: string): Promise<{ columns: SourceColumn[]; primaryKey: string[] }> {
  const plain = await source.getTableColumns(schema, name);
  if (plain.length === 0) throw new Error("This table has no columns, or this login cannot read it.");
  const design = (await source.getTableDesign?.(schema, name).catch(() => null)) ?? null;
  const columns = plain.map((c): SourceColumn => {
    const known = design?.columns.find((d) => d.name === c.name);
    const type = known?.type ?? fullType(c);
    const meaning: Meaning = c.isVector ? { kind: "vector", size: c.vectorDimension ?? null, scale: 0 } : meaningOf(type, source.dialect.id);
    return { name: c.name, type: type || "any", meaning, nullable: c.nullable, identity: known?.identity ?? false };
  });
  const primaryKey = design ? design.primaryKey.map((id) => design.columns.find((c) => c.id === id)!.name) : plain.filter((c) => c.isPrimaryKey).map((c) => c.name);
  return { columns, primaryKey };
}

/** Drivers round some types, so the server writes those as text. */
function sourceOf({ dialect, capabilities }: DatabaseAdapter, schema: string, table: string, columns: SourceColumn[]): ExportSource {
  if (!capabilities.sql || dialect.id === "duckdb") return { kind: "table", schema, table };
  const list = columns.map(({ name, type, meaning }) => {
    const q = dialect.escapeIdent(name);
    const as = (sql: string) => `${sql} AS ${q}`;
    if (dialect.id === "tsql" && /money/i.test(type)) return as(`CONVERT(varchar(40), ${q}, 2)`);
    if (dialect.id === "tsql" && meaning.kind === "decimal") return as(`CONVERT(varchar(60), ${q})`);
    if (dialect.id === "tsql" && meaning.kind === "timestamptz") return as(`CONVERT(varchar(40), ${q}, 121)`);
    if (dialect.id === "postgres" && /^money$/i.test(type)) return as(`${q}::numeric`);
    if (dialect.id === "mysql" && meaning.kind === "float32") return as(`(${q} + 0e0)`);
    return q;
  });
  return { kind: "sql", sql: `SELECT ${list.join(", ")} FROM ${dialect.qualified(schema, table)}` };
}

function newType(c: SourceColumn, source: DatabaseAdapter, target: DatabaseAdapter, key: boolean, vectors: boolean): string {
  const same = source.dialect.id === target.dialect.id;
  // SQL Server fills a rowversion column by itself, so a copy holds the old values as plain bytes.
  if (same && !(c.meaning.kind === "binary" && /^(timestamp|rowversion)$/i.test(c.type))) return c.type === "any" ? "" : c.type;
  return typeFor(c.meaning, target.dialect.id, { key, vectors });
}

async function hasVectors(target: DatabaseAdapter): Promise<boolean> {
  if (target.dialect.id !== "postgres") return false;
  let found = false;
  await target.execute("SELECT 1 FROM pg_extension WHERE extname = 'vector'", (c) => void (c.type === "rows" && (found ||= c.rows.length > 0))).completion;
  return found;
}

/** What a copy would do. Reads both databases and changes neither. `sameDatabase`: source and target are one database. */
export async function planTransfer(source: DatabaseAdapter, target: DatabaseAdapter, schema: string, tables: TransferTable[], sameDatabase = false): Promise<TransferPlanTable[]> {
  if (!target.capabilities.tableDesign || !target.openSession) {
    throw new Error(target.getTableDesign ? "The target connection is read-only. You can change this in its settings." : "based cannot copy tables to this kind of database.");
  }
  const [objects, vectors] = [await target.listObjects(), await hasVectors(target)];
  const exact = target.dialect.id === "postgres";
  const same = (a: string, b: string) => a === b || (!exact && a.toLowerCase() === b.toLowerCase());
  const out: TransferPlanTable[] = [];
  for (const t of tables) {
    const found = objects.find((o) => (o.type === "table" || o.type === "view") && same(o.name, t.target) && (!schema || same(o.schema, schema)));
    const row: TransferPlanTable = { schema: t.schema, name: t.name, target: found?.name ?? t.target, exists: !!found, columns: [], error: null };
    out.push(row);
    try {
      if (!t.target.trim()) throw new Error("Give the new table a name.");
      const from = await sourceTable(source, t.schema, t.name);
      if (found) {
        if (sameDatabase && found.schema === t.schema && found.name === t.name) throw new Error("This is the same table. Give the copy another name.");
        if (found.type === "view") throw new Error("The target has a view with this name.");
        const into = await target.getTableColumns(schema, found.name);
        const { skip } = await insertTarget(target, schema, found.name);
        row.columns = from.columns.map((c) => {
          const to = into.find((x) => x.name === c.name) ?? into.find((x) => x.name.toLowerCase() === c.name.toLowerCase());
          const type = to ? fullType(to) : "";
          const note = !to ? "the target has no such column" : skip.has(to.name) ? "the target computes this column" : null;
          return { name: c.name, sourceType: c.type, target: note ? null : to!.name, type, nullable: to?.nullable ?? true, key: to?.isPrimaryKey ?? false, identity: false, note };
        });
        if (row.columns.every((c) => c.target == null)) throw new Error("The two tables have no column name in common.");
        continue;
      }
      row.columns = from.columns.map((c) => {
        const key = from.primaryKey.includes(c.name);
        const only = key && from.primaryKey.length === 1;
        const identity = c.identity && /^int/.test(c.meaning.kind) && (only || target.dialect.id === "tsql" || target.dialect.id === "postgres");
        const type = t.types?.[c.name] ?? newType(c, source, target, key, vectors);
        return { name: c.name, sourceType: c.type, target: c.name, type, nullable: c.nullable && !key, key, identity, note: source.dialect.id === target.dialect.id ? null : lossOf(c.meaning, target.dialect.id) };
      });
    } catch (err) {
      row.error = err instanceof Error ? err.message : String(err);
    }
  }
  return out;
}

function createSql(target: DatabaseAdapter, schema: string, plan: TransferPlanTable, primaryKey: string[]): string {
  const columns = plan.columns.map((c): DesignColumn => ({ id: c.name, was: null, name: c.name, type: c.type, nullable: c.nullable, default: "", identity: c.identity, computed: null }));
  const sql = designSql(null, { schema, name: plan.target, columns, primaryKey, primaryKeyName: null, indexes: [], foreignKeys: [] }, target.dialect);
  // The server's own default can be a character set that cannot hold every text.
  return target.dialect.id === "mysql" ? sql.replace(/;$/, " DEFAULT CHARSET=utf8mb4;") : sql;
}

/** Holds rows between the read and the write. A large table goes to a temporary file. */
class RowStore {
  count = 0;
  private lines: string[] = [];
  private chars = 0;
  private folder: string | null = null;
  private fd: number | null = null;

  push(rows: WireValue[][]): void {
    const line = JSON.stringify(rows);
    this.count += rows.length;
    this.lines.push(line);
    this.chars += line.length;
    if (this.chars > MEMORY_CHARS) this.flush();
  }

  private flush(): void {
    this.folder ??= mkdtempSync(join(tmpdir(), "based-copy-"));
    this.fd ??= openSync(join(this.folder, "rows"), "w");
    const bytes = Buffer.from(`${this.lines.join("\n")}\n`);
    for (let at = 0; at < bytes.length; ) at += writeSync(this.fd, bytes, at);
    this.lines = [];
    this.chars = 0;
  }

  async *read(): AsyncGenerator<WireValue[][]> {
    if (this.folder) {
      if (this.lines.length > 0) this.flush();
      for await (const line of createInterface({ input: createReadStream(join(this.folder, "rows")), crlfDelay: Infinity })) yield JSON.parse(line);
    } else {
      for (const line of this.lines) yield JSON.parse(line);
    }
  }

  dispose(): void {
    if (this.fd !== null) closeSync(this.fd);
    if (this.folder) rmSync(this.folder, { recursive: true, force: true });
    this.lines = [];
  }
}

async function run(session: QuerySession, sql: string, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new ExportCancelled();
  const errors: string[] = [];
  const exec = session.execute(sql, (c) => void (c.type === "error" && errors.push(c.message)));
  const stop = () => exec.cancel();
  signal?.addEventListener("abort", stop);
  const { status } = await exec.completion.finally(() => signal?.removeEventListener("abort", stop));
  if (signal?.aborted || status === "cancelled") throw new ExportCancelled();
  if (status !== "ok") throw new Error(errors.join("; ") || "The target refused the rows.");
}

/** Tables that others refer to come first. */
export function parentsFirst<T extends { schema: string; name: string }>(tables: T[], keys: RelationsForeignKey[]): T[] {
  const id = (schema: string, name: string) => `${schema}\n${name}`;
  const byId = new Map(tables.map((t) => [id(t.schema, t.name), t]));
  const out = new Set<T>();
  const open = new Set<T>();
  const visit = (t: T) => {
    if (out.has(t) || open.has(t)) return;
    open.add(t);
    for (const k of keys) {
      const parent = k.table === t.name && k.schema === t.schema ? byId.get(id(k.refSchema, k.refTable)) : undefined;
      if (parent) visit(parent);
    }
    out.add(t);
  };
  tables.forEach(visit);
  return [...out];
}

export interface TransferOptions {
  whenExists: WhenExists;
  sameDatabase?: boolean;
  signal?: AbortSignal;
  onProgress?: (p: TransferProgress) => void;
  onTable?: (result: TransferResult) => void;
}

/** Each table is its own transaction, so a failed table does not undo the others. */
export async function transferTables(source: DatabaseAdapter, target: DatabaseAdapter, schema: string, tables: TransferTable[], opts: TransferOptions): Promise<TransferResult[]> {
  const relations = tables.length > 1 && source.capabilities.relations ? await source.getRelations!().catch(() => null) : null;
  const results: TransferResult[] = [];
  for (const t of parentsFirst(tables, relations?.foreignKeys ?? [])) {
    const result: TransferResult = { name: t.name, target: t.target, rows: 0, outcome: "copied", error: null };
    results.push(result);
    try {
      if (opts.signal?.aborted) throw new ExportCancelled();
      const [plan] = await planTransfer(source, target, schema, [t], opts.sameDatabase);
      if (plan!.error) throw new Error(plan!.error);
      result.target = plan!.target;
      if (plan!.exists && opts.whenExists === "skip") result.outcome = "skipped";
      else result.rows = await copyTable(source, target, schema, t, plan!, opts);
    } catch (err) {
      result.outcome = err instanceof ExportCancelled ? "cancelled" : "failed";
      result.error = result.outcome === "failed" ? (err instanceof Error ? err.message : String(err)) : null;
    }
    opts.onTable?.(result);
  }
  return results;
}

async function copyTable(source: DatabaseAdapter, target: DatabaseAdapter, schema: string, t: TransferTable, plan: TransferPlanTable, opts: TransferOptions): Promise<number> {
  const { dialect } = target;
  const { signal, onProgress } = opts;
  const from = await sourceTable(source, t.schema, t.name);
  const kept = plan.columns.filter((c) => c.target != null);
  const store = new RowStore();
  let picks: number[] = [];
  const sink: Sink = {
    start: (columns) => void (picks = kept.map((c) => columns.findIndex((x) => x.name === c.name))),
    rows: (rows) => {
      store.push(rows.map((r) => picks.map((i) => r[i]!)));
      onProgress?.({ name: t.name, phase: "read", rows: store.count });
    },
  };
  try {
    await readSource(source, sourceOf(source, t.schema, t.name, from.columns), sink, Infinity, { signal });
    if (picks.includes(-1)) throw new Error("The table changed during the copy.");

    const into = plan.exists ? await insertTarget(target, schema, plan.target) : { table: dialect.qualified(schema, plan.target), skip: new Set<string>(), identity: kept.some((c) => c.identity) };
    // SQL Server allows values for the auto number only when the statement names that column.
    const autoNumber = plan.exists && into.identity ? (await target.getTableDesign!(schema, plan.target)).columns.find((c) => c.identity)?.name : kept.find((c) => c.identity)?.target;
    const identity = kept.some((c) => c.target === autoNumber);
    const script = new InsertScript({ ...into, identity }, dialect, (v, type) => transferLiteral(v, type, dialect));
    const session = target.openSession!();
    let created = false;
    try {
      await session.setMode("manual");
      if (!plan.exists) {
        await run(session, createSql(target, schema, plan, from.primaryKey), signal);
        created = true;
      } else if (opts.whenExists === "replace") await run(session, `DELETE FROM ${into.table}`, signal);

      const write = (sql: string) => (sql ? run(session, sql, signal) : Promise.resolve());
      await write(script.start(kept.map((c) => ({ name: c.target!, type: c.type }))));
      let written = 0;
      for await (const rows of store.read()) {
        for (const row of rows) {
          const sql = script.row(row);
          if (sql) {
            await write(sql);
            onProgress?.({ name: t.name, phase: "write", rows: written });
          }
          written++;
        }
      }
      await write(script.end());
      if (dialect.id === "postgres" && identity && autoNumber) {
        const literal = (s: string) => `'${s.replaceAll("'", "''")}'`;
        const column = dialect.escapeIdent(autoNumber);
        // Otherwise the next insert would use a number that a copied row already has.
        await write(`SELECT setval(s, greatest((SELECT max(${column}) FROM ${into.table}), 1)) FROM pg_get_serial_sequence(${literal(into.table)}, ${literal(autoNumber)}) AS s WHERE s IS NOT NULL AND EXISTS (SELECT 1 FROM ${into.table})`);
      }
      await session.commit();
      return written;
    } catch (err) {
      await session.rollback().catch(() => {});
      // MySQL cannot roll back a CREATE TABLE.
      if (created && dialect.id === "mysql") {
        await session.setMode("auto").catch(() => {});
        await run(session, `DROP TABLE ${into.table}`).catch(() => {});
      }
      throw err;
    } finally {
      await session.close();
    }
  } finally {
    store.dispose();
  }
}
