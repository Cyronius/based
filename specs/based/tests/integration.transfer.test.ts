// Traces: BASED-TRANSFER, BASED-TRANSFER-TYPES, BASED-TRANSFER-PLAN
// SQLite always runs. The servers run when their BASED_TEST_* variables are set.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdapter, planTransfer, transferTables, type ConnectionConfig, type DatabaseAdapter, type WireValue } from "@based/core";
import { DEV_DB_AVAILABLE, devConnection, devSecret } from "./_devDb";

const env = process.env;
const A = `tr_a${process.pid}`;
const server = (engine: string, database: string | undefined, settings: Record<string, unknown>) =>
  ({ id: engine, name: engine, engine, authType: `${engine}-password`, database, settings }) as unknown as ConnectionConfig;
const mysql = (port: string | undefined) =>
  server("mysql", env.BASED_TEST_MYSQL_DB, { host: env.BASED_TEST_MYSQL_HOST, port, username: env.BASED_TEST_MYSQL_USER, tls: env.BASED_TEST_MYSQL_TLS ?? "require" });
const pg = (port: string | undefined) =>
  server("postgres", env.BASED_TEST_PG_DB, { host: env.BASED_TEST_PG_HOST, port, username: env.BASED_TEST_PG_USER, tls: env.BASED_TEST_PG_TLS ?? "require" });
const sqlite = () =>
  ({ id: "s", name: "s", engine: "sqlite", authType: "sqlite-file", database: "", settings: { path: join(mkdtempSync(join(tmpdir(), "based-tr-")), "a.db"), create: true } }) as unknown as ConnectionConfig;

const HARD = `ż'\\n "q" 😀 -- x`;
const text = (prefix: string, slash = "\\") => `${prefix}'${HARD.replaceAll("'", "''").replaceAll("\\", slash)}'`;
const uuid = "6f9619ff-8b86-d011-b42d-00c04fc964ff";
const values = (yes: string, name: string, bytes: string) =>
  `(7, ${yes}, 200, 9007199254740993, 1234567890.12345, 1.5e300, ${name}, '${"long ".repeat(3)}', '2026-02-03', '2026-02-03 04:05:06.123456', ${bytes}, '${uuid}'), (9, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`;
const names = "id, flag, small, big, amount, ratio, name, note, d, stamp, bytes, guid";

const engines = [
  {
    name: "SQLite", live: true, cfg: sqlite, secret: () => null, schema: "",
    ddl: "id INTEGER PRIMARY KEY AUTOINCREMENT, flag BOOLEAN, small SMALLINT, big BIGINT, amount DECIMAL(20,5), ratio REAL, name VARCHAR(50), note TEXT, d DATE, stamp DATETIME, bytes BLOB, guid TEXT",
    rows: [`INSERT INTO T (${names}) VALUES ${values("1", text(""), "x'00ff'")}`],
  },
  {
    name: "SQL Server", live: DEV_DB_AVAILABLE, cfg: () => devConnection("transfer"), secret: devSecret, schema: "dbo",
    ddl: "id int IDENTITY PRIMARY KEY, flag bit, small tinyint, big bigint, amount decimal(20,5), ratio float, name nvarchar(50), note varchar(max), d date, stamp datetime2(6), bytes varbinary(10), guid uniqueidentifier",
    rows: ["SET IDENTITY_INSERT T ON", `INSERT INTO T (${names}) VALUES ${values("1", text("N"), "0x00ff")}`, "SET IDENTITY_INSERT T OFF"],
  },
  {
    name: "PostgreSQL", live: !!env.BASED_TEST_PG_HOST, cfg: () => pg(env.BASED_TEST_PG_PORT), secret: () => env.BASED_TEST_PG_PASSWORD ?? null, schema: "public",
    ddl: "id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, flag boolean, small smallint, big bigint, amount numeric(20,5), ratio double precision, name varchar(50), note text, d date, stamp timestamp, bytes bytea, guid uuid",
    rows: [`INSERT INTO T (${names}) OVERRIDING SYSTEM VALUE VALUES ${values("true", text(""), "'\\x00ff'")}`],
  },
  ...([["MySQL", env.BASED_TEST_MYSQL_HOST, env.BASED_TEST_MYSQL_PORT ?? "3306"], ["MariaDB", env.BASED_TEST_MARIADB_PORT, env.BASED_TEST_MARIADB_PORT]] as const).map(([name, live, port]) => ({
    name, live: !!live, cfg: () => mysql(port), secret: () => env.BASED_TEST_MYSQL_PASSWORD ?? null, schema: "",
    ddl: "id int AUTO_INCREMENT PRIMARY KEY, flag tinyint(1), small tinyint unsigned, big bigint, amount decimal(20,5), ratio double, name varchar(50) character set utf8mb4, note longtext, d date, stamp datetime(6), bytes varbinary(10), guid char(36)",
    rows: [`INSERT INTO T (${names}) VALUES ${values("1", text("", "\\\\"), "x'00ff'")}`],
  })),
];
type Engine = (typeof engines)[number];

/** One spelling for the same value on every engine. */
function plain(v: WireValue): string | null {
  if (v === null) return null;
  if (typeof v === "object") return JSON.stringify(v.preview);
  if (typeof v === "boolean") return v ? "1" : "0";
  return String(v).replace(/ 00:00:00\.000$/, "").replace(/(:\d\d\.\d*?)0+$/, "$1").replace(/^[\dA-F]{8}-[\dA-F-]+$/, (g) => g.toLowerCase());
}

async function connect(e: { cfg: () => ConnectionConfig; secret: () => string | null }) {
  const adapter = await createAdapter(e.cfg(), e.secret);
  await adapter.connect();
  return adapter;
}
async function run(adapter: DatabaseAdapter, sql: string): Promise<WireValue[][]> {
  const rows: WireValue[][] = [];
  const errors: string[] = [];
  const tab = adapter.openSession!();
  await tab.execute(sql, (c) => (c.type === "error" ? errors.push(c.message) : c.type === "rows" ? rows.push(...c.rows) : 0), { fullValues: true }).completion;
  await tab.close();
  if (errors.length > 0) throw new Error(`${errors.join("; ")}\n${sql.slice(0, 500)}`);
  return rows;
}
const tidy = async (adapter: DatabaseAdapter, ...tables: string[]) => {
  for (const t of tables) await run(adapter, `DROP TABLE IF EXISTS ${t}`).catch(() => {});
};

const open = new Map<string, DatabaseAdapter>();
beforeAll(async () => {
  await Promise.all(
    engines.filter((e) => e.live).map(async (e) => {
      const adapter = await connect(e);
      open.set(e.name, adapter);
      await run(adapter, `CREATE TABLE ${A} (${e.ddl})`);
      await run(adapter, e.rows.join(";\n").replaceAll(" T ", ` ${A} `));
    }),
  );
}, 60_000);
afterAll(async () => {
  for (const [, adapter] of open) {
    await tidy(adapter, A);
    await adapter.disconnect();
  }
}, 60_000);

for (const from of engines) {
  for (const to of engines) {
    test.skipIf(!from.live || !to.live)(`BASED-TRANSFER: ${from.name} to ${to.name}, every value arrives`, async () => {
      const [source, target] = [open.get(from.name)!, open.get(to.name)!];
      const name = `tr_${engines.indexOf(from)}${engines.indexOf(to)}_${process.pid}`;
      try {
        const result = await transferTables(source, target, to.schema, [{ schema: from.schema, name: A, target: name }], { whenExists: "skip" });
        expect(result).toEqual([{ name: A, target: name, rows: 2, outcome: "copied", error: null }]);
        const read = async (a: DatabaseAdapter, t: string) => (await run(a, `SELECT * FROM ${t} ORDER BY id`)).map((r) => r.map(plain));
        const wanted = await read(source, A);
        expect(await read(target, name)).toEqual(wanted);
        expect(wanted[0]!.slice(6, 7)).toEqual([HARD]);
        const columns = await target.getTableColumns(to.schema, name);
        expect(columns.filter((c) => c.isPrimaryKey).map((c) => c.name)).toEqual(["id"]);
        // The next number follows the copied rows.
        await run(target, `INSERT INTO ${name} (small) VALUES (1)`);
        expect((await run(target, `SELECT max(id) FROM ${name}`))[0]!.map(String)).toEqual(["10"]);
      } finally {
        await tidy(target, name);
      }
    }, 30_000);
  }
}

const live = (name: string) => engines.find((e) => e.name === name)!;
const both = (a: string, b: string) => !live(a).live || !live(b).live;

async function copied(...args: Parameters<typeof transferTables>): Promise<void> {
  expect((await transferTables(...args)).map((r) => r.error)).toEqual([null]);
}

test.skipIf(both("SQL Server", "PostgreSQL"))("BASED-TRANSFER-TYPES: SQL Server keeps long decimals, money, offsets, and times on the way out", async () => {
  const [source, target] = [open.get("SQL Server")!, open.get("PostgreSQL")!];
  const t = `tr_x${process.pid}`;
  try {
    await run(source, `CREATE TABLE ${t} (d decimal(38,8), m money, o datetimeoffset(3), t time(7), r real, x xml, v rowversion, ch char(4));
      INSERT INTO ${t} (d, m, o, t, r, x, ch) VALUES (123456789012345678901234567890.12345678, 12.3456, '2026-02-03T04:05:06.123+05:30', '04:05:06.1234567', 0.1, '<a>1</a>', 'ab')`);
    const [plan] = await planTransfer(source, target, "public", [{ schema: "dbo", name: t, target: t }]);
    expect(plan!.columns.map((c) => c.type)).toEqual(["numeric(38,8)", "numeric(19,4)", "timestamp with time zone", "time without time zone", "real", "text", "bytea", "character varying(4)"]);
    await copied(source, target, "public", [{ schema: "dbo", name: t, target: t }], { whenExists: "skip" });
    expect(await run(target, `SELECT d::text, m::text, (o AT TIME ZONE 'UTC')::text, t::text, r, x, length(v) FROM ${t}`)).toEqual([["123456789012345678901234567890.12345678", "12.3456", "2026-02-02 22:35:06.123", "04:05:06.123456", 0.1, "<a>1</a>", 8]]);

    const back = `${t}_b`;
    await copied(target, source, "dbo", [{ schema: "public", name: t, target: back }], { whenExists: "skip" });
    expect(await run(source, `SELECT CONVERT(varchar(60), d), CONVERT(varchar(40), m), CONVERT(varchar(40), o AT TIME ZONE 'UTC', 121) FROM ${back}`)).toEqual([["123456789012345678901234567890.12345678", "12.3456", "2026-02-02 22:35:06.1230000 +00:00"]]);
    // The same engine keeps the offset and the declared types.
    const again = `${t}_c`;
    await copied(source, source, "dbo", [{ schema: "dbo", name: t, target: again }], { whenExists: "skip" });
    expect(await run(source, `SELECT CONVERT(varchar(40), o, 121), CONVERT(varchar(60), d) FROM ${again}`)).toEqual([["2026-02-03 04:05:06.123 +05:30", "123456789012345678901234567890.12345678"]]);
  } finally {
    await tidy(source, t, `${t}_b`, `${t}_c`);
    await tidy(target, t);
  }
}, 30_000);

test.skipIf(both("PostgreSQL", "MySQL"))("BASED-TRANSFER-TYPES: PostgreSQL arrays, JSON, and offsets reach MySQL, and MySQL floats keep their digits", async () => {
  const [source, target] = [open.get("PostgreSQL")!, open.get("MySQL")!];
  const t = `tr_y${process.pid}`;
  try {
    await run(source, `CREATE TABLE ${t} (code text PRIMARY KEY, tags text[], j jsonb, at timestamptz, n numeric, m money); INSERT INTO ${t} VALUES ('k', '{a,b}', '{"a": "ż\\\\"}', '2026-02-03 04:05:06.5+02', 1.23456789012, '1234.5')`);
    const [plan] = await planTransfer(source, target, "", [{ schema: "public", name: t, target: t }]);
    expect(plan!.columns.map((c) => [c.type, c.note])).toEqual([["varchar(255)", null], ["longtext", null], ["json", null], ["datetime(6)", "converted to UTC"], ["decimal(38,10)", "rounded to 10 digits after the point"], ["decimal(19,4)", null]]);
    const result = await transferTables(source, target, "", [{ schema: "public", name: t, target: t, types: { code: "varchar(10)" } }], { whenExists: "skip" });
    expect(result[0]!.error).toBeNull();
    expect((await target.getTableDesign!("", t)).columns[0]!.type).toBe("varchar(10)");
    expect(await run(target, `SELECT code, tags, JSON_UNQUOTE(JSON_EXTRACT(j, '$.a')), CAST(at AS CHAR), CAST(n AS CHAR), CAST(m AS CHAR) FROM ${t}`)).toEqual([["k", "{a,b}", "ż\\", "2026-02-03 02:05:06.500000", "1.2345678901", "1234.5000"]]);

    await run(target, `CREATE TABLE ${t}_f (f float); INSERT INTO ${t}_f VALUES (1234567.875)`);
    await copied(target, source, "public", [{ schema: "", name: `${t}_f`, target: `${t}_f` }], { whenExists: "skip" });
    expect(await run(source, `SELECT f::float8 FROM ${t}_f`)).toEqual([[1234567.875]]);
  } finally {
    await tidy(source, t, `${t}_f`);
    await tidy(target, t, `${t}_f`);
  }
}, 30_000);

for (const to of engines) {
  test.skipIf(!to.live)(`BASED-TRANSFER: ${to.name} as the target adds, replaces, or leaves rows, and a failed or cancelled copy changes nothing`, async () => {
    const target = open.get(to.name)!;
    const source = await connect(engines[0]!);
    const t = `tr_m${process.pid}`;
    const count = async () => Number((await run(target, `SELECT count(*) FROM ${t}`))[0]![0]);
    const copy = (whenExists: "skip" | "append" | "replace", signal?: AbortSignal, onProgress?: (p: { phase: string; rows: number }) => void) =>
      transferTables(source, target, to.schema, [{ schema: "", name: "src", target: t }], { whenExists, signal, onProgress }).then((r) => [r[0]!.outcome, r[0]!.rows, r[0]!.error] as const);
    try {
      await run(source, "CREATE TABLE src (A INTEGER, extra TEXT, b VARCHAR(20)); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1500) INSERT INTO src SELECT i, 'e', 'v' || i FROM n");
      await run(target, `CREATE TABLE ${t} (a ${to.name === "SQLite" ? "INTEGER CHECK (a < 100000)" : "int"} NOT NULL, b varchar(20))`);
      await run(target, `INSERT INTO ${t} VALUES (0, 'old')`);

      const [plan] = await planTransfer(source, target, to.schema, [{ schema: "", name: "src", target: t }]);
      expect([plan!.exists, plan!.columns.map((c) => [c.name, c.target, c.note])]).toEqual([true, [["A", "a", null], ["extra", null, "the target has no such column"], ["b", "b", null]]]);
      expect(await copy("skip")).toEqual(["skipped", 0, null]);
      expect(await copy("append")).toEqual(["copied", 1500, null]);
      expect(await count()).toBe(1501);
      expect(await copy("replace")).toEqual(["copied", 1500, null]);
      expect(await count()).toBe(1500);

      // The last row is wrong, so the earlier batches and the DELETE must come back too.
      await run(source, "INSERT INTO src VALUES (NULL, 'e', 'bad')");
      const [outcome, , error] = await copy("replace");
      expect([outcome, /null/i.test(error!)]).toEqual(["failed", true]);
      expect(await count()).toBe(1500);

      const stop = new AbortController();
      expect(await copy("replace", stop.signal, (p) => p.phase === "write" && p.rows >= 300 && stop.abort())).toEqual(["cancelled", 0, null]);
      expect(await count()).toBe(1500);

      // A new table goes away again when its rows fail.
      await run(target, `DROP TABLE ${t}`);
      const failed = await transferTables(source, target, to.schema, [{ schema: "", name: "src", target: t, types: { b: to.name === "SQLite" ? "TEXT, CHECK (b <> 'bad')" : "int" } }], { whenExists: "skip" });
      expect(failed[0]!.outcome).toBe("failed");
      expect((await target.listObjects()).some((o) => o.name === t)).toBe(false);
    } finally {
      await tidy(target, t);
      await source.disconnect();
    }
  }, 30_000);
}

test("BASED-TRANSFER: a large table goes through a temporary file, and parents go before children", async () => {
  const [source, target] = [await connect(engines[0]!), await connect(engines[0]!)];
  try {
    await run(source, `CREATE TABLE child (id INTEGER PRIMARY KEY, p INT REFERENCES parent(id)); CREATE TABLE parent (id INTEGER PRIMARY KEY, pad TEXT);
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 60000) INSERT INTO parent SELECT i, printf('%0400d', i) FROM n; INSERT INTO child VALUES (1, 60000)`);
    await run(target, "CREATE TABLE parent (id INTEGER PRIMARY KEY, pad TEXT); CREATE TABLE child (id INTEGER PRIMARY KEY, p INT REFERENCES parent(id))");
    const seen: string[] = [];
    const result = await transferTables(source, target, "", ["child", "parent"].map((name) => ({ schema: "", name, target: name })), { whenExists: "append", onProgress: (p) => void seen.push(p.phase) });
    expect(result.map((r) => [r.name, r.rows, r.error])).toEqual([["parent", 60000, null], ["child", 1, null]]);
    expect(await run(target, "SELECT count(*), sum(id), sum(length(pad)), max(pad) FROM parent")).toEqual([[60000, 1800030000, 24000000, "60000".padStart(400, "0")]]);
    expect(new Set(seen)).toEqual(new Set(["read", "write"]));
  } finally {
    await source.disconnect();
    await target.disconnect();
  }
}, 60_000);
