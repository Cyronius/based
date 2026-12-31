// Traces: BASED-READONLY-CONNECTION
// SQLite always runs. The servers run when their BASED_TEST_* variables are set.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findWrite, type DialectId } from "@based/sql";
import { agentSurfaceFor, createAdapter, defaultCapabilitiesFor, planTransfer, startServer, transferTables, type ConnectionConfig, type DbEngine, type QueryChunk } from "@based/core";
import { DEV_DB_AVAILABLE, devConnection, devSecret } from "./_devDb";

describe("BASED-READONLY-CONNECTION: the text check", () => {
  const ALLOWED: Array<[DialectId, string]> = [
    ["tsql", "DECLARE @d date = '2026-01-01';\nIF @d > '2020-01-01' SELECT * FROM t WHERE d > @d\nGO\nUSE master\nGO\nSELECT 1"],
    ["postgres", "SHOW search_path; EXPLAIN ANALYZE SELECT 1; VALUES (1); TABLE t"],
    ["sqlite", "PRAGMA table_info(t); EXPLAIN QUERY PLAN SELECT 1"],
    ["mysql", "SHOW CREATE TABLE t; DESCRIBE t; SHOW GRANTS"],
    ["snowflake", "SHOW TABLES ->> SELECT * FROM $1; LIST @stage"],
    ["duckdb", "FROM t SELECT a; SUMMARIZE t"],
    ["postgres", "-- only a comment"],
  ];
  const REFUSED: Array<[DialectId, string, string, number]> = [
    ["tsql", "sp_rename 'a', 'b'", "SP_RENAME", 1],
    ["tsql", "DECLARE @i int = 1\nWHILE @i < 9\nBEGIN\n  DELETE TOP (1) FROM t\nEND", "DELETE", 4],
    ["tsql", "SELECT * INTO copy FROM t", "INTO", 1],
    ["postgres", "SELECT 1;\nCOMMIT;\nDELETE FROM t", "COMMIT", 2],
    ["postgres", "SET TRANSACTION READ WRITE", "SET", 1],
    ["postgres", "EXPLAIN ANALYZE DELETE FROM t", "DELETE", 1],
    ["mysql", "SET GLOBAL read_only = 0", "SET", 1],
    ["mysql", "SHOW TABLES; DROP TABLE t", "DROP", 1],
    ["mysql", "SELECT 1 /*! ; DELETE FROM t */", "", 1],
    ["sqlite", "ATTACH 'other.db' AS o", "ATTACH", 1],
    ["snowflake", "SHOW TABLES ->> CALL p()", "CALL", 1],
    ["duckdb", "COPY t TO 'file.csv'", "COPY", 1],
  ];
  for (const [dialect, sql] of ALLOWED) test(`${dialect} runs ${JSON.stringify(sql)}`, () => expect(findWrite(sql, dialect)).toBeNull());
  for (const [dialect, sql, word, line] of REFUSED) test(`${dialect} refuses ${JSON.stringify(sql)}`, () => expect(findWrite(sql, dialect)).toEqual({ word, line }));
});

test("BASED-READONLY-CONNECTION: the agent does not hear of tools that it does not have", () => {
  for (const engine of ["mssql", "snowflake", "sqlite", "postgres", "mysql"] as DbEngine[]) {
    const surface = (write: boolean) => {
      const { briefing, tools } = agentSurfaceFor({ ...defaultCapabilitiesFor(engine), write }, {} as never);
      return [briefing, ...Object.values(tools as Record<string, { description: string }>).map((t) => t.description)].join("\n");
    };
    expect(surface(true)).toMatch(/run_mutation/);
    expect(surface(false)).not.toMatch(/run_mutation|import_csv/);
    expect(surface(false)).toContain("The user made this connection read-only.");
  }
});

const env = process.env;
const dir = mkdtempSync(join(tmpdir(), "based-ro-"));
const T = `ro_t${process.pid}`;
const TOKEN = "ro-token";
const http = startServer({ token: TOKEN, dbPath: join(dir, "app.db"), agentDbPath: join(dir, "agent.db") });
afterAll(() => http.stop());

const server = (engine: string, database: string | undefined, settings: Record<string, unknown>) =>
  ({ id: engine, name: engine, engine, authType: `${engine}-password`, database, settings }) as unknown as ConnectionConfig;
const mysql = (port: string | undefined) =>
  server("mysql", env.BASED_TEST_MYSQL_DB, { host: env.BASED_TEST_MYSQL_HOST, port, username: env.BASED_TEST_MYSQL_USER, tls: env.BASED_TEST_MYSQL_TLS ?? "require" });
const sqlite = (path: string) => ({ id: "s", name: "s", engine: "sqlite", authType: "sqlite-file", database: "", settings: { path, create: true } }) as unknown as ConnectionConfig;

const cases: Array<{ name: string; live: boolean; cfg: () => ConnectionConfig; secret: () => string | null; reads: string; schema: string }> = [
  { name: "SQLite", live: true, cfg: () => sqlite(join(dir, "a.db")), secret: () => null, reads: `PRAGMA table_info(${T})`, schema: "" },
  { name: "SQL Server", live: DEV_DB_AVAILABLE, cfg: () => devConnection("ro"), secret: devSecret, reads: "DECLARE @a int = 7; SELECT @a", schema: "dbo" },
  {
    name: "PostgreSQL",
    live: !!env.BASED_TEST_PG_HOST,
    cfg: () => server("postgres", env.BASED_TEST_PG_DB, { host: env.BASED_TEST_PG_HOST, port: env.BASED_TEST_PG_PORT, username: env.BASED_TEST_PG_USER, tls: env.BASED_TEST_PG_TLS ?? "require" }),
    secret: () => env.BASED_TEST_PG_PASSWORD ?? null,
    reads: "SHOW search_path",
    schema: "public",
  },
  { name: "MySQL", live: !!env.BASED_TEST_MYSQL_HOST, cfg: () => mysql(env.BASED_TEST_MYSQL_PORT ?? "3306"), secret: () => env.BASED_TEST_MYSQL_PASSWORD ?? null, reads: `SHOW CREATE TABLE ${T}`, schema: "" },
  { name: "MariaDB", live: !!env.BASED_TEST_MARIADB_PORT, cfg: () => mysql(env.BASED_TEST_MARIADB_PORT), secret: () => env.BASED_TEST_MYSQL_PASSWORD ?? null, reads: `SHOW CREATE TABLE ${T}`, schema: "" },
];

async function call(session: string, path: string, body: unknown) {
  const res = await fetch(`${http.url}${path}?sid=${encodeURIComponent(session)}`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

for (const c of cases) {
  test.skipIf(!c.live)(`BASED-READONLY-CONNECTION: ${c.name} refuses every write path and still reads`, async () => {
    const cfg = c.cfg();
    const writer = await createAdapter(cfg, c.secret);
    await writer.connect();
    const direct = async (sql: string) => {
      const chunks: QueryChunk[] = [];
      await writer.execute(sql, (chunk) => chunks.push(chunk)).completion;
      return chunks.flatMap((chunk) => (chunk.type === "rows" ? chunk.rows : []));
    };
    await direct(`CREATE TABLE ${T} (id int PRIMARY KEY, n int)`);
    await direct(`INSERT INTO ${T} VALUES (1, 10)`);
    try {
      const { id: _, ...input } = { ...cfg, settings: { ...cfg.settings, readOnly: true } };
      const saved = JSON.parse((await call(c.name, "/api/connections", { ...input, secret: c.secret() ?? undefined })).text) as ConnectionConfig;
      const connected = JSON.parse((await call(c.name, "/api/session/connect", { connectionId: saved.id })).text) as { capabilities: Record<string, unknown> };
      expect(connected.capabilities).toMatchObject({ write: false, createTable: false, tableDesign: false, transactions: false });

      const query = async (sql: string) => (await call(c.name, "/api/session/query", { sql, tabId: "tab" })).text;
      const refused = await query(`SELECT 1;\nDELETE FROM ${T}`);
      expect(refused).toContain("This connection is read-only, so based did not run the text. Reason: DELETE");
      expect(refused).not.toContain('"rows"');
      expect(await query(`SELECT n FROM ${T}`)).toContain("[[10]]");
      expect(await query(c.reads)).not.toContain('"error"');

      const csv = join(dir, "x.csv");
      writeFileSync(csv, "id,n\n2,20\n");
      const target = { schema: c.schema, table: T };
      const attempts = [
        await call(c.name, "/api/session/table-edit", { ...target, inserts: [{ id: 2, n: 20 }], updates: [], deletes: [] }),
        await call(c.name, "/api/import/csv/run", { ...target, path: csv, mapping: [] }),
        await call(c.name, "/api/agent/mutation", { sql: `DELETE FROM ${T}`, approved: true }),
      ];
      expect(attempts.map((a) => a.status)).toEqual([400, 400, 400]);
      if (connected.capabilities.stopSession) {
        const stop = await call(c.name, "/api/session/activity/stop", { id: "1", token: "", how: "end" });
        expect([stop.status, connected.capabilities.stopSession]).toEqual([400, []]);
        expect(stop.text).toContain("read-only");
      }

      // Traces: BASED-TRANSFER-PLAN — the connection can be the source of a copy, never its target.
      const source = await createAdapter({ ...cfg, settings: { ...cfg.settings, readOnly: true } }, c.secret);
      const copy = await createAdapter(sqlite(join(dir, `copy-${c.name}.db`)), () => null);
      await Promise.all([source.connect(), copy.connect()]);
      const tables = [{ schema: c.schema, name: T, target: T }];
      const [plan] = await planTransfer(source, copy, "", tables, false);
      const [original] = await planTransfer(writer, copy, "", tables, false);
      expect(plan).toEqual(original!);
      expect(await planTransfer(copy, source, c.schema, tables, false).catch((e: Error) => e.message)).toContain("read-only");
      const results: unknown[] = [];
      await transferTables(source, copy, "", tables, { whenExists: "skip", sameDatabase: false, signal: new AbortController().signal, onProgress() {}, onTable: (r) => results.push(r) });
      expect(JSON.stringify(results)).toContain('"rows":1');
      await Promise.all([source.disconnect(), copy.disconnect()]);
      expect(await direct(`SELECT id, n FROM ${T}`)).toEqual([[1, 10]]);
      await call(c.name, "/api/session/disconnect", {});
      await fetch(`${http.url}/api/connections/${saved.id}`, { method: "DELETE", headers: { authorization: `Bearer ${TOKEN}` } });
    } finally {
      await direct(`DROP TABLE ${T}`);
      await writer.disconnect();
    }
  }, 30_000);
}

test("BASED-READONLY-CONNECTION: no database file is created", async () => {
  const path = join(dir, "missing.db");
  const cfg = sqlite(path);
  const adapter = await createAdapter({ ...cfg, settings: { ...cfg.settings, readOnly: true } }, () => null);
  expect(await adapter.connect().catch((e: Error) => e.message)).toContain("File not found");
  expect(existsSync(path)).toBe(false);
  expect((await adapter.runCommands([{ sql: "DELETE FROM t" }])).error).toContain("read-only");
});

// A function hides the write from the text check, so only the server can refuse it.
test.skipIf(!env.BASED_TEST_PG_HOST)("BASED-READONLY-CONNECTION: PostgreSQL refuses a write inside a function", async () => {
  const pg = cases[2]!;
  const run = async (readOnly: boolean, sql: string) => {
    const cfg = pg.cfg();
    const adapter = await createAdapter({ ...cfg, settings: { ...cfg.settings, readOnly } }, pg.secret);
    await adapter.connect();
    const chunks: QueryChunk[] = [];
    await adapter.execute(sql, (chunk) => chunks.push(chunk)).completion;
    await adapter.disconnect();
    return JSON.stringify(chunks);
  };
  await run(false, `CREATE TABLE ${T}f (n int); CREATE FUNCTION ${T}w() RETURNS int LANGUAGE sql AS 'INSERT INTO ${T}f VALUES (1) RETURNING n'`);
  try {
    expect(await run(true, `SELECT ${T}w()`)).toContain("read-only transaction");
    expect(await run(true, `SELECT set_config('transaction_read_only', 'off', false); SELECT ${T}w()`)).toContain('"error"');
    expect(await run(false, `SELECT count(*)::int FROM ${T}f`)).toContain("[[0]]");
  } finally {
    await run(false, `DROP FUNCTION ${T}w(); DROP TABLE ${T}f`);
  }
}, 30_000);
