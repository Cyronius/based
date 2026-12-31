// Traces: BASED-QUERY-PARAMS
// SQLite and DuckDB always run. The servers run when their BASED_TEST_* variables are set.
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdapter, type ConnectionConfig, type ExecuteOptions, type QueryChunk, type QueryExecution } from "@based/core";
import { DEV_DB_AVAILABLE, devConnection, devSecret } from "./_devDb";

const env = process.env;
const T = `prm_t${process.pid}`;
const temp = () => mkdtempSync(join(tmpdir(), "based-params-"));
const server = (engine: string, database: string | undefined, settings: Record<string, unknown>) =>
  ({ id: engine, name: engine, engine, authType: `${engine}-password`, database, settings }) as unknown as ConnectionConfig;
const mysql = (port: string | undefined) =>
  server("mysql", env.BASED_TEST_MYSQL_DB, { host: env.BASED_TEST_MYSQL_HOST, port, username: env.BASED_TEST_MYSQL_USER, tls: env.BASED_TEST_MYSQL_TLS ?? "require" });

const cases: Array<{ name: string; live: boolean; cfg: () => ConnectionConfig; secret: () => string | null; text: string }> = [
  { name: "SQLite", live: true, text: "text", cfg: () => ({ id: "s", name: "s", engine: "sqlite", authType: "sqlite-file", database: "", settings: { path: join(temp(), "a.db"), create: true } }) as unknown as ConnectionConfig, secret: () => null },
  { name: "SQL Server", live: DEV_DB_AVAILABLE, text: "nvarchar(100)", cfg: () => devConnection("params"), secret: devSecret },
  {
    name: "PostgreSQL",
    live: !!env.BASED_TEST_PG_HOST,
    text: "text",
    cfg: () => server("postgres", env.BASED_TEST_PG_DB, { host: env.BASED_TEST_PG_HOST, port: env.BASED_TEST_PG_PORT, username: env.BASED_TEST_PG_USER, tls: env.BASED_TEST_PG_TLS ?? "require" }),
    secret: () => env.BASED_TEST_PG_PASSWORD ?? null,
  },
  { name: "MySQL", live: !!env.BASED_TEST_MYSQL_HOST, text: "varchar(100)", cfg: () => mysql(env.BASED_TEST_MYSQL_PORT ?? "3306"), secret: () => env.BASED_TEST_MYSQL_PASSWORD ?? null },
  { name: "MariaDB", live: !!env.BASED_TEST_MARIADB_PORT, text: "varchar(100) character set utf8mb4", cfg: () => mysql(env.BASED_TEST_MARIADB_PORT), secret: () => env.BASED_TEST_MYSQL_PASSWORD ?? null },
];

interface Runner {
  execute(sql: string, onChunk: (c: QueryChunk) => void, opts?: ExecuteOptions): QueryExecution;
}
async function run(runner: Runner, sql: string, params?: ExecuteOptions["params"], opts?: ExecuteOptions) {
  const chunks: QueryChunk[] = [];
  await runner.execute(sql, (c) => chunks.push(c), { ...opts, params }).completion;
  return {
    rows: chunks.flatMap((c) => (c.type === "rows" ? c.rows : [])),
    errors: chunks.flatMap((c) => (c.type === "error" ? [c] : [])),
    plans: chunks.filter((c) => c.type === "plan").length,
  };
}

const HOSTILE = `O'Brien\\'; DROP TABLE ${T}; -- é漢😀`;

for (const c of cases) {
  test.skipIf(!c.live)(`BASED-QUERY-PARAMS: ${c.name}`, async () => {
    const adapter = await createAdapter(c.cfg(), c.secret);
    await adapter.connect();
    const tab = adapter.openSession!();
    try {
      await run(tab, `CREATE TABLE ${T} (id int PRIMARY KEY, name ${c.text}, price decimal(10,2), day date)`);
      const insert = `INSERT INTO ${T} (id, name, price, day) VALUES (:id, :name, :price, :day)`;
      expect((await run(tab, insert, { id: 1, name: HOSTILE, price: -12.5, day: "2026-02-03" })).errors).toEqual([]);
      expect((await run(tab, `${insert}; ${insert.replace(":id", ":id2")}`, { id: 2, id2: 3, name: null, price: 1, day: null })).errors).toEqual([]);

      expect((await run(tab, `SELECT id FROM ${T} WHERE name = :name`, { name: HOSTILE })).rows).toEqual([[1]]);
      expect((await run(tab, `SELECT id FROM ${T} WHERE id >= :low AND id <= :HIGH AND id <> :low`, { low: 1, high: 3 })).rows).toEqual([[2], [3]]);
      expect((await run(tab, `SELECT id FROM ${T} WHERE price < :p AND day = :d`, { p: -12.25, d: "2026-02-03" })).rows).toEqual([[1]]);
      // Text for a number column, as a user types a long id.
      expect((await run(tab, `SELECT id FROM ${T} WHERE id = :id`, { id: "2" })).rows).toEqual([[2]]);
      expect((await run(tab, `SELECT id FROM ${T} WHERE name = :name`, { name: "" })).rows).toEqual([]);

      const planned = await run(tab, `SELECT id FROM ${T} WHERE id = :id`, { id: 2 }, { capturePlan: true });
      expect([planned.rows, planned.plans]).toEqual([[[2]], 1]);
      // Traces: BASED-ESTIMATED-PLAN
      const estimated = await run(tab, `SELECT id FROM ${T} WHERE id = :id; DELETE FROM ${T} WHERE name = :name`, { id: 2, name: HOSTILE }, { estimate: true });
      expect(estimated).toMatchObject({ rows: [], plans: c.name === "SQL Server" ? 1 : 2, errors: [] });
      expect((await run(tab, `SELECT count(*) FROM ${T}`)).rows).toEqual([[3]]);

      const wrong = await run(tab, `SELECT :id AS a;\nSELECT nope FROM ${T} WHERE id = :id`, { id: 2 });
      expect(wrong.errors[0]!.message).toContain("nope");
      expect(wrong.errors[0]!.textLine).toBe(2);
    } finally {
      await run(tab, `DROP TABLE ${T}`);
      await tab.close();
      await adapter.disconnect();
    }
  }, 30_000);
}

test.skipIf(!DEV_DB_AVAILABLE)("BASED-QUERY-PARAMS: a SQL Server batch that writes keeps its temp table", async () => {
  const adapter = await createAdapter(devConnection("params"), devSecret);
  await adapter.connect();
  const tab = adapter.openSession!();
  await run(tab, "SELECT @a AS a, :b AS b INTO #kept", { a: 1.25, b: "it's" });
  expect((await run(tab, "SELECT a, b FROM #kept WHERE a = @a", { a: 1.25 })).rows).toEqual([[1.25, "it's"]]);
  await tab.close();
  await adapter.disconnect();
});

test("BASED-QUERY-PARAMS: DuckDB binds each statement of a script", async () => {
  const { LanceDbAdapter } = await import("@based/core/lancedb");
  const adapter = new LanceDbAdapter({ id: "l", name: "l", engine: "lancedb", authType: "lancedb-local", database: "", settings: { uri: temp() } } as never, () => null);
  await adapter.connect();
  const script = "SELECT :a AS a;\nSELECT i FROM range(5) t(i) WHERE i > $low AND i < ?";
  expect((await run(adapter, script, { a: "it's", low: 1, "?1": 4 })).rows).toEqual([["it's"], [2], [3]]);
  expect((await run(adapter, "SELECT i FROM range(5) t(i) WHERE i = :x", { x: "3" })).rows).toEqual([[3]]);
  await adapter.disconnect();
}, 30_000);
