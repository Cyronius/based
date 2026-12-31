// Traces: BASED-PG-ENGINE, BASED-PG-VALUES, BASED-TAB-TRANSACTION
import pg from "pg";
import Cursor from "pg-cursor";
import { type BoundSql, createBinder, firstKeyword, isReadOnly, keywordOf, lex, splitStatements } from "@based/sql";
import { RowCollector } from "./rowcap";
import { serializeValue } from "./serialize";
import { noPlan, type RunOptions, type ServerConnection } from "./serverSession";
import type { QueryChunk, WireValue } from "./types";

/** Values stay in the server's own text form, so no digit or time zone is lost in a JS type. */
export const RAW_TYPES = { getTypeParser: () => (value: string) => value } as unknown as pg.CustomTypesConfig;

const FETCH_ROWS = 1000;
/** How long a cancelled statement may take before its connection is cut. */
const CANCEL_GRACE_MS = 5_000;

const OID = { bool: 16, bytea: 17, int8: 20, int2: 21, int4: 23, oid: 26, float4: 700, float8: 701, numeric: 1700 };

export function pgValue(oid: number, text: string | null, full = false): WireValue {
  if (text === null) return null;
  switch (oid) {
    case OID.bool:
      return text === "t";
    case OID.int2:
    case OID.int4:
    case OID.oid:
    case OID.float4:
    case OID.float8:
      return serializeValue(Number(text));
    case OID.int8:
    case OID.numeric: {
      const n = Number(text);
      return String(n) === text && Math.abs(n) <= Number.MAX_SAFE_INTEGER ? n : text;
    }
    case OID.bytea:
      return text.startsWith("\\x") ? serializeValue(Buffer.from(text.slice(2), "hex"), full) : text;
    default:
      return text;
  }
}

/** The server's message with the detail and hint that usually say what to do. */
export function pgMessage(err: unknown): string {
  const e = err as { message?: string; detail?: string; hint?: string };
  const lines = [e.message || String(err)];
  if (e.detail) lines.push(`Detail: ${e.detail}`);
  if (e.hint) lines.push(`Hint: ${e.hint}`);
  if (e.message === "The server does not support SSL connections") lines.push('Hint: Set Encryption to "Off" for a server without TLS.');
  return lines.join("\n");
}

/** Line and column of the server's error position, which counts characters from 1. */
export function errorPosition(sqlText: string, start: number, position: number): { textLine: number; textColumn: number } {
  let offset = start;
  for (let i = 1; i < position && offset < sqlText.length; i++) offset += sqlText.codePointAt(offset)! > 0xffff ? 2 : 1;
  const before = sqlText.slice(0, offset);
  return { textLine: before.split("\n").length, textColumn: offset - (before.lastIndexOf("\n") + 1) + 1 };
}

interface ExplainNode {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Plan Rows"?: number;
  "Total Cost"?: number;
  "Actual Rows"?: number;
  "Actual Loops"?: number;
  "Actual Total Time"?: number;
  Plans?: ExplainNode[];
  [key: string]: unknown;
}

/** EXPLAIN (FORMAT JSON) as the operator tree that the plan view already draws. */
export function pgPlanTree(node: ExplainNode): Record<string, unknown> {
  const total = (n: ExplainNode) => (n["Actual Total Time"] != null ? n["Actual Total Time"] * (n["Actual Loops"] ?? 1) : (n["Total Cost"] ?? 0));
  const children = node.Plans ?? [];
  const condition = ["Index Cond", "Hash Cond", "Merge Cond", "Join Filter", "Recheck Cond", "Filter", "Sort Key", "Group Key"]
    .filter((key) => node[key] != null)
    .map((key) => `${key}: ${Array.isArray(node[key]) ? (node[key] as string[]).join(", ") : node[key]}`);
  const object = [node["Relation Name"], node["Index Name"]].filter(Boolean).join(" · ");
  return {
    operator_type: node["Node Type"],
    operator_cardinality: node["Actual Rows"] != null ? Math.round(node["Actual Rows"] * (node["Actual Loops"] ?? 1)) : null,
    operator_timing: Math.max(0, total(node) - children.reduce((sum, c) => sum + total(c), 0)),
    extra_info: {
      ...(object ? { Table: object, Type: object } : {}),
      ...(condition.length > 0 ? { Condition: condition } : {}),
      "Estimated Cardinality": node["Plan Rows"],
    },
    children: children.map(pgPlanTree),
  };
}

const EXPLAINABLE = new Set(["SELECT", "WITH", "VALUES", "TABLE", "INSERT", "UPDATE", "DELETE", "MERGE"]);
const COUNTED = new Set(["INSERT", "UPDATE", "DELETE", "MERGE"]);
/** Manual mode opens no transaction for these: they control one, or cannot run in one. */
const NO_BEGIN = new Set([
  "BEGIN", "START", "COMMIT", "END", "ROLLBACK", "ABORT", "SAVEPOINT", "RELEASE", "PREPARE", "VACUUM", "SET", "RESET",
  "SHOW", "DISCARD", "LISTEN", "UNLISTEN", "CHECKPOINT",
]);

function needsBegin(sql: string, keyword: string): boolean {
  if (NO_BEGIN.has(keyword)) return false;
  const words = lex(sql, "postgres").map((t) => keywordOf(t)).filter(Boolean).slice(0, 4);
  return !words.includes("CONCURRENTLY") && !["DATABASE", "TABLESPACE", "SYSTEM"].includes(words[1] ?? "");
}

/** As text without a type, so the server gives each value the type that its place needs. */
const pgValues = (values: BoundSql["values"]) => values.map((v) => (v.value === null ? null : String(v.value)));

export interface PgHooks {
  typeNames(oids: number[]): Promise<Map<number, string>>;
  cancelBackend(pid: number): Promise<void>;
}

type RawClient = pg.Client & { processID: number; connection: { on(event: string, cb: (msg: { status: string }) => void): void; stream: { destroy(): void } } };

export class PgConnection implements ServerConnection {
  dead = false;
  /** "I" idle, "T" in a transaction, "E" in a failed transaction, from the server after each command. */
  private status = "I";
  private note: ((text: string) => void) | null = null;

  private constructor(
    private readonly client: RawClient,
    private readonly hooks: PgHooks,
  ) {
    client.connection.on("readyForQuery", (msg) => (this.status = msg.status));
    client.on("error", () => (this.dead = true));
    client.on("end", () => (this.dead = true));
    client.on("notice", (n) => this.note?.(`${n.severity ? `${n.severity}: ` : ""}${pgMessage(n)}`));
  }

  static async open(config: pg.ClientConfig, hooks: PgHooks): Promise<PgConnection> {
    const client = new pg.Client({ ...config, types: RAW_TYPES }) as RawClient;
    const conn = new PgConnection(client, hooks);
    try {
      await client.connect();
    } catch (err) {
      throw new Error(pgMessage(err));
    }
    return conn;
  }

  get inTransaction(): boolean {
    return this.status !== "I";
  }

  async ping(): Promise<void> {
    await this.client.query("SELECT 1");
  }

  async commit(): Promise<void> {
    const { command } = await this.client.query("COMMIT").catch((err) => Promise.reject(new Error(pgMessage(err))));
    if (command === "ROLLBACK") throw new Error("A statement in this transaction had failed, so Postgres rolled the transaction back. Nothing was saved.");
  }

  async rollback(): Promise<void> {
    await this.client.query("ROLLBACK");
  }

  async close(): Promise<void> {
    if (this.dead) return;
    this.dead = true;
    // An active statement holds up the polite goodbye.
    const timer = setTimeout(() => this.client.connection.stream.destroy(), 500);
    await this.client.end().catch(() => {});
    clearTimeout(timer);
  }

  run(sqlText: string, onChunk: (chunk: QueryChunk) => void, opts: RunOptions) {
    const statements = splitStatements(sqlText, "postgres");
    const bind = createBinder("postgres", opts.params);
    let cancelled = false;
    let cancelling: Promise<void> | null = null;
    let cut: ReturnType<typeof setTimeout> | null = null;

    const done = (async () => {
      let errored = false;
      let current = 0;
      this.note = (text) => onChunk({ type: "message", text });
      const openBefore = this.inTransaction;
      let begun = false;
      try {
        if (opts.readOnly) await this.client.query("BEGIN TRANSACTION READ ONLY");
        for (const [i, stmt] of statements.entries()) {
          if (cancelled || this.dead) break;
          current = i;
          const started = performance.now();
          const keyword = firstKeyword(stmt.text, "postgres") ?? "";
          const bound = bind(stmt.text);
          if (opts.estimate) {
            if (EXPLAINABLE.has(keyword)) await this.estimate(bound, onChunk);
            else onChunk(noPlan(i, statements.length, keyword));
            continue;
          }
          if (keyword === "COPY" && lex(stmt.text, "postgres").some((t) => ["STDIN", "STDOUT"].includes(keywordOf(t) ?? ""))) {
            throw new Error("COPY to or from the client needs psql. Use Import CSV or Export here.");
          }
          if (opts.mode === "manual" && !this.inTransaction && needsBegin(stmt.text, keyword)) {
            await this.client.query("BEGIN");
            begun = true;
          }
          const rows = await this.statement(bound, keyword, onChunk, opts, () => cancelled);
          if (opts.captureStats) onChunk({ type: "message", text: `Statement ${i + 1}: ${(performance.now() - started).toFixed(1)} ms, ${rows} row${rows === 1 ? "" : "s"}` });
          if (opts.capturePlan && EXPLAINABLE.has(keyword) && !cancelled) await this.plan(bound, onChunk);
        }
        // Reads alone leave nothing to commit. The server knows: only a write gets a transaction id.
        if (begun && !openBefore && this.status === "T" && statements.every((s) => isReadOnly(s.text, "postgres"))) {
          const { rows } = await this.client.query("SELECT txid_current_if_assigned() AS id");
          if (rows[0]?.id == null) await this.client.query("COMMIT");
        }
      } catch (err) {
        // The error arrives before the transaction state; an empty query waits for both.
        if (!this.dead) await this.client.query("").catch(() => {});
        const stmt = statements[current];
        const e = err as { code?: string; position?: string };
        if (!(cancelled && (e.code === "57014" || this.dead))) {
          errored = true;
          onChunk({
            type: "error",
            message: pgMessage(err),
            ...(stmt ? (e.position ? errorPosition(sqlText, stmt.start, Number(e.position)) : { textLine: stmt.line }) : {}),
            ...(statements.length > 1 ? { statement: current + 1, statementCount: statements.length } : {}),
          });
        }
        if (this.status === "E" && !opts.readOnly) onChunk({ type: "message", text: "The open transaction has failed. Roll back to continue." });
      }
      await cancelling;
      if (cut) clearTimeout(cut);
      if (opts.readOnly && this.inTransaction && !this.dead) await this.client.query("ROLLBACK").catch(() => {});
      this.note = null;
      return { errored, statementCount: statements.length };
    })();

    const cancel = () => {
      cancelled = true;
      cancelling = this.hooks.cancelBackend(this.client.processID).catch(() => {});
      cut = setTimeout(() => this.client.connection.stream.destroy(), CANCEL_GRACE_MS);
    };
    return { cancel, done };
  }

  private async statement({ text, values }: BoundSql, keyword: string, onChunk: (chunk: QueryChunk) => void, { rowCap, fullValues }: RunOptions, cancelled: () => boolean): Promise<number> {
    const cursor = this.client.query(new Cursor(text, pgValues(values), { rowMode: "array", types: RAW_TYPES } as never));
    const read = () =>
      new Promise<{ rows: Array<Array<string | null>>; result: pg.QueryResult }>((resolve, reject) =>
        cursor.read(FETCH_ROWS, (err, rows, result) => (err ? reject(err) : resolve({ rows: rows as never, result }))),
      );
    let { rows, result } = await read();
    const oids = result.fields?.map((f) => f.dataTypeID) ?? [];
    if (oids.length === 0) {
      if (COUNTED.has(result.command)) onChunk({ type: "message", text: `(${result.rowCount} row${result.rowCount === 1 ? "" : "s"} affected)` });
      await cursor.close();
      return result.rowCount ?? 0;
    }
    const names = await this.hooks.typeNames(oids);
    onChunk({ type: "resultset", columns: result.fields.map((f) => ({ name: f.name, type: names.get(f.dataTypeID) ?? "" })) });
    const collector = new RowCollector((batch) => onChunk({ type: "rows", rows: batch }), rowCap);
    let seen = 0;
    for (;;) {
      for (const row of rows) collector.push(++seen > rowCap ? [] : row.map((v, i) => pgValue(oids[i]!, v, fullValues)));
      if (rows.length < FETCH_ROWS || cancelled()) break;
      ({ rows } = await read());
    }
    const end = collector.finish();
    onChunk({ type: "resultsetEnd", ...end });
    if (keyword !== "SELECT" && COUNTED.has(result.command)) {
      onChunk({ type: "message", text: `(${end.rowCount} row${end.rowCount === 1 ? "" : "s"} affected)` });
    }
    await cursor.close();
    return end.rowCount;
  }

  private async explain(options: string, { text, values }: BoundSql): Promise<ExplainNode> {
    const { rows } = await this.client.query({ text: `EXPLAIN (${options}, FORMAT JSON) ${text}`, values: pgValues(values), rowMode: "array" });
    return (JSON.parse((rows[0] as unknown as string[])[0]!) as Array<{ Plan: ExplainNode }>)[0]!.Plan;
  }

  // Traces: BASED-ESTIMATED-PLAN
  private async estimate(bound: BoundSql, onChunk: (chunk: QueryChunk) => void): Promise<void> {
    const nested = this.inTransaction;
    await this.client.query(nested ? "SAVEPOINT based_plan" : "BEGIN TRANSACTION READ ONLY");
    try {
      const plan = await this.explain("COSTS", bound);
      onChunk({ type: "plan", format: "duckdb-json", json: JSON.stringify([pgPlanTree(plan)]), estimated: true });
    } catch (err) {
      const e = err as { position?: string };
      if (e.position) e.position = String(Number(e.position) - "EXPLAIN (COSTS, FORMAT JSON) ".length);
      throw err;
    } finally {
      if (!this.dead) await this.client.query(nested ? "ROLLBACK TO SAVEPOINT based_plan; RELEASE SAVEPOINT based_plan" : "ROLLBACK").catch(() => {});
    }
  }

  /** The measured plan runs the statement again, so only a statement that cannot write gets one. */
  private async plan(bound: BoundSql, onChunk: (chunk: QueryChunk) => void): Promise<void> {
    const nested = this.inTransaction;
    let plan: ExplainNode | null = null;
    let estimated = false;
    if (isReadOnly(bound.text, "postgres")) {
      await this.client.query(nested ? "SAVEPOINT based_plan" : "BEGIN");
      try {
        await this.client.query("SET LOCAL transaction_read_only = on");
        plan = await this.explain("ANALYZE, BUFFERS", bound);
      } catch {
        // A function in it writes, so the estimate below has to do.
      }
      await this.client.query(nested ? "ROLLBACK TO SAVEPOINT based_plan" : "ROLLBACK");
      if (nested) await this.client.query("RELEASE SAVEPOINT based_plan");
    }
    if (!plan) {
      if (nested) await this.client.query("SAVEPOINT based_plan");
      try {
        plan = await this.explain("COSTS", bound);
        estimated = true;
        onChunk({ type: "message", text: "This plan is an estimate, because a measured plan would run the statement again." });
      } catch {
        if (nested) await this.client.query("ROLLBACK TO SAVEPOINT based_plan");
      }
      if (nested) await this.client.query("RELEASE SAVEPOINT based_plan");
    }
    if (plan) onChunk({ type: "plan", format: "duckdb-json", json: JSON.stringify([pgPlanTree(plan)]), estimated });
  }
}
