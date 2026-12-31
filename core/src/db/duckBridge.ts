// Traces: BASED-LANCE-SQL, BASED-FAISS-ENGINE
// SQL through an embedded DuckDB. `@duckdb/node-api` is dynamic-imported here and nowhere else (BASED-LAZY-ENGINES).
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BoundSql, createBinder, firstKeyword, type ParamValue, splitStatements, type Statement } from "@based/sql";
import { duckErrorPosition } from "./errorLine";
import { RowCollector } from "./rowcap";
import { noPlan } from "./serverSession";
import { serializeLanceValue } from "./lanceSerialize";
import { serializeValue } from "./serialize";
import { duckStatsMessage, extractDuckPlanTree, type DuckProfileNode } from "./duckProfile";
import type { ColumnInfo, ExecuteOptions, QueryChunk, QueryExecution, WireValue } from "./types";

const EXPLAINABLE = new Set(["SELECT", "WITH", "VALUES", "TABLE", "FROM"]);

type DuckDbModule = typeof import("@duckdb/node-api");
type DuckDBInstance = InstanceType<DuckDbModule["DuckDBInstance"]>;
export type DuckDBConnection = Awaited<ReturnType<DuckDBInstance["connect"]>>;

/** DuckDB/extension bootstrap failed (napi load, INSTALL/LOAD, ATTACH). The message is user-facing. */
export class DuckSetupError extends Error {}

export function errMessage(err: unknown): string {
  if (!err) return "Unknown error";
  const e = err as { message?: string };
  return e.message ?? String(err);
}

export function sqlStringLiteral(s: string): string {
  return `'${s.replaceAll("'", "''")}'`;
}

export abstract class DuckBridge {
  private init: Promise<{ duckdb: DuckDbModule; instance: DuckDBInstance; internal: DuckDBConnection }> | null = null;
  private closed = false;

  constructor(private readonly rowCap: number) {}

  /** Make the engine's tables visible. Runs once for each DuckDB instance. */
  protected abstract setup(internal: DuckDBConnection): Promise<void>;
  /** Session state that every new connection needs. */
  protected readonly sessionSql: string | null = null;

  /** Boot DuckDB and run setup(). Memoized so concurrent first-runs share one boot; a
   *  failed boot is NOT cached (the user may fix their network and retry). */
  private ensureInit(): Promise<{ duckdb: DuckDbModule; instance: DuckDBInstance; internal: DuckDBConnection }> {
    if (this.closed) return Promise.reject(new DuckSetupError("This connection has been closed."));
    if (this.init) return this.init;
    this.init = (async () => {
      const duckdb = await import("@duckdb/node-api");
      // In the bundled shell, @duckdb/node-api is CJS: if its first load threw (e.g. the native
      // binding's LoadLibrary failed), a retry gets the cached, partially-initialized exports back
      // instead of a rethrow — an empty namespace that would surface as the baffling "undefined is
      // not an object (evaluating 'duckdb.DuckDBInstance.create')". Name the real problem instead.
      if (typeof duckdb.DuckDBInstance?.create !== "function") {
        throw new DuckSetupError(
          "DuckDB failed to initialize — its native binding did not load (the original error was reported on the first attempt this session). Restart the app and retry.",
        );
      }
      const instance = await duckdb.DuckDBInstance.create(":memory:");
      const internal = await instance.connect();
      try {
        await this.setup(internal);
        return { duckdb, instance, internal };
      } catch (err) {
        try {
          internal.closeSync();
        } catch {
          // best-effort
        }
        try {
          instance.closeSync();
        } catch {
          // best-effort
        }
        throw err instanceof DuckSetupError ? err : new DuckSetupError(errMessage(err));
      }
    })();
    // Un-memoize failures so the next run retries the boot.
    this.init.catch(() => {
      this.init = null;
    });
    return this.init;
  }

  /** Force the boot (used by the LSP server so its first completion sees the attached catalog). */
  async ensureReady(): Promise<void> {
    await this.ensureInit();
  }

  private async newConnection(): Promise<DuckDBConnection> {
    const { instance } = await this.ensureInit();
    const conn = await instance.connect();
    if (this.sessionSql) await conn.run(this.sessionSql);
    return conn;
  }

  /** Monotonic id so concurrent capture runs (same pid) never collide on a profile file name. */
  private static profileSeq = 0;
  private static nextProfileId(): number {
    return ++DuckBridge.profileSeq;
  }

  /** Turn on DuckDB JSON profiling to `path` for this connection. The next queries' actual runtime
   *  profile (operator tree + timing/cardinality) is written to the file as each one completes. */
  private async enableProfiling(conn: DuckDBConnection, path: string): Promise<void> {
    await conn.run("SET enable_profiling='json'");
    await conn.run("SET profiling_mode='standard'");
    // DuckDB paths use forward slashes even on Windows; the literal is single-quote escaped.
    await conn.run(`SET profiling_output=${sqlStringLiteral(path.split("\\").join("/"))}`);
  }

  /** Read the just-flushed profile for the statement that completed and emit the requested capture
   *  chunks: the operator tree as a `plan` chunk (Execution Plan graph) and/or a client-statistics
   *  summary as a `message` chunk (Output pane). Silently no-ops if the file is missing or unparseable. */
  private emitProfile(path: string, onChunk: (chunk: QueryChunk) => void, opts: ExecuteOptions): void {
    let profile: DuckProfileNode;
    try {
      profile = JSON.parse(readFileSync(path, "utf8")) as DuckProfileNode;
    } catch {
      return; // no profile flushed (a metadata-only query like count(*) has no pipeline) — skip
    }
    if (opts.capturePlan) {
      const json = extractDuckPlanTree(profile);
      if (json) onChunk({ type: "plan", format: "duckdb-json", json });
    }
    if (opts.captureStats) onChunk({ type: "message", text: duckStatsMessage(profile) });
  }

  /** Internal catalog/autocomplete queries for the LSP server. Values are raw DuckDBValues except
   *  bigints, which are coerced to Number (catalog counts/offsets are always in safe range). */
  async runInternal(sql: string, params?: unknown[]): Promise<{ columns: string[]; rows: unknown[][] }> {
    const { internal } = await this.ensureInit();
    const reader = await internal.runAndReadAll(sql, params as never);
    const rows = reader.getRows().map((row) => row.map((v) => (typeof v === "bigint" ? Number(v) : v)));
    return { columns: reader.columnNames(), rows };
  }

  /** A small result with exact values, for the adapter's own queries. */
  async read(sql: string, params: Array<string | number | bigint> = []): Promise<{ columns: ColumnInfo[]; rows: WireValue[][] }> {
    const { duckdb, internal } = await this.ensureInit();
    const reader = await internal.runAndReadAll(sql, params);
    const { columns, isVector } = this.columnShape(reader.columnNames(), reader.columnTypes());
    return { columns, rows: reader.getRows().map((row) => row.map((v, c) => duckToWire(duckdb, v, isVector[c] ?? false))) };
  }

  // Streams a query through the standard QueryChunk contract (mirrors MssqlAdapter.execute). Each
  // call gets its own DuckDB connection so interrupt() only ever aborts this query.
  execute(sqlText: string, onChunk: (chunk: QueryChunk) => void, opts: ExecuteOptions = {}): QueryExecution {
    let cancelled = false;
    let errored = false;
    let statementCount: number | undefined;
    let conn: DuckDBConnection | null = null;
    const start = performance.now();
    // Capture path (Execution Plan / Client Statistics): DuckDB profiles the *real* run to a JSON
    // file, so results still stream from one execution. The file lives per-execute() call; profiling
    // settings die with this call's connection (closed below), so there's no leak to guard against
    // (unlike MSSQL's pooled-connection SET STATISTICS path).
    const capture = !!(opts.capturePlan || opts.captureStats);
    const profilePath = capture ? join(tmpdir(), `based-duckprofile-${process.pid}-${DuckBridge.nextProfileId()}.json`) : null;

    const completion = (async () => {
      try {
        const { duckdb } = await this.ensureInit();
        conn = await this.newConnection();
        if (profilePath) await this.enableProfiling(conn, profilePath);
        const starts = splitStatements(sqlText, "duckdb");
        const bind = createBinder("duckdb", opts.params);
        const bound = starts.map((s) => bind(s.text));
        if (opts.estimate) {
          statementCount = starts.length;
          errored = !(await this.estimate(conn, starts, bound, onChunk));
        } else {
          let script = "";
          let at = 0;
          for (const [i, s] of starts.entries()) {
            script += sqlText.slice(at, s.start) + bound[i]!.text;
            at = s.start + s.text.length;
          }
          const extracted = await conn.extractStatements(script + sqlText.slice(at));
          statementCount = extracted.count;
          const startOf = (i: number) => (starts.length === extracted.count ? starts[i] : undefined);
          for (let i = 0; i < extracted.count; i++) {
            if (cancelled) break;
            const ok = await this.runStatement(duckdb, extracted, i, onChunk, opts, () => cancelled, profilePath, startOf(i), bound[i]?.values.map((v) => v.value));
            if (!ok) {
              errored = true;
              break; // DuckDB has no per-statement error recovery within one script; stop like a failed batch.
            }
          }
        }
      } catch (err) {
        if (!cancelled) {
          errored = true;
          const message = errMessage(err);
          const pos = duckErrorPosition(message);
          onChunk({ type: "error", message, textLine: pos?.line, textColumn: pos?.column ?? undefined });
        }
      } finally {
        try {
          conn?.closeSync();
        } catch {
          // best-effort
        }
        if (profilePath) {
          try {
            rmSync(profilePath, { force: true });
          } catch {
            // best-effort — a leftover temp profile is harmless
          }
        }
      }
      const durationMs = Math.round(performance.now() - start);
      const status = cancelled ? "cancelled" : errored ? "error" : "ok";
      if (cancelled) onChunk({ type: "cancelled" });
      onChunk({ type: "done", durationMs, status, statementCount });
      return { status, durationMs } as const;
    })();

    return {
      cancel: () => {
        cancelled = true;
        try {
          conn?.interrupt();
        } catch {
          // connection may already be closed
        }
      },
      completion,
    };
  }

  // Traces: BASED-ESTIMATED-PLAN
  private async estimate(conn: DuckDBConnection, statements: Statement[], bound: BoundSql[], onChunk: (chunk: QueryChunk) => void): Promise<boolean> {
    for (const [i, stmt] of statements.entries()) {
      const keyword = firstKeyword(stmt.text, "duckdb") ?? "";
      if (!EXPLAINABLE.has(keyword)) {
        onChunk(noPlan(i, statements.length, keyword));
        continue;
      }
      try {
        const rows = (await conn.runAndReadAll(`EXPLAIN (FORMAT JSON) ${bound[i]!.text}`, bound[i]!.values.map((v) => v.value))).getRows();
        const json = extractDuckPlanTree({ children: JSON.parse(String(rows[0]![1])) as DuckProfileNode[] });
        if (json) onChunk({ type: "plan", format: "duckdb-json", json, estimated: true });
      } catch (err) {
        const message = errMessage(err);
        onChunk({ type: "error", message, textLine: stmt.line + (duckErrorPosition(message)?.line ?? 1) - 1 });
        return false;
      }
    }
    return true;
  }

  /** Result-shape metadata shared by the streaming and capture paths: display columns plus a
   *  per-column "is a fixed-size vector" flag (drives the {$:"vec"} wire summary). */
  private columnShape(names: string[], types: unknown[]): { columns: ColumnInfo[]; isVector: boolean[] } {
    const isVector = types.map((t) => /^(FLOAT|DOUBLE)\[\d+\]$/i.test(String(t)));
    const columns: ColumnInfo[] = names.map((name, i) => ({ name: name || `(col ${i + 1})`, type: String(types[i] ?? "") }));
    return { columns, isVector };
  }

  /** Run one extracted statement, streaming its result set. Returns false on error (already emitted).
   *  Capture runs (`profilePath` set) take the materialized path instead — see runCaptured. */
  private async runStatement(
    duckdb: DuckDbModule,
    extracted: Awaited<ReturnType<DuckDBConnection["extractStatements"]>>,
    index: number,
    onChunk: (chunk: QueryChunk) => void,
    opts: ExecuteOptions,
    isCancelled: () => boolean,
    profilePath: string | null,
    start?: { line: number; offset: number },
    params: ParamValue[] = [],
  ): Promise<boolean> {
    try {
      const prepared = await extracted.prepare(index);
      if (params.length > 0) prepared.bind(params);
      if (profilePath) return await this.runCaptured(duckdb, prepared, onChunk, opts, isCancelled, profilePath);
      const result = await prepared.stream();
      const names = result.columnNames();
      if (names.length === 0) return true; // statements with no result shape (SET etc.)
      const { columns, isVector } = this.columnShape(names, result.columnTypes());
      onChunk({ type: "resultset", columns });
      const cap = opts.rowCap ?? this.rowCap;
      const collector = new RowCollector((rows) => onChunk({ type: "rows", rows }), cap);
      let seen = 0;
      for (;;) {
        if (isCancelled()) break;
        const chunk = await result.fetchChunk();
        if (!chunk || chunk.rowCount === 0) break;
        for (const row of chunk.getRows()) {
          seen++;
          collector.push(row.map((v, c) => duckToWire(duckdb, v, isVector[c] ?? false, opts.fullValues)));
        }
        // Unlike MSSQL (which keeps counting the true total), stop scanning once past the cap:
        // there is no server to drain, and a Lance scan can be arbitrarily large.
        if (seen > cap) break;
      }
      const { rowCount, truncated } = collector.finish();
      onChunk({ type: "resultsetEnd", rowCount, truncated });
      const changed = result.rowsChanged;
      if (changed > 0) onChunk({ type: "message", text: `(${changed} row${changed === 1 ? "" : "s"} affected)` });
      return true;
    } catch (err) {
      if (!isCancelled()) {
        const message = errMessage(err);
        const pos = duckErrorPosition(message);
        // Binder carets come out shifted right by the statement's offset in the script.
        const shifted = pos?.column != null && start ? pos.column - start.offset : null;
        const column = shifted != null && shifted >= 1 ? shifted : null;
        // Traces: BASED-QUERY-ERROR-LINE — DuckDB's LINE n counts script lines; without one, mark the statement's first line.
        onChunk({
          type: "error",
          message,
          textLine: pos?.line ?? start?.line,
          textColumn: column ?? undefined,
          statement: index + 1,
          statementCount: extracted.count,
        });
      }
      return false;
    }
  }

  /** Capture path (Execution Plan / Client Statistics on). DuckDB only flushes profiling_output for a
   *  fully-executed query, and the streamed reader never finalizes a non-blocking plan (e.g. a bare
   *  scan) — so a capture run materializes via runAndReadAll, which reliably executes the whole
   *  pipeline and writes the profile. Rows are still capped for display. A metadata-only query
   *  (e.g. `count(*)`) executes no pipeline and writes no profile; emitProfile then no-ops. */
  private async runCaptured(
    duckdb: DuckDbModule,
    prepared: Awaited<ReturnType<Awaited<ReturnType<DuckDBConnection["extractStatements"]>>["prepare"]>>,
    onChunk: (chunk: QueryChunk) => void,
    opts: ExecuteOptions,
    isCancelled: () => boolean,
    profilePath: string,
  ): Promise<boolean> {
    const reader = await prepared.runAndReadAll();
    if (isCancelled()) return true;
    const names = reader.columnNames();
    if (names.length === 0) return true;
    const { columns, isVector } = this.columnShape(names, reader.columnTypes());
    onChunk({ type: "resultset", columns });
    const cap = opts.rowCap ?? this.rowCap;
    const allRows = reader.getRows();
    const truncated = allRows.length > cap;
    const wireRows = allRows
      .slice(0, cap)
      .map((row) => row.map((v, c) => duckToWire(duckdb, v, isVector[c] ?? false)));
    if (wireRows.length > 0) onChunk({ type: "rows", rows: wireRows });
    onChunk({ type: "resultsetEnd", rowCount: wireRows.length, truncated });
    const changed = reader.rowsChanged;
    if (changed > 0) onChunk({ type: "message", text: `(${changed} row${changed === 1 ? "" : "s"} affected)` });
    // The whole query executed (materialized), so the profile is valid even when the display is
    // truncated — emit it unless the run was cancelled.
    if (!isCancelled()) this.emitProfile(profilePath, onChunk, opts);
    return true;
  }

  async close(): Promise<void> {
    this.closed = true;
    const pending = this.init;
    this.init = null;
    if (!pending) return;
    try {
      const { instance, internal } = await pending;
      try {
        internal.closeSync();
      } catch {
        // best-effort
      }
      try {
        instance.closeSync();
      } catch {
        // best-effort
      }
    } catch {
      // boot failed — nothing to close
    }
  }
}

/** Map a DuckDBValue to the JSON-safe wire form. Vector columns (fixed-size FLOAT/DOUBLE arrays —
 *  how the lance extension surfaces Lance vectors) reuse the {$:"vec"} summary so the grid renders
 *  them exactly like browse/search results (BASED-LANCE-WIRE). */
export function duckToWire(duckdb: DuckDbModule, v: unknown, isVectorCol: boolean, full = false): WireValue {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
  if (v instanceof duckdb.DuckDBArrayValue || v instanceof duckdb.DuckDBListValue) {
    return serializeLanceValue(v.items, isVectorCol, full);
  }
  if (v instanceof duckdb.DuckDBBlobValue) return serializeValue(v.bytes, full);
  if (v instanceof duckdb.DuckDBStructValue || v instanceof duckdb.DuckDBMapValue) {
    try {
      return String(v);
    } catch {
      return "[unrenderable]";
    }
  }
  // Timestamp/date/time/decimal/interval/uuid values all carry a faithful toString; scalars pass through.
  return serializeValue(v);
}
