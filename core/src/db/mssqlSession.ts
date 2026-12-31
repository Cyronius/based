// Traces: BASED-TAB-SESSION, BASED-TAB-TRANSACTION, BASED-QUERY-STREAM
import sql from "mssql";
import { type BoundSql, createBinder, isReadOnly, type ParamValue, splitBatches } from "@based/sql";
import { skipsWrap, wrapBatch } from "./planWrap";
import { RowCollector } from "./rowcap";
import { formatSqlDate, serializeValue } from "./serialize";
import type { ColumnInfo, ExecuteOptions, QueryChunk, QueryExecution, QuerySession, TransactionMode, TransactionState, WireValue } from "./types";

/** SQL Server names the extra result set SET STATISTICS XML ON emits with this exact literal —
 *  stable across every server version and Azure SQL. Single column, one nvarchar(max) XML row. */
const SHOWPLAN_COLUMN = "Microsoft SQL Server 2005 XML Showplan";

const IDLE_PING_AGE_MS = 60_000;
/** An idle session keeps an Azure SQL serverless database awake, which costs money. */
const IDLE_CLOSE_MS = 30 * 60_000;

/** The parts of a tedious connection this file reads. `inTransaction` follows the server's own
 *  begin/commit/rollback messages, so it also sees a BEGIN TRAN typed in the editor. */
export interface TdsConnection {
  inTransaction: boolean;
  closed: boolean;
  hasError?: boolean;
  close(): void;
}

export interface PinnedConnection {
  conn: TdsConnection;
  /** What sql.Request needs from a parent: it always hands out the same connection. */
  parent: sql.ConnectionPool;
  release(): Promise<void>;
}

export async function pin(pool: sql.ConnectionPool, release: (conn: TdsConnection) => Promise<void>): Promise<PinnedConnection> {
  const raw = pool as unknown as { acquire(requester: unknown): Promise<TdsConnection>; config: unknown; collation: unknown };
  const conn = await raw.acquire({});
  const parent = {
    connected: true,
    config: raw.config,
    collation: raw.collation,
    acquire: (_requester: unknown, cb: (err: null, conn: TdsConnection, config: unknown) => void) => cb(null, conn, raw.config),
    release: () => {},
  } as unknown as sql.ConnectionPool;
  return { conn, parent, release: () => release(conn) };
}

export function giveBack(pool: sql.ConnectionPool, conn: TdsConnection): void {
  (pool as unknown as { release(conn: TdsConnection): void }).release(conn);
}

export function isDead(conn: TdsConnection): boolean {
  return conn.closed || !!conn.hasError;
}

export function errMessage(err: unknown): string {
  if (!err) return "Unknown error";
  const e = err as { message?: string; originalError?: { message?: string } };
  const outer = e.message ?? String(err);
  const inner = e.originalError?.message;
  return inner && !outer.includes(inner) ? `${outer} — ${inner}` : outer;
}

function typeName(col: unknown): string {
  const t = (col as { type?: { declaration?: { type?: string }; name?: string } | string })?.type;
  if (typeof t === "string") return t.toLowerCase();
  return String(t?.declaration?.type ?? t?.name ?? "").toLowerCase();
}

/** A value for a file: the driver keeps the digits after the milliseconds apart, and a
 *  datetimeoffset without its offset would name another moment. */
export function mssqlValue(v: unknown, type: string, full = false): WireValue {
  if (!full || !(v instanceof Date)) return serializeValue(v, full);
  const rest = Math.round(((v as { nanosecondsDelta?: number }).nanosecondsDelta ?? 0) * 1e7);
  const digits = rest > 0 ? String(rest).padStart(4, "0") : "";
  if (type === "datetimeoffset") return `${v.toISOString().replace("T", " ").slice(0, -1)}${digits} +00:00`;
  return formatSqlDate(v) + digits;
}

function bindInput(request: sql.Request, name: string, value: ParamValue): void {
  if (typeof value !== "number") request.input(name, value !== null && value.length <= 4000 ? sql.NVarChar(4000) : sql.NVarChar(sql.MAX), value);
  else if (!Number.isInteger(value)) request.input(name, sql.Decimal(...decimalSize(value)), value);
  else request.input(name, Math.abs(value) < 2 ** 31 ? sql.Int : sql.BigInt, value);
}

/** Precision and scale of a number with at most 15 digits. */
function decimalSize(value: number): [precision: number, scale: number] {
  const [whole = "", part = ""] = String(Math.abs(value)).split(".");
  return [Math.max(1, whole.length + part.length), part.length];
}

function declare(values: BoundSql["values"]): string {
  const one = ({ name, value }: BoundSql["values"][number]) => {
    if (value === null) return `@${name} nvarchar(max) = NULL`;
    if (typeof value === "string") return `@${name} nvarchar(max) = N'${value.replace(/'/g, "''")}'`;
    const type = Number.isInteger(value) ? (Math.abs(value) < 2 ** 31 ? "int" : "bigint") : `decimal(${decimalSize(value).join(", ")})`;
    return `@${name} ${type} = ${value}`;
  };
  return `DECLARE ${values.map(one).join(", ")}; `;
}

/** Run every GO batch of a text on the one connection that `open` returns. `settle` runs after the
 *  last batch and reports the state the connection is left in. */
export function runBatches(
  sqlText: string,
  onChunk: (chunk: QueryChunk) => void,
  opts: ExecuteOptions & { rowCap: number },
  open: () => Promise<PinnedConnection>,
  settle: (pinned: PinnedConnection | null, errored: boolean) => Promise<{ transaction?: TransactionState; error?: string }>,
): QueryExecution {
  const batches = splitBatches(sqlText);
  const bind = createBinder("tsql", opts.params);
  let cancelled = false;
  let errored = false;
  let currentRequest: sql.Request | null = null;
  const start = performance.now();

  const completion = (async () => {
    let pinned: PinnedConnection | null = null;
    try {
      pinned = await open();
      if (opts.estimate) await new sql.Request(pinned.parent).batch("SET SHOWPLAN_XML ON");
      for (const [i, batch] of batches.entries()) {
        if (cancelled || isDead(pinned.conn)) break;
        const batchNo = batches.length > 1 ? i + 1 : undefined;
        const res = await runBatch(pinned.parent, { ...batch, bound: bind(batch.text) }, batchNo, onChunk, (req) => (currentRequest = req), opts);
        if (res.errored) errored = true;
        if (res.cancelled) cancelled = true;
      }
    } catch (err) {
      errored = true;
      onChunk({ type: "error", message: errMessage(err) });
    }
    // A connection that kept this option would show plans and run nothing, so it must not live on.
    if (opts.estimate && pinned && !isDead(pinned.conn)) {
      await new sql.Request(pinned.parent).batch("SET SHOWPLAN_XML OFF").catch(() => pinned!.conn.close());
    }
    const { transaction, error } = await settle(pinned, errored).catch((err) => ({ transaction: undefined, error: errMessage(err) }));
    if (error) {
      errored = true;
      onChunk({ type: "error", message: error });
    }
    const durationMs = Math.round(performance.now() - start);
    const status = cancelled ? "cancelled" : errored ? "error" : "ok";
    if (cancelled) onChunk({ type: "cancelled" });
    onChunk({ type: "done", durationMs, status, statementCount: batches.length, transaction });
    return { status, durationMs } as const;
  })();

  return {
    cancel: () => {
      cancelled = true;
      try {
        currentRequest?.cancel();
      } catch {
        // request may already be complete
      }
    },
    completion,
  };
}

function runBatch(
  parent: sql.ConnectionPool,
  batch: { text: string; startLine: number; bound: BoundSql },
  batchNo: number | undefined,
  onChunk: (chunk: QueryChunk) => void,
  setRequest: (req: sql.Request) => void,
  opts: ExecuteOptions & { rowCap: number },
): Promise<{ errored: boolean; cancelled: boolean }> {
  return new Promise((resolve) => {
    const request = new sql.Request(parent);
    request.stream = true;
    (request as unknown as Record<string, unknown>).arrayRowMode = true;
    setRequest(request);
    let collector: RowCollector | null = null;
    let types: string[] = [];
    let planRows: string[] | null = null; // non-null while the current recordset is a showplan resultset
    let errored = false;
    let wasCancelled = false;

    const endResultSet = () => {
      if (planRows) {
        onChunk({ type: "plan", format: "showplan-xml", xml: planRows.join(""), estimated: opts.estimate });
        planRows = null;
        return;
      }
      if (!collector) return;
      const { rowCount, truncated } = collector.finish();
      onChunk({ type: "resultsetEnd", rowCount, truncated });
      collector = null;
    };

    request.on("recordset", (cols: unknown) => {
      endResultSet();
      const arr = (Array.isArray(cols) ? cols : Object.values(cols as object)) as Array<{ name?: string }>;
      if (arr.length === 1 && arr[0]?.name === SHOWPLAN_COLUMN) {
        planRows = [];
        return; // swallowed — never shown as a "Results N" grid tab
      }
      const columns: ColumnInfo[] = arr.map((c, i) => ({ name: c.name || `(col ${i + 1})`, type: typeName(c) }));
      onChunk({ type: "resultset", columns });
      types = columns.map((c) => c.type);
      collector = new RowCollector((rows) => onChunk({ type: "rows", rows }), opts.rowCap);
    });
    request.on("row", (row: unknown) => {
      const values = Array.isArray(row) ? row : Object.values(row as object);
      if (planRows) {
        planRows.push(String(values[0] ?? ""));
        return;
      }
      collector?.push(values.map((v, i) => mssqlValue(v, types[i] ?? "", opts.fullValues)));
    });
    request.on("rowsaffected", (n: number) => {
      if (opts.estimate) return;
      onChunk({ type: "message", text: `(${n} row${n === 1 ? "" : "s"} affected)` });
    });
    request.on("info", (msg: { message: string }) => {
      onChunk({ type: "message", text: msg.message });
    });
    request.on("error", (err: unknown) => {
      const e = err as { code?: string; number?: number; lineNumber?: number };
      if (e?.code === "ECANCEL") {
        wasCancelled = true;
        return;
      }
      errored = true;
      const textLine = e?.lineNumber != null ? batch.startLine + e.lineNumber - 1 : undefined;
      onChunk({ type: "error", message: errMessage(err), line: e?.lineNumber, textLine, code: e?.number, batch: batchNo });
    });
    request.on("done", () => {
      endResultSet();
      resolve({ errored, cancelled: wasCancelled });
    });

    if (!opts.estimate && (opts.capturePlan || opts.captureStats) && skipsWrap(batch.text)) {
      onChunk({ type: "message", text: "Plan/stats capture skipped for this batch (CREATE must be the first statement)." });
    }
    const { text, values } = batch.bound;
    // sp_executesql gives the same plan as an application, but a #temp table or a transaction would end with it.
    const asQuery = !opts.estimate && values.length > 0 && isReadOnly(batch.text, "tsql");
    if (asQuery) for (const v of values) bindInput(request, v.name, v.value);
    const full = values.length > 0 && !asQuery ? declare(values) + text : text;
    const body = opts.estimate ? full : wrapBatch(full, opts);
    const maybePromise = (asQuery ? request.query(body) : request.batch(body)) as unknown as Promise<unknown> | undefined;
    if (maybePromise && typeof maybePromise.catch === "function") maybePromise.catch(() => {});
  });
}

const LOST = "The connection was lost, so the server rolled back this tab's open transaction.";

/** One query tab's own connection. It opens on the first run and stays, so #temp tables, SET
 *  options, and an open transaction carry over to the next run and stay out of every other tab. */
export class MssqlSession implements QuerySession {
  private pinned: PinnedConnection | null = null;
  private mode: TransactionMode = "auto";
  private hadTransaction = false;
  /** The previous connection is gone, and the user has to know what went with it. */
  private replaced = false;
  private busy: QueryExecution | "command" | null = null;
  private closed = false;
  private lastUsed = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly connect: () => Promise<PinnedConnection>,
    private readonly rowCap: number,
  ) {}

  get transaction(): TransactionState {
    return { mode: this.mode, open: !!this.pinned && !isDead(this.pinned.conn) && this.pinned.conn.inTransaction };
  }

  execute(sqlText: string, onChunk: (chunk: QueryChunk) => void, opts: ExecuteOptions = {}): QueryExecution {
    if (this.busy || this.closed) throw new Error(this.closed ? "This tab's session is closed." : "This tab is still running a query.");
    const exec = runBatches(
      sqlText,
      onChunk,
      { ...opts, rowCap: opts.rowCap ?? this.rowCap },
      () => this.ready((text) => onChunk({ type: "message", text })),
      async (_pinned, errored) => {
        this.busy = null;
        const conn = this.pinned?.conn;
        if (conn && isDead(conn)) {
          const lost = this.hadTransaction || conn.inTransaction;
          await this.drop();
          return { transaction: this.transaction, ...(lost ? { error: LOST } : {}) };
        }
        // A deadlock or XACT_ABORT ends the transaction with an error that does not say so.
        if (errored && this.hadTransaction && !conn?.inTransaction) {
          onChunk({ type: "message", text: "The transaction that was open before this run has ended." });
        }
        this.touch();
        return { transaction: this.transaction };
      },
    );
    this.busy = exec;
    return exec;
  }

  async setMode(mode: TransactionMode): Promise<TransactionState> {
    if (mode === this.mode) return this.transaction;
    if (this.transaction.open) throw new Error("Commit or roll back the open transaction first.");
    if (this.pinned && !isDead(this.pinned.conn)) await this.command(`SET IMPLICIT_TRANSACTIONS ${mode === "manual" ? "ON" : "OFF"}`);
    this.mode = mode;
    return this.transaction;
  }

  commit(): Promise<TransactionState> {
    return this.end("WHILE @@TRANCOUNT > 0 COMMIT");
  }

  rollback(): Promise<TransactionState> {
    return this.end("IF @@TRANCOUNT > 0 ROLLBACK");
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.busy && this.busy !== "command") this.busy.cancel();
    await this.drop();
  }

  private async end(sqlText: string): Promise<TransactionState> {
    if (this.pinned && isDead(this.pinned.conn)) {
      await this.drop();
      throw new Error(LOST);
    }
    if (this.pinned) await this.command(sqlText);
    return this.transaction;
  }

  private async command(sqlText: string): Promise<void> {
    if (this.busy) throw new Error("This tab is still running a query.");
    this.busy = "command";
    try {
      await new sql.Request(this.pinned!.parent).batch(sqlText);
    } catch (err) {
      throw new Error(errMessage(err));
    } finally {
      this.busy = null;
      this.touch();
    }
  }

  /** A live connection. A dead one is replaced, except when it held a transaction: then the run
   *  stops, because the statements before it are gone. */
  private async ready(note: (text: string) => void): Promise<PinnedConnection> {
    const old = this.pinned;
    if (old) {
      const open = old.conn.inTransaction || this.hadTransaction;
      let alive = !isDead(old.conn);
      if (alive && Date.now() - this.lastUsed > IDLE_PING_AGE_MS) {
        alive = await new sql.Request(old.parent).batch("SELECT 1").then(() => !isDead(old.conn), () => false);
      }
      if (alive) {
        this.hadTransaction = old.conn.inTransaction;
        return old;
      }
      await this.drop();
      if (open) throw new Error(`${LOST} Nothing in this run was sent.`);
    }
    const pinned = await this.connect();
    if (this.closed) {
      await pinned.release();
      throw new Error("This tab's session is closed.");
    }
    this.pinned = pinned;
    if (this.replaced) note("Reconnected. Temporary tables and SET options from earlier runs in this tab are gone.");
    this.replaced = false;
    if (this.mode === "manual") await new sql.Request(pinned.parent).batch("SET IMPLICIT_TRANSACTIONS ON");
    return pinned;
  }

  private touch(): void {
    this.lastUsed = Date.now();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.closed || !this.pinned) return;
    this.hadTransaction = this.pinned.conn.inTransaction;
    if (this.hadTransaction) return;
    this.idleTimer = setTimeout(() => {
      if (!this.busy && this.pinned && !this.pinned.conn.inTransaction) this.pinned.conn.close();
    }, IDLE_CLOSE_MS);
    this.idleTimer.unref?.();
  }

  private async drop(): Promise<void> {
    const pinned = this.pinned;
    this.pinned = null;
    this.hadTransaction = false;
    this.replaced ||= pinned !== null;
    if (pinned) await pinned.release().catch(() => {});
  }
}
