// Traces: BASED-ESTIMATED-PLAN
// SQLite always runs. The servers run when their BASED_TEST_* variables are set.
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdapter, type ConnectionConfig, type ExecuteOptions, type QueryChunk, type QueryExecution } from "@based/core";
import { parseDuckPlanJson } from "../../../ui/src/duckPlan";
import { parsePlanXml, type PlanOperator } from "../../../ui/src/planXml";
import { DEV_DB_AVAILABLE, devConnection, devSecret } from "./_devDb";

const env = process.env;
const T = `plan_t${process.pid}`;

const server = (engine: string, database: string | undefined, settings: Record<string, unknown>) =>
  ({ id: engine, name: engine, engine, authType: `${engine}-password`, database, settings }) as unknown as ConnectionConfig;
const mysql = (port: string | undefined) =>
  server("mysql", env.BASED_TEST_MYSQL_DB, { host: env.BASED_TEST_MYSQL_HOST, port, username: env.BASED_TEST_MYSQL_USER, tls: env.BASED_TEST_MYSQL_TLS ?? "require" });

const cases: Array<{ name: string; live: boolean; cfg: () => ConnectionConfig; secret: () => string | null }> = [
  {
    name: "SQLite",
    live: true,
    cfg: () => ({ id: "s", name: "s", engine: "sqlite", authType: "sqlite-file", database: "", settings: { path: join(mkdtempSync(join(tmpdir(), "based-plan-")), "a.db"), create: true } }) as unknown as ConnectionConfig,
    secret: () => null,
  },
  { name: "SQL Server", live: DEV_DB_AVAILABLE, cfg: () => devConnection("plan"), secret: devSecret },
  {
    name: "PostgreSQL",
    live: !!env.BASED_TEST_PG_HOST,
    cfg: () => server("postgres", env.BASED_TEST_PG_DB, { host: env.BASED_TEST_PG_HOST, port: env.BASED_TEST_PG_PORT, username: env.BASED_TEST_PG_USER, tls: env.BASED_TEST_PG_TLS ?? "require" }),
    secret: () => env.BASED_TEST_PG_PASSWORD ?? null,
  },
  { name: "MySQL", live: !!env.BASED_TEST_MYSQL_HOST, cfg: () => mysql(env.BASED_TEST_MYSQL_PORT ?? "3306"), secret: () => env.BASED_TEST_MYSQL_PASSWORD ?? null },
  { name: "MariaDB", live: !!env.BASED_TEST_MARIADB_PORT, cfg: () => mysql(env.BASED_TEST_MARIADB_PORT), secret: () => env.BASED_TEST_MYSQL_PASSWORD ?? null },
];

interface Runner {
  execute(sql: string, onChunk: (c: QueryChunk) => void, opts?: ExecuteOptions): QueryExecution;
}

async function run(runner: Runner, sql: string, opts?: ExecuteOptions) {
  const chunks: QueryChunk[] = [];
  const { status } = await runner.execute(sql, (c) => chunks.push(c), opts).completion;
  const plans = chunks.flatMap((c) => (c.type === "plan" ? [c] : []));
  return {
    status,
    plans,
    roots: plans.flatMap((p): PlanOperator[] => (p.format === "showplan-xml" ? parsePlanXml(p.xml) : parseDuckPlanJson(p.json))),
    rows: chunks.flatMap((c) => (c.type === "rows" ? c.rows : [])),
    errors: chunks.flatMap((c) => (c.type === "error" ? [c] : [])),
    messages: chunks.flatMap((c) => (c.type === "message" ? [c.text] : [])),
  };
}

const text = (op: PlanOperator): string => [op.object, op.predicate, op.logicalOp, ...op.children.map(text)].join(" ");

for (const c of cases) {
  describe.skipIf(!c.live)(`BASED-ESTIMATED-PLAN: ${c.name}`, () => {
    test("plans each statement and runs none", async () => {
      const adapter = await createAdapter(c.cfg(), c.secret);
      await adapter.connect();
      const tab = adapter.openSession!();
      try {
        await run(tab, `CREATE TABLE ${T} (id int PRIMARY KEY, n int)`);
        await run(tab, `INSERT INTO ${T} VALUES (1, 10), (2, 20)`);

        const both = await run(tab, `SELECT * FROM ${T} WHERE n > 5; DELETE FROM ${T} WHERE n > 5;`, { estimate: true });
        expect(both.errors).toEqual([]);
        expect(both.rows).toEqual([]);
        expect(both.messages).toEqual([]);
        expect(both.plans.every((p) => p.estimated)).toBe(true);
        expect(both.roots).toHaveLength(2);
        expect(text(both.roots[0]!)).toContain(T);
        expect(both.roots[0]!.actualRows).toBeNull();
        // The option must not stay on: this really runs.
        expect((await run(tab, `SELECT count(*) AS n FROM ${T}`)).rows).toEqual([[2]]);

        const bad = await run(tab, `SELECT 1 AS a;\nSELECT nope FROM ${T}`, { estimate: true });
        expect(bad.status).toBe("error");
        expect(bad.errors[0]!.message).toContain("nope");
        expect(bad.errors[0]!.textLine).toBe(2);
        expect((await run(tab, `SELECT n FROM ${T} WHERE id = 2`)).rows).toEqual([[20]]);

        // A failed estimate must not end the user's transaction.
        await tab.setMode("manual");
        await run(tab, `UPDATE ${T} SET n = 99 WHERE id = 1`);
        await run(tab, `SELECT nope FROM ${T}`, { estimate: true });
        await run(tab, `DELETE FROM ${T}`, { estimate: true });
        expect(tab.transaction.open).toBe(true);
        await tab.commit();
        await tab.setMode("auto");
        expect((await run(tab, `SELECT n FROM ${T} ORDER BY id`)).rows).toEqual([[99], [20]]);
      } finally {
        await run(tab, `DROP TABLE ${T}`);
        await tab.close();
        await adapter.disconnect();
      }
    }, 30_000);
  });
}

describe.skipIf(!DEV_DB_AVAILABLE)("BASED-ESTIMATED-PLAN: SQL Server batches", () => {
  test("a temp table of the tab counts, both sides of an IF get a plan, and CREATE PROCEDURE creates nothing", async () => {
    const adapter = await createAdapter(devConnection("plan"), devSecret);
    await adapter.connect();
    const tab = adapter.openSession!();
    try {
      await run(tab, "CREATE TABLE #t (a int)");
      const { roots, errors } = await run(tab, "DECLARE @x int = 1; IF @x = 1 SELECT a FROM #t; ELSE DELETE FROM #t;\nGO\nSELECT count(*) FROM sys.objects", { estimate: true });
      expect(errors).toEqual([]);
      expect(roots.map((r) => r.logicalOp || r.physicalOp).length).toBe(3);
      expect(roots.some((r) => /Delete/.test(r.physicalOp + r.logicalOp))).toBe(true);
      expect((await run(tab, `CREATE PROCEDURE dbo.${T}p AS SELECT 1`, { estimate: true })).status).toBe("ok");
      expect((await run(tab, `SELECT OBJECT_ID('dbo.${T}p') AS id`)).rows).toEqual([[null]]);
    } finally {
      await tab.close();
      await adapter.disconnect();
    }
  }, 30_000);
});
