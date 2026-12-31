// Traces: BASED-EXPORT-FULL, BASED-EXPORT-SQL
// SQLite always runs. The servers run when their BASED_TEST_* variables are set.
import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdapter, exportData, startServer, type ConnectionConfig, type DatabaseAdapter, type ExportSource } from "@based/core";
import { DEV_DB_AVAILABLE, devConnection, devSecret } from "./_devDb";

const env = process.env;
const dir = mkdtempSync(join(tmpdir(), "based-exportfull-"));
const P = `x${process.pid}`;
const LONG = "ab".repeat(100);

interface Case {
  name: string;
  live: boolean;
  cfg: () => ConnectionConfig;
  secret: () => string | null;
  schema: string;
  /** `T` is the table name. */
  create: string;
  rows: string;
  expected: RegExp[];
}

const server = (engine: string, database: string | undefined, settings: Record<string, unknown>) =>
  ({ id: engine, name: engine, engine, authType: `${engine}-password`, database, settings }) as unknown as ConnectionConfig;

const NASTY = `'it''s "x", \\n; ' || char(10) || 'GO'`;
const cases: Case[] = [
  {
    name: "SQLite",
    live: true,
    cfg: () => ({ id: "s", name: "s", engine: "sqlite", authType: "sqlite-file", database: "", settings: { path: join(dir, "a.db"), create: true } }) as unknown as ConnectionConfig,
    secret: () => null,
    schema: "",
    create: `CREATE TABLE T (id INTEGER PRIMARY KEY, "odd name" TEXT, big INTEGER, r REAL, b BLOB, twice INTEGER GENERATED ALWAYS AS (id * 2) STORED)`,
    rows: `INSERT INTO T VALUES (7, ${NASTY}, 9007199254740993, 0.1, x'${LONG}'), (9, NULL, NULL, NULL, x''), (10, '007', 1, 1e300, NULL)`,
    expected: [/"odd name"/, /9007199254740993/, new RegExp(`X'${LONG}'`)],
  },
  {
    name: "SQL Server",
    live: DEV_DB_AVAILABLE,
    cfg: () => devConnection("export"),
    secret: devSecret,
    schema: "dbo",
    create: `CREATE TABLE dbo.T (id int IDENTITY PRIMARY KEY, [odd name] nvarchar(max), big bigint, r float, b varbinary(max), flag bit, d2 datetime2(7), d datetime, dt date, tm time(7), o datetimeoffset(7), v rowversion, twice AS id * 2)`,
    rows: `SET IDENTITY_INSERT dbo.T ON; INSERT INTO dbo.T (id, [odd name], big, r, b, flag, d2, d, dt, tm, o) VALUES
      (7, N'it''s "x", ß→😀' + CHAR(10) + N'two', 9007199254740993, 0.1, 0x${LONG}, 1, '2026-02-03T04:05:06.1234567', '2026-02-03T04:05:06.123', '2026-02-03', '04:05:06.1234567', '2026-02-03 04:05:06.1234567 +05:30'),
      (9, NULL, NULL, NULL, 0x, 0, NULL, NULL, NULL, NULL, NULL); SET IDENTITY_INSERT dbo.T OFF`,
    expected: [/SET IDENTITY_INSERT dbo\.\w+ ON/, /1234567/, /2026-02-02 22:35:06\.1234567 \+00:00/, /N'2026-02-03T04:05:06\.123'/],
  },
  {
    name: "PostgreSQL",
    live: !!env.BASED_TEST_PG_HOST,
    cfg: () => server("postgres", env.BASED_TEST_PG_DB, { host: env.BASED_TEST_PG_HOST, port: env.BASED_TEST_PG_PORT, username: env.BASED_TEST_PG_USER, tls: env.BASED_TEST_PG_TLS ?? "require" }),
    secret: () => env.BASED_TEST_PG_PASSWORD ?? null,
    schema: "public",
    create: `CREATE TABLE T (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, "Odd Name" text, big numeric(30,5), r float8, b bytea, flag bool, at timestamptz, tags text[], j jsonb, wait interval, twice int GENERATED ALWAYS AS (id * 2) STORED)`,
    rows: `INSERT INTO T (id, "Odd Name", big, r, b, flag, at, tags, j, wait) OVERRIDING SYSTEM VALUE VALUES
      (7, E'it''s "x", \\\\n\\nß😀', 1234567890123456789012345.12345, 'NaN', '\\x${LONG}', true, '2026-02-03 04:05:06.123456+02', '{a,"b,c"}', '{"k": [1, "it''s"]}', '1 day 2 hours'),
      (9, NULL, NULL, '-Infinity', '', false, NULL, NULL, NULL, NULL)`,
    expected: [/OVERRIDING SYSTEM VALUE/, /1234567890123456789012345\.12345,/],
  },
  ...([["MySQL", env.BASED_TEST_MYSQL_PORT ?? "3306"], ["MariaDB", env.BASED_TEST_MARIADB_PORT]] as const).map(([name, port]): Case => ({
    name,
    live: !!env.BASED_TEST_MYSQL_HOST && !!port,
    cfg: () => server("mysql", env.BASED_TEST_MYSQL_DB, { host: env.BASED_TEST_MYSQL_HOST, port, username: env.BASED_TEST_MYSQL_USER, tls: env.BASED_TEST_MYSQL_TLS ?? "require" }),
    secret: () => env.BASED_TEST_MYSQL_PASSWORD ?? null,
    schema: "",
    create: `CREATE TABLE T (id int AUTO_INCREMENT PRIMARY KEY, \`odd name\` text, big bigint unsigned, r double, b blob, bits bit(4), at datetime(6), z int(5) zerofill, twice int GENERATED ALWAYS AS (z * 2) STORED) CHARACTER SET utf8mb4`,
    rows: `INSERT INTO T (id, \`odd name\`, big, r, b, bits, at, z) VALUES (7, 'it''s "x", \\\\n\\nß😀', 18446744073709551615, 0.1, X'${LONG}', b'0101', '2026-02-03 04:05:06.123456', 42), (9, NULL, NULL, NULL, X'', NULL, NULL, NULL)`,
    expected: [/18446744073709551615/, new RegExp(`X'${LONG}'`)],
  })),
];

async function run(adapter: DatabaseAdapter, sql: string): Promise<void> {
  const errors: string[] = [];
  await adapter.execute(sql, (c) => void (c.type === "error" && errors.push(c.message))).completion;
  if (errors.length > 0) throw new Error(errors.join("\n"));
}

for (const c of cases) {
  describe.skipIf(!c.live)(`BASED-EXPORT-SQL: ${c.name}`, () => {
    test("the INSERT script puts every value into a second table", async () => {
      const adapter = await createAdapter(c.cfg(), c.secret);
      const [a, b] = [`${P}a`, `${P}b`];
      const named = (sql: string, table: string) => sql.replace(/\bT\b/g, table);
      try {
        await adapter.connect();
        for (const t of [a, b]) await run(adapter, named(c.create, t));
        await run(adapter, named(c.rows, a));
        const script = join(dir, `${c.name}.sql`);
        const source = (table: string): ExportSource => ({ kind: "table", schema: c.schema, table });
        await exportData(adapter, source(a), "sql", script);
        const sql = readFileSync(script, "utf8");
        for (const pattern of c.expected) expect(sql).toMatch(pattern);
        await run(adapter, sql.replaceAll(a, b));

        // rowversion is the only column that must differ.
        const jsonl = async (table: string, extra: object = {}) => {
          const file = join(dir, `${table}.jsonl`);
          await exportData(adapter, { ...source(table), ...extra } as ExportSource, "jsonl", file);
          return readFileSync(file, "utf8").trim().split("\n").map((line) => ({ ...JSON.parse(line), v: 0 }));
        };
        const original = await jsonl(a);
        expect(original.length).toBeGreaterThan(1);
        expect(original[0].b).toBe(`0x${LONG}`);
        expect(await jsonl(b)).toEqual(original);
        // A filter makes the export read pages, and those must carry the same values.
        expect(await jsonl(a, { filters: [{ column: "id", op: "eq", value: 7 }] })).toEqual([original[0]]);
      } finally {
        for (const t of [a, b]) await run(adapter, `DROP TABLE ${c.schema ? `${c.schema}.` : ""}${t}`).catch(() => {});
        await adapter.disconnect();
      }
    }, 30_000);
  });
}

describe("BASED-EXPORT-FULL: over HTTP", () => {
  const TOKEN = "export-full-spec-token";
  const app = startServer({ token: TOKEN, dbPath: join(dir, "app.db"), agentDbPath: join(dir, "agent.db") });
  const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
  const post = (path: string, body: unknown, signal?: AbortSignal) => fetch(`${app.url}${path}`, { method: "POST", headers, body: JSON.stringify(body), signal });
  const file = join(dir, "many.db");
  const db = new Database(file, { create: true });
  db.exec("CREATE TABLE n (id INTEGER PRIMARY KEY, t TEXT); WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 60000) INSERT INTO n SELECT i, 'row ' || i FROM c");
  db.close();
  const sid = "export-spec";
  const query = (path: string) => `${path}?sid=${sid}`;
  afterAll(() => app.stop());

  /** The part of the shell that answers the save dialog. */
  async function answerDialog(path: string | null): Promise<{ defaultName: string }> {
    const abort = new AbortController();
    const res = await fetch(`${app.url}/api/shell/dialogs`, { headers, signal: abort.signal });
    const reader = res.body!.getReader();
    let text = "";
    for (;;) {
      text += new TextDecoder().decode((await reader.read()).value);
      const m = /^data: (.*)$/m.exec(text);
      if (!m) continue;
      const request = JSON.parse(m[1]!) as { id: string; defaultName: string };
      await post("/api/shell/dialog-result", { id: request.id, path });
      setTimeout(() => abort.abort(), 50);
      return request;
    }
  }

  const chunks = async (res: Response) => (await res.text()).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);

  test("writes every row past the grid's cap, and refuses a query that writes", async () => {
    const saved = await (await post("/api/connections", { name: "many", engine: "sqlite", authType: "sqlite-file", settings: { path: file } })).json() as { id: string };
    expect((await post(query("/api/session/connect"), { connectionId: saved.id })).status).toBe(200);
    const target = join(dir, "many.csv");
    const dialog = answerDialog(target);
    await Bun.sleep(100);
    const res = await post(query("/api/export/full"), { source: { kind: "sql", sql: "SELECT 1 AS one; SELECT * FROM n", result: 1 }, format: "csv", name: "a/b" });
    const got = await chunks(res);
    expect((await dialog).defaultName).toBe("a_b.csv");
    expect(got[0]).toEqual({ type: "start", path: target });
    expect(got.at(-1)).toMatchObject({ type: "done", rows: 60000 });
    const lines = readFileSync(target, "utf8").split("\r\n");
    expect([lines[0], lines[60000], lines.length]).toEqual(["id,t", "60000,row 60000", 60002]);

    // Traces: BASED-QUERY-PARAMS — the export runs the query again, so it needs the same values.
    const few = join(dir, "few.csv");
    const again = answerDialog(few);
    await Bun.sleep(100);
    const bound = { kind: "sql", sql: "SELECT id FROM n WHERE t = :t", params: { t: "row 7" } };
    expect((await chunks(await post(query("/api/export/full"), { source: bound, format: "csv", name: "few" }))).at(-1)).toMatchObject({ type: "done", rows: 1 });
    await again;
    expect(readFileSync(few, "utf8")).toBe("id\r\n7\r\n");

    const refused = await post(query("/api/export/full"), { source: { kind: "sql", sql: "DELETE FROM n" }, format: "csv", name: "x" });
    expect(refused.status).toBe(400);
  }, 20_000);

  test("cancel stops the query, removes the part, and keeps the old file", async () => {
    const target = join(dir, "old.jsonl");
    writeFileSync(target, "old");
    const dialog = answerDialog(target);
    await Bun.sleep(100);
    const abort = new AbortController();
    const endless = "WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c) SELECT i FROM c";
    const res = await post(query("/api/export/full"), { source: { kind: "sql", sql: endless }, format: "jsonl", name: "x" }, abort.signal);
    await dialog;
    const reader = res.body!.getReader();
    let text = "";
    while (!text.includes("progress")) text += new TextDecoder().decode((await reader.read()).value);
    expect(existsSync(`${target}.part`)).toBe(true);
    abort.abort();
    for (let i = 0; i < 100 && existsSync(`${target}.part`); i++) await Bun.sleep(50);
    expect(existsSync(`${target}.part`)).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("old");
  }, 20_000);
});
