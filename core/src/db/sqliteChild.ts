// Traces: BASED-SQLITE-PROCESS — bun:sqlite blocks its thread and has no interrupt, so each session
// runs in its own process: the UI stays responsive, and Cancel can always stop a query.
import { Database } from "bun:sqlite";
import { RowCollector } from "./rowcap";
import { serializeRow } from "./serialize";
import { noPlan } from "./serverSession";
import type { ColumnInfo, DbCommand, QueryChunk, WireValue } from "./types";

export interface ChildStatement {
  text: string;
  /** 1-based position of `text` in the submitted script. */
  line: number;
  column: number;
  /** The line of its first word, after any comment. */
  sqlLine: number;
  keyword: string;
  /** Manual mode: open a transaction before this statement. */
  begin: boolean;
  params: Array<string | number | null>;
}

export type ChildRequest =
  | { op: "open"; path: string; readOnly: boolean; create: boolean; foreignKeys: boolean }
  | { op: "query"; sql: string; params: Array<string | number | null>; full?: boolean }
  | { op: "commands"; commands: DbCommand[] }
  | { op: "run"; statements: ChildStatement[]; rowCap: number; plan: boolean; stats: boolean; full: boolean; estimate: boolean }
  | { op: "exec"; sql: string };

export type ParentMessage = { id: number; request: ChildRequest } | { cancel: true } | { close: true };

export interface QueryResult {
  names: string[];
  rows: WireValue[][];
}

/** `done` ends a request; before it come any number of `chunk` and `inTransaction` messages. */
export type ChildMessage =
  | { id: number; chunk: QueryChunk }
  | { id: number; inTransaction: boolean }
  | { id: number; done: true; inTransaction: boolean; result?: unknown; error?: string };

const SLICE_MS = 30;
const DML = new Set(["INSERT", "UPDATE", "DELETE", "REPLACE", "WITH"]);

let db: Database | null = null;
let cancelled = false;

/** Whole numbers arrive as bigint; one that a JS number cannot hold stays exact as text. */
function wire(row: unknown[], full = false): WireValue[] {
  return serializeRow(
    row.map((v) => (typeof v === "bigint" && v >= Number.MIN_SAFE_INTEGER && v <= Number.MAX_SAFE_INTEGER ? Number(v) : v)),
    full,
  );
}

function message(err: unknown): string {
  const e = err as { code?: string; message?: string };
  if (e.code?.startsWith("SQLITE_BUSY")) return "The database is locked. Another tab or program holds a transaction on this file.";
  return e.message ?? String(err);
}

/** A subquery numbers repeated names ("id", "id:1"); this takes the numbers off again. */
export function originalNames(numbered: string[]): string[] {
  const seen = new Set<string>();
  return numbered.map((name) => {
    const base = name.replace(/:\d+$/, "");
    const original = base !== name && seen.has(base) ? base : name;
    seen.add(original);
    return original;
  });
}

function storageClass(v: unknown): string {
  if (typeof v === "bigint") return "integer";
  if (typeof v === "number") return "real";
  if (typeof v === "string") return "text";
  return v == null ? "" : "blob";
}

async function runStatement(stmt: ChildStatement, rowCap: number, full: boolean, emit: (chunk: QueryChunk) => void): Promise<number> {
  const raw = db!.prepare(stmt.text);
  let active = raw;
  try {
    const names = raw.columnNames;
    if (names.length === 0) {
      const { changes } = raw.run(...stmt.params);
      if (DML.has(stmt.keyword)) emit({ type: "message", text: `(${changes} row${changes === 1 ? "" : "s"} affected)` });
      return changes;
    }

    if (stmt.keyword !== "SELECT" && stmt.keyword !== "WITH" && stmt.keyword !== "VALUES") {
      const rows = (raw.values(...stmt.params) ?? []) as unknown[][];
      emit({ type: "resultset", columns: names.map((name) => ({ name, type: "" })) });
      const collector = new RowCollector((batch) => emit({ type: "rows", rows: batch }), rowCap);
      for (const row of rows) collector.push(wire(row, full));
      emit({ type: "resultsetEnd", ...collector.finish() });
      return rows.length;
    }

    // bun:sqlite returns rows as objects, so repeated column names would overwrite each other. The
    // types come from here too, because a read of them on the running statement restarts it.
    let keys = names;
    let declared: Array<string | null> = [];
    try {
      const probe = db!.prepare(`SELECT * FROM (${stmt.text}\n) LIMIT 0`);
      probe.values(...stmt.params);
      declared = (probe as unknown as { declaredTypes: Array<string | null> }).declaredTypes;
      // Some Bun versions give a repeated name once, and others give it each time.
      if (probe.columnNames.length !== new Set(names).size) {
        keys = probe.columnNames;
        active = db!.prepare(`SELECT * FROM (${stmt.text}\n)`);
      }
      probe.finalize();
    } catch {
      // WITH … INSERT … RETURNING cannot be a subquery
    }
    const shown = active === raw ? names : originalNames(keys);

    const rows = (active as unknown as { iterate(...params: unknown[]): IterableIterator<Record<string, unknown>> }).iterate(...stmt.params);
    let next = rows.next();
    const columns = shown.map((name, i): ColumnInfo => ({
      name,
      type: (declared[i] ?? (next.done ? "" : storageClass(next.value[keys[i]!]))).toLowerCase(),
    }));
    emit({ type: "resultset", columns });
    const collector = new RowCollector((batch) => emit({ type: "rows", rows: batch }), rowCap);
    let sliceStart = performance.now();
    for (let n = 1; !next.done; n++, next = rows.next()) {
      const row = next.value;
      collector.push(n > rowCap ? [] : wire(keys.map((k) => row[k]), full));
      if (n % 512 === 0 && performance.now() - sliceStart > SLICE_MS) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (cancelled) break;
        sliceStart = performance.now();
      }
    }
    const end = collector.finish();
    emit({ type: "resultsetEnd", ...end });
    return end.rowCount;
  } finally {
    if (active !== raw) active.finalize();
    raw.finalize();
  }
}

interface PlanNode {
  operator_type: string;
  extra_info: Record<string, unknown>;
  children: PlanNode[];
}

/** EXPLAIN QUERY PLAN rows as the operator tree that the plan view already draws, under one root. */
export function planTree(rows: Array<{ id: number; parent: number; detail: string }>): PlanNode[] {
  const roots: PlanNode[] = [];
  const byId = new Map<number, PlanNode>();
  for (const { id, parent, detail } of rows) {
    const access = /^(SCAN|SEARCH) (\S+)(?: (.*))?$/.exec(detail);
    const node: PlanNode = {
      operator_type: access ? access[1]! : detail,
      extra_info: access ? { Table: access[2], Type: detail.slice(access[1]!.length + 1), ...(access[3] ? { Condition: access[3] } : {}) } : {},
      children: [],
    };
    byId.set(id, node);
    (byId.get(parent)?.children ?? roots).push(node);
  }
  return roots.length > 1 ? [{ operator_type: "QUERY", extra_info: {}, children: roots }] : roots;
}

function explain(sql: string, params: ChildStatement["params"]): PlanNode[] {
  const prefix = "EXPLAIN QUERY PLAN ";
  try {
    const stmt = db!.prepare(prefix + sql);
    const rows = stmt.all(...params) as Array<{ id: bigint; parent: bigint; detail: string }>;
    stmt.finalize(); // an open plan of a DELETE blocks the next COMMIT
    return planTree(rows.map((r) => ({ id: Number(r.id), parent: Number(r.parent), detail: r.detail })));
  } catch (err) {
    const at = (err as { byteOffset?: number }).byteOffset ?? -1;
    throw Object.assign(new Error(message(err)), { byteOffset: at < 0 ? -1 : Math.max(0, at - prefix.length) });
  }
}

async function run(request: Extract<ChildRequest, { op: "run" }>, id: number): Promise<{ failed: boolean }> {
  const { statements, rowCap, plan, stats, full, estimate } = request;
  const emit = (chunk: QueryChunk) => send({ id, chunk });
  for (const [i, stmt] of statements.entries()) {
    if (cancelled) break;
    const started = performance.now();
    try {
      const explainable = DML.has(stmt.keyword) || stmt.keyword === "SELECT" || stmt.keyword === "VALUES";
      if (estimate) {
        if (!explainable) emit(noPlan(i, statements.length, stmt.keyword));
        else {
          const tree = explain(stmt.text, stmt.params);
          emit(tree.length > 0 ? { type: "plan", format: "duckdb-json", json: JSON.stringify(tree), estimated: true } : noPlan(i, statements.length, stmt.keyword));
        }
        continue;
      }
      if (stmt.begin && !db!.inTransaction) db!.exec("BEGIN");
      send({ id, inTransaction: db!.inTransaction });
      if (plan && explainable) {
        const tree = explain(stmt.text, stmt.params);
        if (tree.length > 0) emit({ type: "plan", format: "duckdb-json", json: JSON.stringify(tree) });
      }
      const rows = await runStatement(stmt, rowCap, full, emit);
      if (stats) emit({ type: "message", text: `Statement ${i + 1}: ${(performance.now() - started).toFixed(1)} ms, ${rows} row${rows === 1 ? "" : "s"}` });
    } catch (err) {
      const offset = (err as { byteOffset?: number }).byteOffset ?? -1;
      const before = offset >= 0 ? Buffer.from(stmt.text).subarray(0, offset).toString().split("\n") : null;
      emit({
        type: "error",
        message: message(err),
        textLine: before ? stmt.line + before.length - 1 : stmt.sqlLine,
        textColumn: before ? before.at(-1)!.length + (before.length === 1 ? stmt.column : 1) : undefined,
        ...(statements.length > 1 ? { statement: i + 1, statementCount: statements.length } : {}),
      });
      return { failed: true };
    }
  }
  return { failed: false };
}

function runCommands(commands: DbCommand[]): number[] {
  db!.exec("BEGIN IMMEDIATE");
  try {
    const affected = commands.map((cmd) => {
      const params = (cmd.params ?? []).map((p) => {
        if (p.value !== null && typeof p.value === "object") throw new Error(`Cannot bind binary/complex value for parameter ${p.name}`);
        return typeof p.value === "boolean" ? Number(p.value) : p.value;
      });
      const stmt = db!.prepare(cmd.sql);
      const { changes } = stmt.run(...params);
      stmt.finalize();
      // A NULL key matches nothing, so an edit could otherwise do nothing and still look saved.
      if (changes === 0 && /^(UPDATE|DELETE)/.test(cmd.sql)) {
        throw new Error("A row to change was not found, so nothing was saved. Refresh the table and try again.");
      }
      return changes;
    });
    db!.exec("COMMIT");
    return affected;
  } catch (err) {
    if (db!.inTransaction) db!.exec("ROLLBACK");
    throw err;
  }
}

async function handle(request: ChildRequest, id: number): Promise<unknown> {
  switch (request.op) {
    case "open": {
      db = new Database(request.path, {
        ...(request.readOnly ? { readonly: true } : { readwrite: true, create: request.create }),
        safeIntegers: true,
      });
      db.exec("PRAGMA busy_timeout = 5000");
      db.exec(`PRAGMA foreign_keys = ${request.foreignKeys ? "ON" : "OFF"}`);
      // SQLite reads the header only on first use, so a file that is no database fails here.
      return (db.prepare("SELECT sqlite_version(), count(*) FROM sqlite_master").values()[0] as unknown[])[0];
    }
    case "query": {
      const stmt = db!.prepare(request.sql);
      try {
        const rows = (stmt.values(...request.params) ?? []) as unknown[][];
        return { names: stmt.columnNames, rows: rows.map((row) => wire(row, request.full)) } satisfies QueryResult;
      } finally {
        stmt.finalize();
      }
    }
    case "commands":
      return runCommands(request.commands);
    case "run":
      return run(request, id);
    case "exec":
      db!.exec(request.sql);
      return null;
  }
}

function send(msg: ChildMessage): void {
  process.send!(msg);
}

if (process.send && import.meta.main) {
  let queue = Promise.resolve();
  process.on("message", (msg: ParentMessage) => {
    if ("cancel" in msg) {
      cancelled = true;
      return;
    }
    queue = queue.then(async () => {
      if ("close" in msg) {
        if (db?.inTransaction) db.exec("ROLLBACK");
        db?.close();
        process.exit(0);
      }
      cancelled = false;
      try {
        const result = await handle(msg.request, msg.id);
        send({ id: msg.id, done: true, inTransaction: !!db?.inTransaction, result });
      } catch (err) {
        send({ id: msg.id, done: true, inTransaction: !!db?.inTransaction, error: message(err) });
      }
    });
  });
  process.on("disconnect", () => process.exit(0));
}
