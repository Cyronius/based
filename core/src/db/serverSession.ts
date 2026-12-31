// Traces: BASED-TAB-SESSION, BASED-TAB-TRANSACTION
import type { ExecuteOptions, QueryChunk, QueryExecution, QuerySession, TransactionMode, TransactionState } from "./types";

const IDLE_PING_AGE_MS = 60_000;
/** An idle session can keep a serverless database awake, which costs money. */
const IDLE_CLOSE_MS = 30 * 60_000;

export interface RunOptions extends ExecuteOptions {
  rowCap: number;
  mode: TransactionMode;
}

/** One physical server connection. `inTransaction` must come from the server, not from the SQL text. */
export interface ServerConnection {
  readonly inTransaction: boolean;
  readonly dead: boolean;
  ping(): Promise<void>;
  run(sqlText: string, onChunk: (chunk: QueryChunk) => void, opts: RunOptions): { cancel(): void; done: Promise<{ errored: boolean; statementCount: number }> };
  commit(): Promise<void>;
  rollback(): Promise<void>;
  close(): Promise<void>;
}

const LOST = "The connection was lost, so the server rolled back this tab's open transaction.";

// Traces: BASED-ESTIMATED-PLAN
export function noPlan(index: number, count: number, keyword: string): QueryChunk {
  return { type: "message", text: `${count > 1 ? `Statement ${index + 1} (${keyword})` : keyword} has no plan. Nothing was run.` };
}

export class ServerSession implements QuerySession {
  private conn: ServerConnection | null = null;
  private mode: TransactionMode = "auto";
  private hadTransaction = false;
  private replaced = false;
  private busy = false;
  private closed = false;
  private cancelRun: (() => void) | null = null;
  private lastUsed = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly connect: () => Promise<ServerConnection>,
    private readonly rowCap: number,
  ) {}

  get transaction(): TransactionState {
    return { mode: this.mode, open: !!this.conn && !this.conn.dead && this.conn.inTransaction };
  }

  execute(sqlText: string, onChunk: (chunk: QueryChunk) => void, opts: ExecuteOptions = {}): QueryExecution {
    if (this.busy || this.closed) throw new Error(this.closed ? "This tab's session is closed." : "This tab is still running a query.");
    this.busy = true;
    const start = performance.now();
    let cancelled = false;
    let running: { cancel(): void } | null = null;
    const cancel = () => {
      if (cancelled) return;
      cancelled = true;
      running?.cancel();
    };
    this.cancelRun = cancel;

    const completion = (async () => {
      let errored = false;
      let statementCount: number | undefined;
      const fail = (message: string) => {
        errored = true;
        onChunk({ type: "error", message });
      };
      try {
        const conn = await this.ready((text) => onChunk({ type: "message", text }));
        if (!cancelled) {
          const run = conn.run(sqlText, onChunk, { ...opts, rowCap: opts.rowCap ?? this.rowCap, mode: this.mode });
          running = run;
          ({ errored, statementCount } = await run.done);
        }
      } catch (err) {
        fail(err instanceof Error ? err.message : String(err));
      }
      const conn = this.conn;
      if (conn?.dead) {
        const lost = this.hadTransaction || conn.inTransaction;
        await this.drop();
        if (lost) fail(LOST);
      } else if (errored && this.hadTransaction && !conn?.inTransaction) {
        onChunk({ type: "message", text: "The transaction that was open before this run has ended." });
      }
      this.busy = false;
      this.cancelRun = null;
      this.touch();
      const durationMs = Math.round(performance.now() - start);
      const status = cancelled ? "cancelled" : errored ? "error" : "ok";
      if (cancelled) onChunk({ type: "cancelled" });
      onChunk({ type: "done", durationMs, status, statementCount, transaction: this.transaction });
      return { status, durationMs } as const;
    })();

    return { cancel, completion };
  }

  async setMode(mode: TransactionMode): Promise<TransactionState> {
    if (mode !== this.mode && this.transaction.open) throw new Error("Commit or roll back the open transaction first.");
    this.mode = mode;
    return this.transaction;
  }

  commit(): Promise<TransactionState> {
    return this.end((conn) => conn.commit());
  }

  rollback(): Promise<TransactionState> {
    return this.end((conn) => conn.rollback());
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.cancelRun?.();
    await this.drop();
  }

  private async end(command: (conn: ServerConnection) => Promise<void>): Promise<TransactionState> {
    if (this.busy) throw new Error("This tab is still running a query.");
    const conn = this.conn;
    if (conn?.dead) {
      await this.drop();
      throw new Error(LOST);
    }
    if (!conn?.inTransaction) return this.transaction;
    this.busy = true;
    try {
      await command(conn);
    } finally {
      this.busy = false;
      this.touch();
    }
    return this.transaction;
  }

  /** A live connection. A dead one is replaced, except when it held a transaction: then the run
   *  stops, because the statements before it are gone. */
  private async ready(note: (text: string) => void): Promise<ServerConnection> {
    const old = this.conn;
    if (old) {
      const open = old.inTransaction || this.hadTransaction;
      if (!old.dead && Date.now() - this.lastUsed > IDLE_PING_AGE_MS) await old.ping().catch(() => {});
      if (!old.dead) return old;
      await this.drop();
      if (open) throw new Error(`${LOST} Nothing in this run was sent.`);
    }
    const conn = await this.connect();
    if (this.closed) {
      await conn.close();
      throw new Error("This tab's session is closed.");
    }
    this.conn = conn;
    if (this.replaced) note("Reconnected. Temporary tables and SET options from earlier runs in this tab are gone.");
    this.replaced = false;
    return conn;
  }

  private touch(): void {
    this.lastUsed = Date.now();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.closed || !this.conn) return;
    this.hadTransaction = this.conn.inTransaction;
    if (this.hadTransaction) return;
    this.idleTimer = setTimeout(() => {
      if (!this.busy && this.conn && !this.conn.inTransaction) void this.conn.close();
    }, IDLE_CLOSE_MS);
    this.idleTimer.unref?.();
  }

  private async drop(): Promise<void> {
    const conn = this.conn;
    this.conn = null;
    this.hadTransaction = false;
    this.replaced ||= conn !== null;
    await conn?.close().catch(() => {});
  }
}

/** A run with no tab gets a session of its own, so it can leave nothing behind for the next one. */
export function executeOnce(session: QuerySession, sql: string, onChunk: (chunk: QueryChunk) => void, opts: ExecuteOptions): QueryExecution {
  let done: Extract<QueryChunk, { type: "done" }> | undefined;
  const exec = session.execute(sql, (chunk) => (chunk.type === "done" ? (done = chunk) : onChunk(chunk)), opts);
  const completion = exec.completion.then(async (result) => {
    const open = session.transaction.open;
    await session.close();
    if (open && result.status !== "cancelled") {
      onChunk({ type: "error", message: "This run left a transaction open, so based rolled it back. Add a COMMIT to keep the changes." });
    }
    const status = open && result.status === "ok" ? "error" : result.status;
    onChunk({ ...done!, status, transaction: undefined });
    return { ...result, status };
  });
  return { cancel: exec.cancel, completion };
}
