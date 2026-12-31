// Traces: BASED-EXPLORER-CATALOG
// SQLite always runs. The servers run when their BASED_TEST_* variables are set.
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdapter, startServer, type CatalogKind, type CatalogObject, type ConnectionConfig, type DatabaseAdapter } from "@based/core";
import { DEV_DB_AVAILABLE, devConnection, devSecret } from "./_devDb";

const env = process.env;
const T = `cat_t${process.pid}`;
const server = (engine: string, database: string | undefined, settings: Record<string, unknown>) =>
  ({ id: engine, name: engine, engine, authType: `${engine}-password`, database, settings }) as unknown as ConnectionConfig;
const mysql = (port: string | undefined) =>
  server("mysql", env.BASED_TEST_MYSQL_DB, { host: env.BASED_TEST_MYSQL_HOST, port, username: env.BASED_TEST_MYSQL_USER, tls: env.BASED_TEST_MYSQL_TLS ?? "require" });

interface Case {
  name: string;
  live: boolean;
  cfg: () => ConnectionConfig;
  secret: () => string | null;
  setup: string[];
  cleanup: string[];
  /** name → [kind, table, detail, text that CREATE must have] */
  expected: Record<string, [CatalogKind, string | null, string | null, string]>;
  /** Made by a key, so not in the list. */
  hidden: string[];
}

const MYSQL_SETUP = [
  `CREATE TABLE ${T} (id int PRIMARY KEY, a varchar(100), b int)`,
  `CREATE INDEX \`${T} ix\` ON ${T} (a(10), b DESC)`,
  `CREATE UNIQUE INDEX ${T}_u ON ${T} (b) COMMENT 'one, each'`,
  `CREATE TRIGGER ${T}_tr BEFORE INSERT ON ${T} FOR EACH ROW BEGIN SET NEW.b = 1; SET NEW.a = 'x;y'; END`,
];
const MYSQL_EXPECTED: Case["expected"] = {
  [`${T} ix`]: ["index", T, "btree", "(`a`(10),`b`"],
  [`${T}_u`]: ["index", T, "unique btree", "COMMENT 'one, each'"],
  [`${T}_tr`]: ["trigger", T, null, "SET NEW.a = 'x;y'"],
};

const cases: Case[] = [
  {
    name: "SQLite",
    live: true,
    cfg: () => ({ id: "s", name: "s", engine: "sqlite", authType: "sqlite-file", database: "", settings: { path: join(mkdtempSync(join(tmpdir(), "based-catalog-")), "a.db"), create: true } }) as unknown as ConnectionConfig,
    secret: () => null,
    setup: [
      `CREATE TABLE ${T} (id INTEGER PRIMARY KEY, a TEXT UNIQUE, b INT)`,
      `CREATE INDEX "${T} ix" ON ${T} (lower(a), b DESC) WHERE b > 0`,
      `CREATE UNIQUE INDEX ${T}_u ON ${T} (b)`,
      `CREATE TRIGGER ${T}_tr AFTER INSERT ON ${T} BEGIN UPDATE ${T} SET b = 1; DELETE FROM ${T} WHERE a = 'x;y'; END`,
    ],
    cleanup: [`DROP TABLE ${T}`],
    expected: { [`${T} ix`]: ["index", T, null, "WHERE b > 0"], [`${T}_u`]: ["index", T, "unique", "(b)"], [`${T}_tr`]: ["trigger", T, null, "'x;y'"] },
    hidden: [`sqlite_autoindex_${T}_1`],
  },
  {
    name: "SQL Server",
    live: DEV_DB_AVAILABLE,
    cfg: () => devConnection("catalog"),
    secret: devSecret,
    setup: [
      `CREATE TABLE dbo.${T} (id int CONSTRAINT ${T}_pk PRIMARY KEY, a nvarchar(100), b int CONSTRAINT ${T}_uq UNIQUE)`,
      `CREATE INDEX [${T} ix] ON dbo.${T} (a, b DESC) INCLUDE (id) WHERE (b > 0)`,
      `CREATE NONCLUSTERED COLUMNSTORE INDEX ${T}_cs ON dbo.${T} (a, b)`,
      `CREATE TRIGGER dbo.${T}_tr ON dbo.${T} AFTER INSERT AS SELECT 'x;y'`,
      `CREATE SEQUENCE dbo.${T}_sq AS decimal(12, 0) START WITH 5 INCREMENT BY -2 MINVALUE -100 MAXVALUE 10 CYCLE NO CACHE`,
      `CREATE SYNONYM dbo.${T}_sy FOR dbo.${T}`,
      `CREATE TYPE dbo.${T}_al FROM nvarchar(40) NOT NULL`,
      `CREATE TYPE dbo.${T}_tt AS TABLE (id int NOT NULL PRIMARY KEY, code varchar(9) DEFAULT ('a') CHECK (code <> 'z'), INDEX ix_code (code))`,
    ],
    cleanup: [`DROP SYNONYM IF EXISTS dbo.${T}_sy`, `DROP TABLE dbo.${T}`, `DROP SEQUENCE IF EXISTS dbo.${T}_sq`, `DROP TYPE IF EXISTS dbo.${T}_al`, `DROP TYPE IF EXISTS dbo.${T}_tt`],
    expected: {
      [`${T} ix`]: ["index", T, "nonclustered", "INCLUDE ([id]) WHERE ([b]>(0))"],
      [`${T}_cs`]: ["index", T, "nonclustered columnstore", "([a], [b])"],
      [`${T}_tr`]: ["trigger", T, null, "'x;y'"],
      [`${T}_sq`]: ["sequence", null, "decimal", "INCREMENT BY -2"],
      [`${T}_sy`]: ["synonym", null, `[dbo].[${T}]`, "FOR"],
      [`${T}_al`]: ["type", null, "nvarchar", "FROM nvarchar(40) NOT NULL"],
      [`${T}_tt`]: ["type", null, "table", "PRIMARY KEY CLUSTERED"],
    },
    hidden: [`${T}_pk`, `${T}_uq`],
  },
  {
    name: "PostgreSQL",
    live: !!env.BASED_TEST_PG_HOST,
    cfg: () => server("postgres", env.BASED_TEST_PG_DB, { host: env.BASED_TEST_PG_HOST, port: env.BASED_TEST_PG_PORT, username: env.BASED_TEST_PG_USER, tls: env.BASED_TEST_PG_TLS ?? "require" }),
    secret: () => env.BASED_TEST_PG_PASSWORD ?? null,
    setup: [
      `CREATE TABLE ${T} (id serial PRIMARY KEY, a text UNIQUE, b int, c int GENERATED ALWAYS AS IDENTITY)`,
      `CREATE INDEX "${T} ix" ON ${T} (lower(a), b DESC) WHERE b > 0`,
      `CREATE UNIQUE INDEX ${T}_u ON ${T} (b)`,
      `CREATE FUNCTION ${T}_f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$`,
      `CREATE TRIGGER ${T}_tr BEFORE UPDATE OF a ON ${T} FOR EACH ROW WHEN (OLD.a IS DISTINCT FROM NEW.a) EXECUTE FUNCTION ${T}_f()`,
      `CREATE SEQUENCE ${T}_sq AS integer START 5 INCREMENT -2 MINVALUE -100 MAXVALUE 10 CYCLE CACHE 3`,
      `CREATE TYPE ${T}_en AS ENUM ('new', 'it''s done')`,
      `CREATE TYPE ${T}_co AS ("Full Name" text, price numeric(10,2))`,
      `CREATE DOMAIN ${T}_do AS varchar(20) COLLATE "C" DEFAULT 'a' NOT NULL CONSTRAINT short CHECK (length(VALUE) < 9)`,
      `CREATE TYPE ${T}_ra AS RANGE (SUBTYPE = float8, SUBTYPE_DIFF = float8mi)`,
    ],
    cleanup: [`DROP TABLE ${T}`, `DROP FUNCTION ${T}_f`, `DROP SEQUENCE IF EXISTS ${T}_sq`, `DROP TYPE IF EXISTS ${T}_en, ${T}_co, ${T}_ra`, `DROP DOMAIN IF EXISTS ${T}_do`],
    expected: {
      [`${T} ix`]: ["index", T, "btree", "WHERE (b > 0)"],
      [`${T}_u`]: ["index", T, "unique btree", "UNIQUE"],
      [`${T}_tr`]: ["trigger", T, null, "UPDATE OF a"],
      [`${T}_sq`]: ["sequence", null, "integer", "INCREMENT BY -2"],
      [`${T}_en`]: ["type", null, "enum", "'it''s done'"],
      [`${T}_co`]: ["type", null, "composite", `"Full Name" text`],
      [`${T}_do`]: ["type", null, "domain", "CONSTRAINT short CHECK"],
      [`${T}_ra`]: ["type", null, "range", "SUBTYPE_DIFF = float8mi"],
    },
    hidden: [`${T}_pkey`, `${T}_a_key`, `${T}_c_seq`, T],
  },
  {
    name: "MySQL",
    live: !!env.BASED_TEST_MYSQL_HOST,
    cfg: () => mysql(env.BASED_TEST_MYSQL_PORT ?? "3306"),
    secret: () => env.BASED_TEST_MYSQL_PASSWORD ?? null,
    setup: [...MYSQL_SETUP, `CREATE INDEX ${T}_fx ON ${T} ((b + 1))`],
    cleanup: [`DROP TABLE ${T}`],
    expected: { ...MYSQL_EXPECTED, [`${T}_fx`]: ["index", T, "btree", "((`b` + 1))"] },
    hidden: ["PRIMARY"],
  },
  {
    name: "MariaDB",
    live: !!env.BASED_TEST_MARIADB_PORT,
    cfg: () => mysql(env.BASED_TEST_MARIADB_PORT),
    secret: () => env.BASED_TEST_MYSQL_PASSWORD ?? null,
    setup: [...MYSQL_SETUP, `CREATE SEQUENCE ${T}_sq START WITH 5 INCREMENT BY 3`],
    cleanup: [`DROP TABLE ${T}`, `DROP SEQUENCE IF EXISTS ${T}_sq`],
    expected: { ...MYSQL_EXPECTED, [`${T}_sq`]: ["sequence", null, null, "increment by 3"] },
    hidden: ["PRIMARY"],
  },
];

const listAll = async (a: DatabaseAdapter): Promise<CatalogObject[]> => (await Promise.all(a.capabilities.catalog!.map((k) => a.listCatalog!(k)))).flat();

for (const c of cases) {
  test.skipIf(!c.live)(`BASED-EXPLORER-CATALOG: ${c.name} lists each object, and its script makes the same object again`, async () => {
    const adapter = await createAdapter(c.cfg(), c.secret);
    await adapter.connect();
    const tab = adapter.openSession!();
    const run = async (sql: string) => {
      const errors: string[] = [];
      await tab.execute(sql, (chunk) => chunk.type === "error" && errors.push(chunk.message)).completion;
      if (errors.length > 0) throw new Error(`${errors.join("\n")}\n${sql}`);
    };
    try {
      for (const sql of c.setup) await run(sql);
      const before = await listAll(adapter);
      for (const name of c.hidden) expect(before.map((o) => o.name)).not.toContain(name);
      for (const [name, [type, table, detail, text]] of Object.entries(c.expected)) {
        const object = before.find((o) => o.name === name)!;
        expect(object).toEqual({ type, schema: expect.any(String), name, table, detail } as CatalogObject);
        const { create, drop } = await adapter.catalogDdl!(object);
        expect(create).toContain(text);
        await run(drop);
        expect((await adapter.listCatalog!(type)).some((o) => o.name === name)).toBe(false);
        await run(create);
        expect(await adapter.catalogDdl!(object)).toEqual({ create, drop });
      }
      expect(await listAll(adapter)).toEqual(before);
      const serial = before.find((o) => o.name === `${T}_id_seq`);
      if (serial) expect((await adapter.catalogDdl!(serial)).create).toContain(`OWNED BY public.${T}.id;`);
    } finally {
      for (const sql of c.cleanup) await run(sql).catch(() => {});
      await tab.close();
      await adapter.disconnect();
    }
  }, 60_000);
}

test("BASED-EXPLORER-CATALOG, BASED-SCRIPT-API: the routes, and a script of two objects that the engine accepts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "based-catalog-api-"));
  const host = startServer({ token: "cat", dbPath: join(dir, "app.db"), agentDbPath: join(dir, "agent.db") });
  const call = async (path: string, body?: unknown) => {
    const res = await fetch(`${host.url}${path}${path.includes("?") ? "&" : "?"}sid=cat`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: "Bearer cat", "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  try {
    const input = { name: "c", engine: "sqlite", authType: "sqlite-file", database: "", settings: { path: join(dir, "c.db"), create: true } };
    const { id } = (await call("/api/connections", input)).body;
    expect((await call("/api/session/connect", { connectionId: id })).status).toBe(200);
    const adapter = await createAdapter({ ...input, id } as unknown as ConnectionConfig, () => null);
    await adapter.execute("CREATE TABLE a (x INT); CREATE INDEX a_x ON a (x);", () => {}).completion;
    await adapter.disconnect();

    const [index] = (await call("/api/session/catalog?kind=index")).body as CatalogObject[];
    expect(index).toEqual({ type: "index", schema: "", name: "a_x", table: "a", detail: null });
    expect((await call("/api/session/catalog?kind=sequence")).status).toBe(400);

    const objects = [{ schema: "", name: "a", type: "table" }, index, { ...index, name: "gone" }];
    const { sql, errors } = (await call("/api/session/script", { objects, action: "drop-create" })).body;
    expect(errors.map((e: { name: string }) => e.name)).toEqual(["gone"]);
    expect(sql).toContain("CREATE INDEX a_x ON a (x);");
    expect(sql).not.toMatch(/^GO$/m);
    expect((await call("/api/session/script", { objects: [index], action: "insert" })).body.errors).toHaveLength(1);
  } finally {
    await host.stop();
  }
});
