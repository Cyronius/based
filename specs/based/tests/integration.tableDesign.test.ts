// Traces: BASED-TABLE-DESIGN
// SQLite always runs. The servers run when their BASED_TEST_* variables are set.
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdapter, designSql, scriptObject, type ConnectionConfig, type DatabaseAdapter, type DesignColumn, type TableDesign } from "@based/core";
import { DEV_DB_AVAILABLE, devConnection, devSecret } from "./_devDb";

const env = process.env;
const T = `des_t${process.pid}`;
const P = `des_p${process.pid}`;
const server = (engine: string, database: string | undefined, settings: Record<string, unknown>) =>
  ({ id: engine, name: engine, engine, authType: `${engine}-password`, database, settings }) as unknown as ConnectionConfig;
const mysql = (port: string | undefined) =>
  server("mysql", env.BASED_TEST_MYSQL_DB, { host: env.BASED_TEST_MYSQL_HOST, port, username: env.BASED_TEST_MYSQL_USER, tls: env.BASED_TEST_MYSQL_TLS ?? "require" });
const sqlite = () =>
  ({ id: "s", name: "s", engine: "sqlite", authType: "sqlite-file", database: "", settings: { path: join(mkdtempSync(join(tmpdir(), "based-design-")), "a.db"), create: true } }) as unknown as ConnectionConfig;

const cases = [
  { name: "SQLite", live: true, cfg: sqlite, secret: () => null, schema: "", int: "INTEGER", big: "BIGINT", text: "TEXT", long: "VARCHAR(200)", now: "current_timestamp", stamp: "TEXT" },
  { name: "SQL Server", live: DEV_DB_AVAILABLE, cfg: () => devConnection("design"), secret: devSecret, schema: "dbo", int: "int", big: "bigint", text: "nvarchar(50)", long: "nvarchar(200)", now: "(getdate())", stamp: "datetime2(3)" },
  {
    name: "PostgreSQL",
    live: !!env.BASED_TEST_PG_HOST,
    cfg: () => server("postgres", env.BASED_TEST_PG_DB, { host: env.BASED_TEST_PG_HOST, port: env.BASED_TEST_PG_PORT, username: env.BASED_TEST_PG_USER, tls: env.BASED_TEST_PG_TLS ?? "require" }),
    secret: () => env.BASED_TEST_PG_PASSWORD ?? null,
    schema: "public", int: "integer", big: "bigint", text: "character varying(50)", long: "character varying(200)", now: "now()", stamp: "timestamp without time zone",
  },
  { name: "MySQL", live: !!env.BASED_TEST_MYSQL_HOST, cfg: () => mysql(env.BASED_TEST_MYSQL_PORT ?? "3306"), secret: () => env.BASED_TEST_MYSQL_PASSWORD ?? null, schema: "", int: "int", big: "bigint", text: "varchar(50)", long: "varchar(200)", now: "CURRENT_TIMESTAMP", stamp: "datetime" },
  { name: "MariaDB", live: !!env.BASED_TEST_MARIADB_PORT, cfg: () => mysql(env.BASED_TEST_MARIADB_PORT), secret: () => env.BASED_TEST_MYSQL_PASSWORD ?? null, schema: "", int: "int(11)", big: "bigint(20)", text: "varchar(50)", long: "varchar(200)", now: "current_timestamp()", stamp: "datetime" },
];

const column = (id: string, type: string, more: Partial<DesignColumn> = {}): DesignColumn => ({ id, was: null, name: id, type, nullable: true, default: "", identity: false, computed: null, ...more });

/** What a user sees, without ids and engine text, so that a wish and the result compare. */
function shape(d: TableDesign) {
  const name = (id: string) => d.columns.find((c) => c.id === id)!.name;
  const plain = (s: string) => s.replace(/::[a-z ]+$/i, "").replace(/^\((.*)\)$/s, "$1").replace(/^\((.*)\)$/s, "$1").toLowerCase();
  return {
    name: d.name,
    columns: d.columns.map((c) => ({ name: c.name, type: c.type, nullable: c.nullable && !d.primaryKey.includes(c.id), default: plain(c.default), identity: c.identity })).sort((a, b) => a.name.localeCompare(b.name)),
    primaryKey: d.primaryKey.map(name),
    // MySQL adds an index for a foreign key by itself, with the name of the key.
    indexes: d.indexes.filter((i) => !/_fk2?$/.test(i.name)).map((i) => ({ name: i.name, unique: i.unique, columns: i.columns.map((c) => [name(c.column), c.descending]) })).sort((a, b) => a.name.localeCompare(b.name)),
    foreignKeys: d.foreignKeys.map((k) => ({ columns: k.columns.map(name), refTable: k.refTable, refColumns: k.refColumns, onDelete: k.onDelete.replace("RESTRICT", "NO_ACTION") })),
  };
}

async function open(c: { cfg: () => ConnectionConfig; secret: () => string | null }) {
  const adapter = await createAdapter(c.cfg(), c.secret);
  await adapter.connect();
  const tab = adapter.openSession!();
  const run = async (sql: string) => {
    const rows: unknown[][] = [];
    const errors: string[] = [];
    await tab.execute(sql, (chunk) => (chunk.type === "error" ? errors.push(chunk.message) : chunk.type === "rows" ? rows.push(...chunk.rows) : 0)).completion;
    if (errors.length > 0) throw new Error(`${errors.join("\n")}\n${sql}`);
    return rows;
  };
  return { adapter, tab, run };
}

async function change(adapter: DatabaseAdapter, run: (sql: string) => Promise<unknown>, before: TableDesign, edit: (d: TableDesign) => void) {
  const after = structuredClone(before);
  edit(after);
  const sql = designSql(before, after, adapter.dialect);
  await run(sql);
  const result = await adapter.getTableDesign!(after.schema, after.name);
  expect(shape(result)).toEqual(shape(after));
  expect(designSql(result, result, adapter.dialect)).toBe("");
  return { sql, result };
}

for (const c of cases) {
  test.skipIf(!c.live)(`BASED-TABLE-DESIGN: ${c.name} makes the table that the form shows, change after change`, async () => {
    const { adapter, tab, run } = await open(c);
    const q = adapter.dialect.escapeIdent;
    try {
      await run(`CREATE TABLE ${P} (id ${c.int} NOT NULL PRIMARY KEY)`);
      await run(`INSERT INTO ${P} VALUES (1), (2)`);
      const wish: TableDesign = {
        schema: c.schema,
        name: T,
        columns: [
          column("id", c.int, { nullable: false, identity: true }),
          column("name", c.text, { nullable: false, default: "'it''s'" }),
          column("Unit Price", c.int, { default: "5" }),
          column("made", c.stamp, { default: c.now }),
          column("parent", c.int),
        ],
        primaryKey: ["id"],
        primaryKeyName: null,
        indexes: [{ id: "x", was: null, name: `${T}_x`, columns: [{ column: "name", descending: false }, { column: "Unit Price", descending: true }], unique: false, locked: null }],
        foreignKeys: [{ id: "k", was: null, name: `${T}_fk`, columns: ["parent"], refSchema: c.schema, refTable: P, refColumns: ["id"], onDelete: "CASCADE", onUpdate: "NO_ACTION" }],
      };
      await run(designSql(null, wish, adapter.dialect));
      let now = await adapter.getTableDesign!(c.schema, T);
      expect(shape(now)).toEqual(shape(wish));
      await run(`INSERT INTO ${T} (name, parent) VALUES ('a', 1), ('b', NULL)`);

      const find = (d: TableDesign, name: string) => d.columns.find((x) => x.name === name)!;
      // A new type, a new name, no default, and NOT NULL, on a column that an index uses.
      now = (
        await change(adapter, run, now, (d) => {
          Object.assign(find(d, "name"), { type: c.long, default: "" });
          Object.assign(find(d, "Unit Price"), { name: "price", type: c.big, nullable: false, default: "7" });
          d.columns.push(column("n1", c.text, { name: "note", nullable: false, default: "'x'" }));
        })
      ).result;
      expect((await run(`SELECT id, name, price, parent, note FROM ${T} ORDER BY id`)).map((r) => r.map(String))).toEqual([["1", "a", "5", "1", "x"], ["2", "b", "5", "null", "x"]]);

      // Indexes and keys go and come; a column goes.
      now = (
        await change(adapter, run, now, (d) => {
          d.indexes = [{ id: "y", was: null, name: `${T}_y`, columns: [{ column: "c:note", descending: false }, { column: "c:id", descending: false }], unique: true, locked: null }];
          d.foreignKeys = [];
          d.columns = d.columns.filter((x) => x.name !== "parent" && x.name !== "made");
        })
      ).result;

      // Another primary key, without the auto number where the engine can remove it.
      now = (
        await change(adapter, run, now, (d) => {
          if (c.name !== "SQL Server") find(d, "id").identity = false;
          d.primaryKey = ["c:id", "c:name"];
        })
      ).result;

      const { result } = await change(adapter, run, now, (d) => {
        d.name = `${T}_2`;
        d.primaryKey = [];
        d.foreignKeys = [{ id: "k2", was: null, name: `${T}_fk2`, columns: ["c:id"], refSchema: c.schema, refTable: P, refColumns: ["id"], onDelete: "NO_ACTION", onUpdate: "NO_ACTION" }];
      });
      expect(result.columns.map((x) => x.name)).toEqual(["id", "name", "price", "note"]);
      expect((await run(`SELECT count(*) FROM ${q(`${T}_2`)}`)).map((r) => String(r[0]))).toEqual(["2"]);
    } finally {
      for (const t of [T, `${T}_2`, P]) await run(`DROP TABLE IF EXISTS ${t}`).catch(() => {});
      await tab.close();
      await adapter.disconnect();
    }
  }, 60_000);
}

test("BASED-TABLE-DESIGN: a SQLite rebuild keeps every rule, row, trigger, view, and number that the form does not show", async () => {
  const { adapter, tab, run } = await open(cases[0]!);
  try {
    await run(`CREATE TABLE p (id INTEGER PRIMARY KEY);
      INSERT INTO p VALUES (1);
      CREATE TABLE t (
        id INTEGER PRIMARY KEY AUTOINCREMENT, -- the number, (never used again)
        email TEXT COLLATE NOCASE UNIQUE ON CONFLICT IGNORE,
        age INT CONSTRAINT grown CHECK (age > 17),
        p INT REFERENCES p(id) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED,
        twice AS (age * 2),
        CHECK (length(email) > 1)
      ) STRICT;
      CREATE INDEX t_low ON t (lower(email)) WHERE age > 20;
      CREATE TABLE log (what TEXT);
      CREATE TRIGGER t_log AFTER DELETE ON t BEGIN INSERT INTO log VALUES (old.email); END;
      CREATE TABLE child (t INT REFERENCES t(id));
      CREATE VIEW v AS SELECT email, age FROM t;
      INSERT INTO t (email, age, p) VALUES ('ann@x', 30, 1), ('bob@x', 40, NULL), ('cy@x', 50, NULL);
      INSERT INTO child VALUES (1);
      DELETE FROM t WHERE email = 'cy@x';`.replaceAll("STRICT", "").replace(") ;", ");"));
    const before = await adapter.getTableDesign!("", "t");
    expect(before.notes).toEqual(["email: COLLATE NOCASE", "email: UNIQUE ON CONFLICT IGNORE", "age: CONSTRAINT grown CHECK (age > 17)", "CHECK (length(email) > 1)"]);
    const { sql } = await change(adapter, run, before, (d) => {
      Object.assign(d.columns[2]!, { name: "years", nullable: false, default: "18" });
      d.columns.push(column("n", "TEXT", { name: "note" }));
    });
    expect(sql).toContain("PRAGMA foreign_keys = OFF;");
    const [[text]] = (await run("SELECT sql FROM sqlite_master WHERE name = 't'")) as [[string]];
    for (const rule of ["AUTOINCREMENT", "-- the number, (never used again)", "COLLATE NOCASE UNIQUE ON CONFLICT IGNORE", "DEFERRABLE INITIALLY DEFERRED", "CHECK (length(email) > 1)"]) expect(text).toContain(rule);
    expect(text).toMatch(/CONSTRAINT grown CHECK \("?years"? > 17\)/);
    expect(await run("SELECT id, email, years, p, twice, note FROM t ORDER BY id")).toEqual([[1, "ann@x", 30, 1, 60, null], [2, "bob@x", 40, null, 80, null]]);
    expect(await run("SELECT * FROM v ORDER BY 1")).toEqual([["ann@x", 30], ["bob@x", 40]]);
    await run("INSERT INTO t (email, years) VALUES ('dee@x', 20)");
    expect(await run("SELECT max(id) FROM t")).toEqual([[4]]);
    await run("DELETE FROM t WHERE id = 4");
    expect(await run("SELECT what FROM log")).toEqual([["cy@x"], ["dee@x"]]);
    expect(await run("SELECT sql FROM sqlite_master WHERE name = 't_low'")).toEqual([[expect.stringMatching(/lower\(email\)\) WHERE "?years"? > 20/)]]);
    expect(await run("PRAGMA foreign_keys")).toEqual([[1]]);
    expect(await run("SELECT sql FROM sqlite_master WHERE name = 'child'")).toEqual([["CREATE TABLE child (t INT REFERENCES t(id))"]]);
    expect(await run("INSERT INTO child VALUES (99)").catch((err: Error) => err.message)).toContain("FOREIGN KEY");
  } finally {
    await tab.close();
    await adapter.disconnect();
  }
});

const keeps: Record<string, { setup: string; edit: (d: TableDesign) => void; text: string[]; locked: string[]; notes: number }> = {
  "SQL Server": {
    setup: `CREATE TABLE ${T} (id int NOT NULL CONSTRAINT ${T}_key PRIMARY KEY NONCLUSTERED, code varchar(10) COLLATE Latin1_General_BIN NOT NULL CONSTRAINT ${T}_df DEFAULT 'x',
      n int CONSTRAINT ${T}_ck CHECK (n > 0), twice AS (n * 2) PERSISTED, CONSTRAINT ${T}_uq UNIQUE (code));
      CREATE INDEX ${T}_i ON ${T} (n) INCLUDE (code) WHERE n > 5; CREATE CLUSTERED INDEX ${T}_c ON ${T} (id);`,
    edit: (d) => {
      d.columns[0]!.type = "bigint";
      d.columns[1]!.type = "varchar(30)";
    },
    text: ["Latin1_General_BIN", `[${T}_key] PRIMARY KEY NONCLUSTERED`, `[${T}_df] DEFAULT`, `CLUSTERED INDEX [${T}_c]`, "INCLUDE ([code]) WHERE", "PERSISTED", `[${T}_ck]`, `[${T}_uq] UNIQUE`],
    locked: [`${T}_i`, `${T}_uq`],
    notes: 1,
  },
  PostgreSQL: {
    setup: `CREATE TABLE ${T} (id serial CONSTRAINT ${T}_key PRIMARY KEY, code varchar(10) COLLATE "C" NOT NULL DEFAULT 'x' CONSTRAINT ${T}_uq UNIQUE, n int CONSTRAINT ${T}_ck CHECK (n > 0), twice int GENERATED ALWAYS AS (n * 2) STORED);
      CREATE INDEX ${T}_i ON ${T} (lower(code)) WHERE n > 5; COMMENT ON COLUMN ${T}.code IS 'the code';`,
    edit: (d) => {
      d.columns[0]!.type = "bigint";
      d.columns[1]!.type = "character varying(30)";
    },
    text: ["bigserial", 'COLLATE "C"', "DEFAULT 'x'", `"${T}_key" PRIMARY KEY`, "lower((code)::text)) WHERE (n > 5)", "GENERATED ALWAYS AS", `"${T}_ck" CHECK`, "'the code'"],
    locked: [`${T}_i`, `${T}_uq`],
    notes: 1,
  },
  MySQL: {
    setup: `CREATE TABLE ${T} (id int unsigned AUTO_INCREMENT PRIMARY KEY, code varchar(10) CHARACTER SET latin1 COLLATE latin1_bin NOT NULL DEFAULT 'x' COMMENT 'the, code', at timestamp NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      n int, u varchar(36) DEFAULT (uuid()), twice int GENERATED ALWAYS AS (n * 2) STORED, CONSTRAINT ${T}_ck CHECK (n > 0), KEY ${T}_i (code(3)))`,
    edit: (d) => {
      d.columns[0]!.type = "bigint unsigned";
      Object.assign(d.columns[1]!, { type: "varchar(30)" });
      d.columns[2]!.default = "";
      d.columns[4]!.type = "varchar(40)";
    },
    text: ["`id` bigint unsigned NOT NULL AUTO_INCREMENT", "varchar(30) CHARACTER SET latin1 COLLATE latin1_bin NOT NULL DEFAULT 'x' COMMENT 'the, code'", "ON UPDATE CURRENT_TIMESTAMP", "varchar(40) DEFAULT (uuid())", "(`code`(3))", "GENERATED ALWAYS AS", `${T}_ck`],
    locked: [`${T}_i`],
    notes: 1,
  },
  MariaDB: {
    setup: `CREATE TABLE ${T} (id int unsigned AUTO_INCREMENT PRIMARY KEY, body json NOT NULL COMMENT 'the, body', at timestamp NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP)`,
    edit: (d) => {
      Object.assign(d.columns[1]!, { name: "content", nullable: true });
      d.columns[2]!.default = "";
    },
    text: ["CHECK (json_valid(`content`))", "COMMENT 'the, body'", "ON UPDATE current_timestamp()"],
    locked: [],
    notes: 0,
  },
};

for (const c of cases.filter((x) => keeps[x.name])) {
  test.skipIf(!c.live)(`BASED-TABLE-DESIGN: ${c.name} keeps what the form does not show`, async () => {
    const { adapter, tab, run } = await open(c);
    const k = keeps[c.name]!;
    try {
      await run(k.setup);
      const before = await adapter.getTableDesign!(c.schema, T);
      expect(before.indexes.filter((i) => i.locked).map((i) => i.name).sort()).toEqual(k.locked);
      expect(before.notes).toHaveLength(k.notes);
      await change(adapter, run, before, k.edit);
      const details = await adapter.getTableDetails!(c.schema, T);
      const script = adapter.scriptObject ? await adapter.scriptObject({ kind: "table", details }, "create") : scriptObject({ kind: "table", details }, "create");
      if (c.name === "SQL Server") k.text.splice(k.text.indexOf("INCLUDE ([code]) WHERE"), 1, "INCLUDE ([code]) WHERE ([n]>(5))");
      for (const text of k.text) expect(`${script}\n${details.columns.map((x) => x.collation).join()}`).toContain(text);
    } finally {
      await run(`DROP TABLE IF EXISTS ${T}`).catch(() => {});
      await tab.close();
      await adapter.disconnect();
    }
  }, 30_000);
}

test("BASED-TABLE-DESIGN: a failed change leaves the SQLite table as it was, and a change that cannot work is refused with a reason", async () => {
  const { adapter, tab, run } = await open(cases[0]!);
  try {
    await run(`CREATE TABLE "a ""b" (x TEXT, "y z" INT, CHECK ("y z" > 0), PRIMARY KEY (x)) WITHOUT ROWID; INSERT INTO "a ""b" VALUES ('q', 1);`);
    const before = await adapter.getTableDesign!("", 'a "b');
    const say = (edit: (d: TableDesign) => void) => {
      const after = structuredClone(before);
      edit(after);
      try {
        return designSql(before, after, adapter.dialect);
      } catch (err) {
        return (err as Error).message;
      }
    };
    expect(say((d) => (d.columns = d.columns.slice(0, 1)))).toBe('The rule "CHECK ("y z" > 0)" uses the column y z, so based cannot remove it.');
    expect(say((d) => (d.columns[0]!.identity = true))).toContain("must have the type INTEGER");
    expect(say((d) => (d.columns[1]!.name = "X"))).toBe("Two columns have the name X.");
    expect(say((d) => (d.columns[1]!.name = " "))).toBe("Give each column a name.");

    // No row can have a value for this new key column.
    const wrong = say((d) => {
      d.columns.push(column("n", "INT", { nullable: false }));
      d.primaryKey = ["n"];
    });
    expect(await run(wrong).catch((err: Error) => err.message)).toContain("NOT NULL");
    if (tab.transaction.open) await run("ROLLBACK");
    expect(shape(await adapter.getTableDesign!("", 'a "b'))).toEqual(shape(before));
    expect(await run(`SELECT * FROM "a ""b"`)).toEqual([["q", 1]]);

    const { result } = await change(adapter, run, before, (d) => Object.assign(d.columns[1]!, { type: "REAL", name: "y" }));
    expect(result.source!.table).toContain("WITHOUT ROWID");
  } finally {
    await tab.close();
    await adapter.disconnect();
  }
});
