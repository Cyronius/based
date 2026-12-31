// Traces: BASED-SQLITE-PROCESS, BASED-TAB-SESSION, BASED-TAB-TRANSACTION
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createBinder, firstKeyword, isReadOnly, splitStatements } from "@based/sql";
import type { ChildMessage, ChildRequest, ChildStatement, ParentMessage } from "./sqliteChild";
import type { ExecuteOptions, QueryChunk, QueryExecution, QuerySession, TransactionMode, TransactionState } from "./types";

export interface SqliteTarget {
  path: string;
  create: boolean;
  foreignKeys: boolean;
}

/** How long a cancelled query may take to stop by itself before its process is stopped. */
const CANCEL_GRACE_MS = 250;
const CLOSE_GRACE_MS = 500;

/** The packaged app has the bundled child next to core's own bundle (shell-tauri/bundle-core.ts). */
function childPath(): string {
  const source = join(import.meta.dir, "sqliteChild.ts");
  return existsSync(source) ? source : join(import.meta.dir, "sqlite-child.js");
}

interface Pending {
  resolve(result: unknown): void;
  reject(err: Error): void;
  onChunk?: (chunk: QueryChunk) => void;
}

/** One child process with one open database. */
export class SqliteProcess {
  inTransaction = false;
  dead = false;
  private readonly child: Bun.Subprocess;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private readonly exited: Promise<void>;

  private constructor() {
    let onExit!: () => void;
    this.exited = new Promise((resolve) => (onExit = resolve));
    this.child = Bun.spawn({
      cmd: [process.execPath, childPath()],
      stdio: ["ignore", "ignore", "ignore"],
      serialization: "advanced",
      windowsHide: true,
      ipc: (msg) => this.receive(msg as ChildMessage),
      onExit: () => {
        this.dead = true;
        for (const p of this.pending.values()) p.reject(new Error("The SQLite process stopped."));
        this.pending.clear();
        onExit();
      },
    });
  }

  static async open(target: SqliteTarget, readOnly: boolean): Promise<{ process: SqliteProcess; version: string }> {
    const proc = new SqliteProcess();
    try {
      return { process: proc, version: (await proc.request({ op: "open", ...target, readOnly })) as string };
    } catch (err) {
      proc.kill();
      await proc.exited;
      throw err;
    }
  }

  private receive(msg: ChildMessage): void {
    const p = this.pending.get(msg.id);
    if ("chunk" in msg) p?.onChunk?.(msg.chunk);
    else {
      this.inTransaction = msg.inTransaction;
      if (!("done" in msg)) return;
      this.pending.delete(msg.id);
      if (msg.error !== undefined) p?.reject(new Error(msg.error));
      else p?.resolve(msg.result);
    }
  }

  private send(msg: ParentMessage): void {
    this.child.send(msg);
  }

  request(request: ChildRequest, onChunk?: (chunk: QueryChunk) => void): Promise<unknown> {
    if (this.dead) return Promise.reject(new Error("The SQLite process stopped."));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, onChunk });
      this.send({ id, request });
    });
  }

  cancel(): void {
    if (!this.dead) this.send({ cancel: true });
  }

  kill(): void {
    this.child.kill("SIGKILL");
  }

  async close(): Promise<void> {
    if (this.dead) return;
    this.send({ close: true });
    const timer = setTimeout(() => this.kill(), CLOSE_GRACE_MS);
    await this.exited;
    clearTimeout(timer);
  }
}

/** Statements that cannot run in a transaction, or that control one. */
const NO_BEGIN = new Set(["BEGIN", "COMMIT", "END", "ROLLBACK", "SAVEPOINT", "RELEASE", "PRAGMA", "VACUUM", "ATTACH", "DETACH"]);

function childStatements(sqlText: string, mode: TransactionMode, params: ExecuteOptions["params"]): ChildStatement[] {
  const bind = createBinder("sqlite", params);
  let line = 1;
  let scanned = 0;
  return splitStatements(sqlText, "sqlite").map((s) => {
    const keyword = firstKeyword(s.text, "sqlite") ?? "";
    const { text, values } = bind(s.text);
    for (; scanned < s.start; scanned++) if (sqlText[scanned] === "\n") line++;
    return {
      text,
      params: values.map((v) => v.value),
      line,
      column: s.start - (s.start === 0 ? 0 : sqlText.lastIndexOf("\n", s.start - 1) + 1) + 1,
      sqlLine: s.line,
      keyword,
      begin: mode === "manual" && !NO_BEGIN.has(keyword) && !isReadOnly(s.text, "sqlite"),
    };
  });
}

const LOST = "The SQLite process stopped, so this tab's open transaction was rolled back.";

export class SqliteSession implements QuerySession {
  private proc: SqliteProcess | null = null;
  private mode: TransactionMode = "auto";
  private busy = false;
  private closed = false;
  private replaced = false;
  private cancelRun: (() => void) | null = null;

  constructor(
    private readonly target: SqliteTarget,
    private readonly rowCap: number,
    private readonly readOnly: boolean,
    /** Runs after a process was stopped by force, so its unfinished journal is rolled back. */
    private readonly recover: () => Promise<unknown>,
  ) {}

  get transaction(): TransactionState {
    return { mode: this.mode, open: !!this.proc && !this.proc.dead && this.proc.inTransaction };
  }

  execute(sqlText: string, onChunk: (chunk: QueryChunk) => void, opts: ExecuteOptions = {}): QueryExecution {
    if (this.busy || this.closed) throw new Error(this.closed ? "This tab's session is closed." : "This tab is still running a query.");
    this.busy = true;
    const start = performance.now();
    const statements = childStatements(sqlText, this.mode, opts.params);
    let cancelled = false;
    let forced: ReturnType<typeof setTimeout> | null = null;
    let running: SqliteProcess | null = null;

    const cancel = () => {
      if (cancelled) return;
      cancelled = true;
      running?.cancel();
      forced = setTimeout(() => running?.kill(), CANCEL_GRACE_MS);
    };
    this.cancelRun = cancel;

    const completion = (async () => {
      let errored = false;
      const fail = (text: string) => {
        errored = true;
        onChunk({ type: "error", message: text });
      };
      try {
        const proc = await this.ready((text) => onChunk({ type: "message", text }));
        running = proc;
        if (!cancelled) {
          const { failed } = (await proc.request(
            { op: "run", statements, rowCap: opts.rowCap ?? this.rowCap, plan: !!opts.capturePlan, stats: !!opts.captureStats, full: !!opts.fullValues, estimate: !!opts.estimate },
            onChunk,
          )) as { failed: boolean };
          errored = failed;
        }
      } catch (err) {
        const stopped = running?.dead ?? false;
        const hadTransaction = running?.inTransaction ?? false;
        if (stopped) {
          await this.drop();
          await this.recover().catch(() => {});
        }
        if (cancelled && stopped) {
          if (hadTransaction) onChunk({ type: "message", text: "Cancel stopped the SQLite process, so the open transaction was rolled back." });
        } else fail(stopped && hadTransaction ? LOST : err instanceof Error ? err.message : String(err));
      }
      if (forced) clearTimeout(forced);
      this.busy = false;
      this.cancelRun = null;
      const durationMs = Math.round(performance.now() - start);
      const status = cancelled ? "cancelled" : errored ? "error" : "ok";
      if (cancelled) onChunk({ type: "cancelled" });
      onChunk({ type: "done", durationMs, status, statementCount: statements.length, transaction: this.transaction });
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
    return this.end("COMMIT");
  }

  rollback(): Promise<TransactionState> {
    return this.end("ROLLBACK");
  }

  async close(): Promise<void> {
    this.closed = true;
    this.cancelRun?.();
    await this.drop();
  }

  private async end(sql: string): Promise<TransactionState> {
    if (this.busy) throw new Error("This tab is still running a query.");
    if (this.proc?.dead && this.proc.inTransaction) {
      await this.drop();
      throw new Error(LOST);
    }
    if (this.transaction.open) await this.proc!.request({ op: "exec", sql });
    return this.transaction;
  }

  private async ready(note: (text: string) => void): Promise<SqliteProcess> {
    if (this.proc && !this.proc.dead) return this.proc;
    const lost = !!this.proc?.inTransaction;
    await this.drop();
    if (lost) throw new Error(`${LOST} Nothing in this run was sent.`);
    const { process: proc } = await SqliteProcess.open(this.target, this.readOnly);
    if (this.closed) {
      await proc.close();
      throw new Error("This tab's session is closed.");
    }
    if (this.replaced) note("Started a new SQLite process. Temporary tables and PRAGMA settings from earlier runs in this tab are gone.");
    this.replaced = false;
    this.proc = proc;
    return proc;
  }

  private async drop(): Promise<void> {
    const proc = this.proc;
    this.proc = null;
    this.replaced ||= proc !== null;
    await proc?.close();
  }
}
