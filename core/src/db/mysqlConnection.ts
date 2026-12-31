// Traces: BASED-MYSQL-ENGINE, BASED-MYSQL-VALUES, BASED-TAB-TRANSACTION
import mysql from "mysql2";
import { createBinder, findWrite, firstKeyword, isReadOnly, keywordOf, lex, splitStatements, type ParamValue, type Statement } from "@based/sql";
import { RowCollector } from "./rowcap";
import { serializeValue } from "./serialize";
import { noPlan, type RunOptions, type ServerConnection } from "./serverSession";
import type { QueryChunk, WireValue } from "./types";

/** Every value arrives as the server's own bytes, so no digit or date is lost in a JS type. */
export const RAW_CAST = ((field: { buffer(): Buffer | null }) => field.buffer()) as unknown as mysql.QueryOptions["typeCast"];

/** How long a cancelled statement may take before its connection is cut. */
const CANCEL_GRACE_MS = 5_000;
const BINARY_CHARSET = 63;
const FLAG = { unsigned: 32, enum: 256, set: 2048 };
const IN_TRANSACTION = 1;
const READ_ONLY_REFUSED = 1792;
const INTERRUPTED = 1317;

export interface MysqlField {
  name: string;
  columnType: number;
  characterSet: number;
  flags: number;
}

const NUMBERS: Record<number, string> = { 0: "decimal", 1: "tinyint", 2: "smallint", 3: "int", 4: "float", 5: "double", 8: "bigint", 9: "mediumint", 13: "year", 246: "decimal" };
const OTHERS: Record<number, string> = { 6: "null", 7: "timestamp", 10: "date", 11: "time", 12: "datetime", 14: "date", 16: "bit", 242: "vector", 245: "json", 247: "enum", 248: "set", 255: "geometry" };
const STRINGS: Record<number, [text: string, binary: string]> = {
  15: ["varchar", "varbinary"], 249: ["tinytext", "tinyblob"], 250: ["mediumtext", "mediumblob"], 251: ["longtext", "longblob"],
  252: ["text", "blob"], 253: ["varchar", "varbinary"], 254: ["char", "binary"],
};

const isBinary = (f: MysqlField) => f.columnType === 242 || f.columnType === 255 || (f.columnType in STRINGS && f.characterSet === BINARY_CHARSET);

export function mysqlTypeName(f: MysqlField): string {
  if (f.flags & FLAG.enum) return "enum";
  if (f.flags & FLAG.set) return "set";
  const number = NUMBERS[f.columnType];
  if (number) return f.flags & FLAG.unsigned && f.columnType !== 13 ? `${number} unsigned` : number;
  return OTHERS[f.columnType] ?? STRINGS[f.columnType]?.[isBinary(f) ? 1 : 0] ?? "";
}

export function mysqlValue(f: MysqlField, raw: Buffer | null, full = false): WireValue {
  if (raw === null) return null;
  if (f.columnType === 16) {
    const n = BigInt(`0x${raw.toString("hex") || "0"}`);
    return n <= Number.MAX_SAFE_INTEGER ? Number(n) : String(n);
  }
  if (isBinary(f)) return serializeValue(raw, full);
  const text = raw.toString("utf8");
  if (f.columnType in NUMBERS) {
    const n = Number(text);
    if (f.columnType === 4 || f.columnType === 5) return serializeValue(n);
    // "1.50" and a zero-filled "007" keep their form.
    return String(n) === text && Math.abs(n) <= Number.MAX_SAFE_INTEGER ? n : text;
  }
  return text;
}

export function mysqlMessage(err: unknown): string {
  const e = err as { message?: string; code?: string; errno?: number };
  const message = e.message || String(err);
  if (e.code === "HANDSHAKE_NO_SSL_SUPPORT") return `${message}\nHint: Set Encryption to "Off" for a server without TLS.`;
  return e.errno && e.errno < 10_000 ? `${message} (${e.errno})` : message;
}

/** Where the server's "near '…' at line N" points in the whole text. */
export function errorPlace(sql: string, stmt: Statement, message: string): { textLine: number; textColumn?: number } {
  const m = /near '([\s\S]*)' at line (\d+)/.exec(message);
  if (!m) return { textLine: stmt.line };
  const firstLine = sql.slice(0, stmt.start).split("\n").length;
  const textLine = firstLine + Number(m[2]) - 1;
  const at = m[1] ? stmt.text.indexOf(m[1]) : -1;
  if (at < 0) return { textLine };
  const before = sql.slice(0, stmt.start + at);
  if (before.split("\n").length !== textLine) return { textLine };
  return { textLine, textColumn: before.length - before.lastIndexOf("\n") };
}

interface PlanNode {
  operator_type: string;
  operator_cardinality: number | null;
  operator_timing: number;
  extra_info: Record<string, unknown>;
  children: PlanNode[];
}

/** MySQL's text tree: `-> Table scan on t  (cost=0.35 rows=1) (actual time=0.02..0.03 rows=1 loops=2)`. */
export function mysqlPlanTree(text: string): PlanNode | null {
  const stack: Array<{ depth: number; total: number; node: PlanNode }> = [];
  let root: PlanNode | null = null;
  for (const line of text.split("\n")) {
    const m = /^(\s*)-> (.*)$/.exec(line);
    if (!m) continue;
    const label = m[2]!;
    const cost = /\(cost=([\d.e+-]+)(?:\.\.([\d.e+-]+))?/.exec(label);
    const estimate = /\(cost=[^)]*rows=([\d.e+-]+)\)/.exec(label) ?? /\(rows=([\d.e+-]+)\)/.exec(label);
    const actual = /\(actual time=[\d.e+-]+\.\.([\d.e+-]+) rows=([\d.e+-]+) loops=(\d+)\)/.exec(label);
    const what = label.replace(/\s*\((?:cost=|actual time=|rows=|never executed)[^)]*\)/g, "").trim();
    const [, type = what, table, index, detail] = /^(.*?(?:scan|lookup)) on ([^\s,(]+)(?: using (\S+))?\s*(.*)$/i.exec(what) ?? [];
    const split = table ? null : /^([^:(]+?)(?::\s*|\s+(?=\())(.+)$/.exec(what);
    const condition = table ? detail : split?.[2];
    const object = [table, index].filter(Boolean).join(" · ");
    const loops = Number(actual?.[3] ?? 1);
    const total = actual ? Number(actual[1]) * loops : Number(cost?.[2] ?? cost?.[1] ?? 0);
    const node: PlanNode = {
      operator_type: (split ? split[1]! : type).trim(),
      operator_cardinality: actual ? Math.round(Number(actual[2]) * loops) : null,
      operator_timing: total,
      extra_info: {
        ...(object ? { Table: object, Type: object } : {}),
        ...(condition ? { Condition: [condition] } : {}),
        ...(estimate ? { "Estimated Cardinality": Math.round(Number(estimate[1])) } : {}),
      },
      children: [],
    };
    const depth = m[1]!.length;
    while (stack.length > 0 && stack.at(-1)!.depth >= depth) stack.pop();
    const parent = stack.at(-1);
    if (parent) {
      parent.node.children.push(node);
      parent.node.operator_timing = Math.max(0, parent.node.operator_timing - total);
    } else root ??= node;
    stack.push({ depth, total, node });
  }
  return root;
}

type Json = { [key: string]: unknown };

/** MariaDB puts SQL text in a plan without JSON escapes, with one value on each line. */
export function parsePlan(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(text.replace(/^(\s*"\w+": )"(.*)"(,?)$/gm, (_, key: string, value: string, comma: string) => key + JSON.stringify(value) + comma));
  }
}

/** MariaDB's (and MySQL 5.7's) JSON plan: each nested object is an operator. */
export function jsonPlanTree(name: string, value: Json): PlanNode {
  const children: PlanNode[] = [];
  const isObject = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);
  for (const [key, v] of Object.entries(value)) {
    if (/cost|r_engine_stats|query_optimization/.test(key)) continue;
    if (isObject(v)) children.push(jsonPlanTree(key, v));
    else if (Array.isArray(v)) {
      for (const item of v.filter(isObject)) {
        const [only, ...rest] = Object.entries(item);
        children.push(only && rest.length === 0 && isObject(only[1]) ? jsonPlanTree(only[0], only[1]) : jsonPlanTree(key, item));
      }
    }
  }
  const object = [value.table_name, value.key].filter(Boolean).join(" · ");
  const condition = ["attached_condition", "index_condition", "sort_key"].filter((k) => value[k]).map((k) => `${k.replace("_", " ")}: ${value[k]}`);
  const rows = value.r_rows ?? value.r_output_rows;
  const words = (s: string) => s.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
  const access: Record<string, string> = { ALL: "Table scan", index: "Index scan", range: "Index range scan", const: "Single-row lookup", eq_ref: "Unique lookup", ref: "Index lookup" };
  return {
    operator_type: value.access_type ? (access[String(value.access_type)] ?? words(String(value.access_type))) : words(name),
    operator_cardinality: rows != null ? Math.round(Number(rows) * Number(value.r_loops ?? 1)) : null,
    operator_timing: Number(value.r_table_time_ms ?? 0) + Number(value.r_other_time_ms ?? 0),
    extra_info: {
      ...(object ? { Table: object, Type: object } : {}),
      ...(condition.length > 0 ? { Condition: condition } : {}),
      ...(value.rows != null ? { "Estimated Cardinality": value.rows } : {}),
    },
    children,
  };
}

const COUNTED = new Set(["INSERT", "UPDATE", "DELETE", "REPLACE", "LOAD"]);
const EXPLAINABLE = new Set(["SELECT", "WITH", "TABLE", "INSERT", "UPDATE", "DELETE", "REPLACE"]);
const ENDS = new Set(["COMMIT", "ROLLBACK"]);
/** Manual mode opens no transaction for these: they control one, or only read or set the session. */
const NO_BEGIN = new Set([
  "BEGIN", "START", "COMMIT", "ROLLBACK", "SAVEPOINT", "RELEASE", "XA", "SET", "SHOW", "USE", "DESCRIBE", "DESC", "EXPLAIN",
  "KILL", "FLUSH", "RESET", "LOCK", "UNLOCK", "PREPARE", "DEALLOCATE",
]);

/** The prepared-statement protocol sends rows in another format, so a value goes into the text. Hex
 *  needs no escapes, and those depend on the server's SQL mode. */
export function mysqlLiteral(value: ParamValue): string {
  if (value === null) return "NULL";
  if (typeof value === "number") return value < 0 ? `(${value})` : String(value);
  return value === "" ? "''" : `_utf8mb4 0x${Buffer.from(value).toString("hex")}`;
}

export interface MysqlHooks {
  cancelQuery(threadId: number): Promise<void>;
}

type RawConnection = mysql.Connection & { serverStatus: number; stream: { destroy(): void; on(event: "close", cb: () => void): void } };
type Header = mysql.ResultSetHeader & { changedRows: number };

/** Locking reads need their transaction to stay open. */
function locksRows(sql: string): boolean {
  return lex(sql, "mysql").some((t) => ["SHARE", "LOCK"].includes(keywordOf(t)));
}

export class MysqlConnection implements ServerConnection {
  dead = false;

  private constructor(
    private readonly raw: RawConnection,
    private readonly hooks: MysqlHooks,
  ) {
    raw.on("error", () => (this.dead = true));
    raw.stream.on("close", () => (this.dead = true));
  }

  static async open(config: mysql.ConnectionOptions, hooks: MysqlHooks): Promise<MysqlConnection> {
    const raw = mysql.createConnection(config) as RawConnection;
    const conn = new MysqlConnection(raw, hooks);
    await new Promise<void>((resolve, reject) => raw.connect((err) => (err ? reject(new Error(mysqlMessage(err))) : resolve())));
    return conn;
  }

  /** The server sends its state with every answer except an error; `run` asks again after one. */
  get inTransaction(): boolean {
    return (this.raw.serverStatus & IN_TRANSACTION) !== 0;
  }

  private send<T = unknown>(sql: string): Promise<T> {
    return new Promise((resolve, reject) => this.raw.query({ sql, rowsAsArray: true }, (err, rows) => (err ? reject(err) : resolve(rows as T))));
  }

  async ping(): Promise<void> {
    await this.send("DO 0");
  }

  async commit(): Promise<void> {
    await this.send("COMMIT").catch((err) => Promise.reject(new Error(mysqlMessage(err))));
  }

  async rollback(): Promise<void> {
    await this.send("ROLLBACK");
  }

  async close(): Promise<void> {
    if (this.dead) return;
    this.dead = true;
    // An active statement holds up the polite goodbye.
    const timer = setTimeout(() => this.raw.destroy(), 500);
    await new Promise<void>((resolve) => {
      this.raw.stream.on("close", resolve);
      this.raw.end(() => resolve());
    });
    clearTimeout(timer);
  }

  run(sqlText: string, onChunk: (chunk: QueryChunk) => void, opts: RunOptions) {
    const statements = splitStatements(sqlText, "mysql");
    const bind = createBinder("mysql", opts.params, mysqlLiteral);
    let cancelled = false;
    let cancelling: Promise<void> | null = null;
    let cut: ReturnType<typeof setTimeout> | null = null;

    const done = (async () => {
      let errored = false;
      let current = 0;
      /** A transaction that this run opened, for a statement that has not finished. */
      let opened = false;
      const refusesWrites = opts.readOnly === true;
      try {
        for (const [i, stmt] of statements.entries()) {
          if (cancelled || this.dead) break;
          current = i;
          const started = performance.now();
          const { text } = bind(stmt.text);
          const keyword = firstKeyword(stmt.text, "mysql");
          const reads = (refusesWrites ? !findWrite(stmt.text, "mysql") : isReadOnly(stmt.text, "mysql")) && !locksRows(stmt.text);
          // DDL ends a read-only transaction and then runs, so the text has to stop it.
          if (refusesWrites && !reads) throw new Error("This run is read-only, so it can only read.");
          if (opts.estimate) {
            if (EXPLAINABLE.has(keyword)) await this.estimate(text, reads, onChunk);
            else onChunk(noPlan(i, statements.length, keyword));
            continue;
          }
          const wasOpen = this.inTransaction;
          const wrap = !wasOpen && (refusesWrites || (opts.mode === "manual" && !NO_BEGIN.has(keyword)));
          if (wrap) await this.send(reads ? "START TRANSACTION READ ONLY" : "START TRANSACTION");
          opened = wrap;
          let rows: number;
          let readTransaction = wrap && reads;
          try {
            rows = await this.statement(text, keyword, onChunk, opts);
          } catch (err) {
            if (!readTransaction || refusesWrites || (err as { errno?: number }).errno !== READ_ONLY_REFUSED) throw err;
            // The server found a write inside a function, so this statement does need a transaction.
            await this.send("ROLLBACK");
            await this.send("START TRANSACTION");
            readTransaction = false;
            rows = await this.statement(text, keyword, onChunk, opts);
          }
          if ((wrap || wasOpen) && !this.inTransaction && !ENDS.has(keyword) && !cancelled) {
            onChunk({ type: "message", text: `MySQL commits at once for ${keyword}. This also saved the changes before it in the transaction.` });
          }
          if (opts.captureStats) onChunk({ type: "message", text: `Statement ${i + 1}: ${(performance.now() - started).toFixed(1)} ms, ${rows} row${rows === 1 ? "" : "s"}` });
          if (opts.capturePlan && EXPLAINABLE.has(keyword) && !cancelled) await this.plan(text, reads, readTransaction, onChunk);
          if (readTransaction && this.inTransaction) await this.send("COMMIT");
          opened = false;
        }
      } catch (err) {
        const stmt = statements[current];
        const e = err as { errno?: number };
        if (!(cancelled && (e.errno === INTERRUPTED || this.dead))) {
          errored = true;
          const message = mysqlMessage(err);
          onChunk({
            type: "error",
            message,
            ...(stmt ? errorPlace(sqlText, stmt, message) : {}),
            ...(statements.length > 1 ? { statement: current + 1, statementCount: statements.length } : {}),
          });
        }
        if (!this.dead) await this.send("DO 0").catch(() => {});
        // A failed statement wrote nothing, except a CALL, so no transaction has to stay open for it.
        if (opened && this.inTransaction && !this.dead && firstKeyword(stmt?.text ?? "", "mysql") !== "CALL") {
          await this.send("ROLLBACK").catch(() => {});
        }
      }
      await cancelling;
      if (cut) clearTimeout(cut);
      return { errored, statementCount: statements.length };
    })();

    const cancel = () => {
      cancelled = true;
      cancelling = this.hooks.cancelQuery(this.raw.threadId!).catch(() => {});
      cut = setTimeout(() => this.raw.destroy(), CANCEL_GRACE_MS);
    };
    return { cancel, done };
  }

  private statement(sql: string, keyword: string, onChunk: (chunk: QueryChunk) => void, { rowCap, fullValues }: RunOptions): Promise<number> {
    return new Promise<{ total: number; warnings: number }>((resolve, reject) => {
      let total = 0;
      let warnings = 0;
      let seen = 0;
      let fields: MysqlField[] | undefined;
      let collector: RowCollector | null = null;
      const finishSet = () => {
        if (!collector) return;
        const end = collector.finish();
        onChunk({ type: "resultsetEnd", ...end });
        total += end.rowCount;
        collector = null;
      };
      const query = this.raw.query({ sql, rowsAsArray: true, typeCast: RAW_CAST } as mysql.QueryOptions);
      query.on("fields", (next: unknown) => {
        finishSet();
        fields = next as MysqlField[] | undefined;
        if (!fields) return;
        seen = 0;
        onChunk({ type: "resultset", columns: fields.map((f) => ({ name: f.name, type: mysqlTypeName(f) })) });
        collector = new RowCollector((batch) => onChunk({ type: "rows", rows: batch }), rowCap);
      });
      query.on("result", (row: unknown) => {
        if (Array.isArray(row)) return void collector!.push(++seen > rowCap ? [] : row.map((v, i) => mysqlValue(fields![i]!, v as Buffer | null, fullValues)));
        const { affectedRows, changedRows, warningStatus } = row as Header;
        warnings += warningStatus;
        if (!COUNTED.has(keyword)) return;
        total += affectedRows;
        const text = keyword === "UPDATE" && changedRows !== affectedRows ? `${affectedRows} matched, ${changedRows} changed` : `${affectedRows} row${affectedRows === 1 ? "" : "s"} affected`;
        onChunk({ type: "message", text: `(${text})` });
      });
      query.on("error", reject);
      query.on("end", () => {
        finishSet();
        resolve({ total, warnings });
      });
    }).then(async ({ total, warnings }) => {
      if (warnings > 0) {
        const rows = await this.send<Array<[level: string, code: number, message: string]>>("SHOW WARNINGS LIMIT 20").catch(() => []);
        for (const [level, code, message] of rows) onChunk({ type: "message", text: `${level} (${code}): ${message}` });
      }
      return total;
    });
  }

  /** MySQL answers with a text tree or JSON, MariaDB only with JSON. */
  private async explain(prefix: string, sql: string): Promise<PlanNode | null> {
    const rows = await this.send<string[][]>(`${prefix} ${sql}`);
    const text = rows.map((r) => String(r[0])).join("\n");
    if (!text.trimStart().startsWith("{")) return mysqlPlanTree(text);
    const { query_block: block } = parsePlan(text) as { query_block: Json };
    return jsonPlanTree("query_block", block);
  }

  // Traces: BASED-ESTIMATED-PLAN
  private async estimate(sql: string, reads: boolean, onChunk: (chunk: QueryChunk) => void): Promise<void> {
    // The optimizer can run a function to plan a query, so the server must refuse its writes.
    const own = reads && !this.inTransaction;
    if (own) await this.send("START TRANSACTION READ ONLY");
    try {
      const plan = await this.explain("EXPLAIN FORMAT=TREE", sql).catch(() => this.explain("EXPLAIN FORMAT=JSON", sql));
      if (plan) onChunk({ type: "plan", format: "duckdb-json", json: JSON.stringify([plan]), estimated: true });
    } finally {
      if (own && !this.dead) await this.send("ROLLBACK").catch(() => {});
    }
  }

  /** The measured plan runs the statement again, so only a statement that cannot write gets one. */
  private async plan(sql: string, reads: boolean, readTransaction: boolean, onChunk: (chunk: QueryChunk) => void): Promise<void> {
    const attempt = (prefix: string) => this.explain(prefix, sql).catch(() => null);
    let plan: PlanNode | null = null;
    let estimated = false;
    if (reads) {
      const own = !readTransaction && !this.inTransaction;
      if (own) await this.send("START TRANSACTION READ ONLY");
      else if (!readTransaction) await this.send("SAVEPOINT based_plan");
      plan = (await attempt("EXPLAIN ANALYZE")) ?? (await attempt("ANALYZE FORMAT=JSON"));
      if (own) await this.send("ROLLBACK");
      else if (!readTransaction) await this.send("ROLLBACK TO SAVEPOINT based_plan");
    }
    if (!plan) {
      estimated = true;
      plan = (await attempt("EXPLAIN FORMAT=TREE")) ?? (await attempt("EXPLAIN FORMAT=JSON"));
      if (plan) onChunk({ type: "message", text: "This plan is an estimate, because a measured plan would run the statement again." });
    }
    if (plan) onChunk({ type: "plan", format: "duckdb-json", json: JSON.stringify([plan]), estimated });
  }
}
