// Traces: BASED-SQLITE-ENGINE, BASED-SQLITE-PROCESS, BASED-SQLITE-VALUES, BASED-SQLITE-EDIT,
//         BASED-SQLITE-SCRIPT, BASED-TAB-SESSION, BASED-TAB-TRANSACTION
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildEditCommands, type ConnectionConfig, type ExecuteOptions, type QueryChunk, type WireValue } from "@based/core";
import { SqliteAdapter } from "@based/core/sqlite";

const dir = mkdtempSync(join(tmpdir(), "based-sqlite-"));
const file = join(dir, "shop.db");
const adapters: SqliteAdapter[] = [];

function open(path = file, settings: Record<string, unknown> = {}): SqliteAdapter {
  const cfg = { id: "s", name: "s", engine: "sqlite", authType: "sqlite-file", database: "", settings: { path, ...settings } };
  const adapter = new SqliteAdapter(cfg as unknown as ConnectionConfig);
  adapters.push(adapter);
  return adapter;
}

interface Runner {
  execute(sql: string, onChunk: (c: QueryChunk) => void, opts?: ExecuteOptions): { cancel(): void; completion: Promise<{ status: string }> };
}

async function run(runner: Runner, sql: string, opts?: ExecuteOptions, cancelAfterMs?: number) {
  const chunks: QueryChunk[] = [];
  const exec = runner.execute(sql, (c) => chunks.push(c), opts);
  if (cancelAfterMs != null) setTimeout(() => exec.cancel(), cancelAfterMs);
  const { status } = await exec.completion;
  const sets: { columns: string[]; types: string[]; rows: WireValue[][]; rowCount?: number }[] = [];
  for (const c of chunks) {
    if (c.type === "resultset") sets.push({ columns: c.columns.map((x) => x.name), types: c.columns.map((x) => x.type), rows: [] });
    if (c.type === "rows") sets.at(-1)!.rows.push(...c.rows);
    if (c.type === "resultsetEnd") sets.at(-1)!.rowCount = c.rowCount;
  }
  return {
    status,
    sets,
    errors: chunks.filter((c) => c.type === "error"),
    messages: chunks.flatMap((c) => (c.type === "message" ? [c.text] : [])),
    plans: chunks.flatMap((c) => (c.type === "plan" && c.format === "duckdb-json" ? [JSON.parse(c.json)] : [])),
    transaction: chunks.flatMap((c) => (c.type === "done" ? [c.transaction] : []))[0],
  };
}

const ENDLESS = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c";

beforeAll(() => {
  const db = new Database(file, { create: true });
  db.exec(`
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name VARCHAR(50) NOT NULL, credit DECIMAL(10,2) DEFAULT 0, big INTEGER, photo BLOB);
    CREATE TABLE "order-items" (order_id INT NOT NULL, line INT NOT NULL, customer INT REFERENCES customers ON DELETE CASCADE, total REAL,
      doubled REAL GENERATED ALWAYS AS (total * 2) VIRTUAL, PRIMARY KEY (order_id, line)) WITHOUT ROWID;
    CREATE TABLE notes (body TEXT, tag);
    CREATE UNIQUE INDEX ix_name ON customers (name DESC) WHERE credit > 0;
    CREATE VIEW rich AS SELECT name FROM customers WHERE credit > 100;
    CREATE TRIGGER tr_name AFTER UPDATE OF name ON customers BEGIN INSERT INTO notes VALUES (old.name, 1); SELECT 1; END;
    CREATE VIRTUAL TABLE search USING fts5(body);
    INSERT INTO customers VALUES (1, 'Ada', 150.5, 9007199254740993, x'0102'), (2, 'Grace', 0, 7, NULL);
    INSERT INTO "order-items" (order_id, line, customer, total) VALUES (1, 1, 1, 10.5);
    INSERT INTO notes VALUES ('first', 1), ('second', 'two'), (NULL, NULL);
  `);
  db.close();
});

afterAll(async () => {
  await Promise.all(adapters.map((a) => a.disconnect()));
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe("BASED-SQLITE-ENGINE: open and browse", () => {
  test("a missing file is an error and is not created, unless the connection says so", async () => {
    const path = join(dir, "new.db");
    expect(await open(path).probe().catch((e: Error) => e.message)).toContain("File not found");
    expect(existsSync(path)).toBe(false);
    expect((await open(path, { create: true }).probe()).serverVersion).toMatch(/^SQLite 3\./);
    expect(existsSync(path)).toBe(true);
  });

  test("a file that is no database is an error", async () => {
    const path = join(dir, "text.db");
    writeFileSync(path, "not a database ".repeat(100));
    await expect(open(path).connect()).rejects.toThrow("not a database");
  });

  test("lists user objects without SQLite's own tables", async () => {
    expect(await open().listObjects()).toEqual([
      { schema: "", name: "customers", type: "table" },
      { schema: "", name: "notes", type: "table" },
      { schema: "", name: "order-items", type: "table" },
      { schema: "", name: "rich", type: "view" },
      { schema: "", name: "search", type: "table" },
    ]);
  });

  test("columns carry declared types, keys, and a foreign key that names no parent column", async () => {
    const adapter = open();
    const customers = await adapter.getTableColumns("", "customers");
    expect(customers[0]).toMatchObject({ name: "id", type: "integer", isPrimaryKey: true, nullable: false });
    expect(customers[1]).toMatchObject({ type: "varchar", maxLength: 50, nullable: false });
    expect(customers[2]).toMatchObject({ type: "decimal", precision: 10, scale: 2, nullable: true });
    const items = await adapter.getTableColumns("", "order-items");
    expect(items.filter((c) => c.isPrimaryKey).map((c) => c.name)).toEqual(["order_id", "line"]);
    expect(items.find((c) => c.name === "customer")!.fkTarget).toBe("customers.id");
  });

  test("details: partial index, trigger, default, and generated column", async () => {
    const adapter = open();
    const d = await adapter.getTableDetails("", "customers");
    expect(d.indexes).toMatchObject([{ name: "ix_name", isUnique: true, filterDefinition: "credit > 0", keyColumns: [{ name: "name", descending: true }] }]);
    expect(d.triggers).toEqual([{ name: "tr_name", isInsteadOf: false, isDisabled: false, events: ["UPDATE"] }]);
    expect(d.defaultConstraints).toMatchObject([{ column: "credit", definition: "0" }]);
    expect((await adapter.getTableDetails("", "order-items")).columns.at(-1)).toMatchObject({ name: "doubled", computedDefinition: "generated" });
  });

  test("the diagram graph has the edge", async () => {
    expect((await open().getRelations()).foreignKeys).toMatchObject([
      { table: "order-items", columns: ["customer"], refTable: "customers", refColumns: ["id"] },
    ]);
  });
});

describe("BASED-SQLITE-VALUES: results keep what the file holds", () => {
  test("64-bit integers, blobs, repeated names, and text after NUL", async () => {
    const { sets } = await run(open(), `SELECT id, id, name AS id, big, photo, 'a' || char(0) || 'b' AS z FROM customers ORDER BY 1`);
    expect(sets[0]!.columns).toEqual(["id", "id", "id", "big", "photo", "z"]);
    expect(sets[0]!.types.slice(0, 5)).toEqual(["integer", "integer", "varchar(50)", "integer", "blob"]);
    expect(sets[0]!.rows).toEqual([
      [1, 1, "Ada", "9007199254740993", { $: "bin", len: 2, preview: "0x0102" }, "a\0b"],
      [2, 2, "Grace", 7, null, "a\0b"],
    ]);
  });

  test("PRAGMA, EXPLAIN, RETURNING, and an empty result", async () => {
    const adapter = open();
    expect((await run(adapter, "PRAGMA foreign_keys")).sets[0]!.rows).toEqual([[1]]);
    expect((await run(adapter, "EXPLAIN QUERY PLAN SELECT * FROM notes")).sets[0]!.rows[0]!.at(-1)).toContain("SCAN");
    const ret = await run(adapter, "BEGIN; INSERT INTO notes VALUES ('r', 1) RETURNING body, tag; SELECT count(*) FROM notes; ROLLBACK");
    expect(ret.sets.map((s) => s.rows)).toEqual([[["r", 1]], [[4]]]);
    expect((await run(adapter, "SELECT id, id FROM customers WHERE 0")).sets[0]).toEqual({ columns: ["id", "id"], types: ["integer", "integer"], rows: [], rowCount: 0 });
  });

  test("the row cap keeps the true count", async () => {
    const { sets } = await run(open(), "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 5000) SELECT x FROM c", { rowCap: 100 });
    expect([sets[0]!.rows.length, sets[0]!.rowCount]).toEqual([100, 5000]);
  });

  test("an error points at its line and column, and later statements do not run", async () => {
    const { errors, sets, status } = await run(open(), "SELECT 1;\n\n  SELECT name,\n    nocol FROM customers;\nSELECT 3");
    expect(status).toBe("error");
    expect(errors).toMatchObject([{ textLine: 4, textColumn: 5, statement: 2, statementCount: 3 }]);
    expect(sets).toHaveLength(1);
    expect((await run(open(), "SELECT 1;  SELECT 'é', nocol")).errors).toMatchObject([{ textLine: 1, textColumn: 24 }]);
  });

  test("a comment before the statement does not move the position", async () => {
    expect((await run(open(), "-- one\n-- two\nSELECT nocol")).errors).toMatchObject([{ textLine: 3, textColumn: 8 }]);
    expect((await run(open(), "-- one\nINSERT INTO customers (id, name) VALUES (1, 'x')")).errors).toMatchObject([{ textLine: 2 }]);
  });

  test("a trigger body stays one statement", async () => {
    const { status } = await run(open(), "BEGIN; CREATE TRIGGER t2 AFTER DELETE ON notes BEGIN SELECT 1; SELECT 2; END; DROP TRIGGER t2; ROLLBACK");
    expect(status).toBe("ok");
  });

  test("the plan is a tree of scans and searches", async () => {
    const { plans } = await run(open(), "SELECT * FROM notes, customers WHERE customers.id = notes.tag", { capturePlan: true });
    expect(plans[0]).toHaveLength(1);
    expect(plans[0][0].children.map((n: { operator_type: string; extra_info: { Type: string } }) => [n.operator_type, n.extra_info.Type])).toEqual([
      ["SCAN", "notes"],
      ["SEARCH", "customers USING INTEGER PRIMARY KEY (rowid=?)"],
    ]);
  });
});

describe("BASED-SQLITE-PROCESS: isolation and cancel", () => {
  test("Cancel stops an endless query, and the tab works again", async () => {
    const tab = open().openSession();
    // A cancel before the process has started stops nothing, so start it first.
    await run(tab, "SELECT 1");
    const t0 = performance.now();
    expect((await run(tab, ENDLESS, {}, 100)).status).toBe("cancelled");
    expect(performance.now() - t0).toBeLessThan(3_000);
    const again = await run(tab, "SELECT 1");
    expect(again.sets[0]!.rows).toEqual([[1]]);
    expect(again.messages[0]).toContain("new SQLite process");
    await tab.close();
  }, 20_000);

  test("Cancel between rows keeps the open transaction", async () => {
    const tab = open().openSession();
    await run(tab, "BEGIN; INSERT INTO notes VALUES ('kept', 1)");
    const slow = await run(tab, "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT x FROM c", { rowCap: 10 }, 100);
    expect(slow.status).toBe("cancelled");
    expect(slow.transaction).toEqual({ mode: "auto", open: true });
    await tab.rollback();
    await tab.close();
  }, 20_000);

  test("a forced stop rolls the transaction back, says so, and leaves a sound file", async () => {
    const adapter = open();
    const tab = adapter.openSession();
    await run(tab, "BEGIN; DELETE FROM notes");
    const stopped = await run(tab, ENDLESS, {}, 50);
    expect(stopped.messages.join()).toContain("rolled back");
    expect(stopped.transaction).toEqual({ mode: "auto", open: false });
    expect((await run(adapter, "SELECT count(*) FROM notes; PRAGMA integrity_check", { readOnly: true })).sets.map((s) => s.rows)).toEqual([[[3]], [["ok"]]]);
    await tab.close();
  }, 20_000);

  test("readOnly makes SQLite itself refuse a write", async () => {
    const { status, errors } = await run(open(), "INSERT INTO notes VALUES ('x', 1)", { readOnly: true });
    expect(status).toBe("error");
    expect(errors[0]).toMatchObject({ message: expect.stringContaining("readonly") });
  });
});

describe("BASED-TAB-TRANSACTION on SQLite", () => {
  test("temporary tables stay in the tab; manual mode holds changes until Commit", async () => {
    const adapter = open();
    const [a, b] = [adapter.openSession(), adapter.openSession()];
    await run(a, "CREATE TEMP TABLE t (n); INSERT INTO t VALUES (1)");
    expect((await run(a, "SELECT n FROM t")).sets[0]!.rows).toEqual([[1]]);
    expect((await run(b, "SELECT n FROM t")).status).toBe("error");

    await a.setMode("manual");
    expect((await run(a, "SELECT 1")).transaction!.open).toBe(false);
    expect((await run(a, "INSERT INTO notes VALUES ('m', 1)")).transaction).toEqual({ mode: "manual", open: true });
    expect((await run(b, "SELECT count(*) FROM notes")).sets[0]!.rows).toEqual([[3]]);
    expect(await a.rollback()).toEqual({ mode: "manual", open: false });
    expect((await run(a, "VACUUM")).status).toBe("ok");
    await Promise.all([a.close(), b.close()]);
  }, 20_000);

  test("a plan leaves no statement open, so Commit works, and an error keeps its column", async () => {
    const tab = open().openSession();
    await tab.setMode("manual");
    expect((await run(tab, "DELETE FROM notes WHERE tag = -1", { capturePlan: true })).plans).toHaveLength(1);
    expect(await tab.commit()).toEqual({ mode: "manual", open: false });
    const { errors } = await run(tab, "SELECT nope FROM notes", { capturePlan: true });
    expect(errors[0]).toMatchObject({ textLine: 1, textColumn: 8 });
    await tab.close();
  }, 20_000);

  test("a run with no tab cannot leave a transaction open", async () => {
    const adapter = open();
    expect((await run(adapter, "BEGIN; DELETE FROM notes")).status).toBe("error");
    expect(await adapter.countRows("", "notes")).toBe(3);
  });
});

describe("BASED-SQLITE-EDIT: grid paging and writes", () => {
  test("a table with no primary key is edited by rowid", async () => {
    const adapter = open();
    const page = await adapter.readTablePage("", "notes", { offset: 0, limit: 2 });
    expect(page.columns.map((c) => [c.name, c.isPrimaryKey])).toEqual([["rowid", true], ["body", false], ["tag", false]]);
    expect(page.rows).toEqual([[1, "first", 1], [2, "second", "two"]]);
    const change = (body: string) =>
      buildEditCommands({ schema: "", table: "notes", columns: page.columns, updates: [{ key: { rowid: 2 }, set: { body } }] }, adapter.dialect);
    expect(change("edited")[0]!.sql).toBe('UPDATE "notes" SET "body"=? WHERE "rowid"=?');
    expect((await adapter.runCommands(change("edited"))).rowsAffected).toEqual([1]);
    expect((await adapter.readTablePage("", "notes", { offset: 1, limit: 1 })).rows).toEqual([[2, "edited", "two"]]);
    await adapter.runCommands(change("second"));
  });

  test("filters, sort, and count use quoted names", async () => {
    const adapter = open();
    const page = await adapter.readTablePage("", "customers", {
      offset: 0, limit: 10, orderBy: [{ column: "NAME", dir: "desc" }], filters: [{ column: "id", op: "ge", value: "1" }],
    });
    expect(page.rows.map((r) => r[1])).toEqual(["Grace", "Ada"]);
    expect(await adapter.countRows("", "order-items", { filters: [{ column: "total", op: "gt", value: 10 }] })).toBe(1);
  });

  test("one failure undoes the whole batch, and a row that is gone is a failure", async () => {
    const adapter = open();
    const columns = [{ name: "id", isPrimaryKey: true }];
    const failed = await adapter.runCommands(
      buildEditCommands({ schema: "", table: "customers", columns, updates: [{ key: { id: 1 }, set: { credit: 1 } }], inserts: [{ id: 2, name: "dup" }] }, adapter.dialect),
    );
    expect(failed.error).toContain("UNIQUE");
    expect((await adapter.readTablePage("", "customers", { offset: 0, limit: 1 })).rows[0]![2]).toBe(150.5);
    const gone = await adapter.runCommands(buildEditCommands({ schema: "", table: "customers", columns, deletes: [{ id: 99 }] }, adapter.dialect));
    expect(gone.error).toContain("not found");
  });

  test("a whole number stays an integer in a column with no type", async () => {
    const adapter = open();
    await adapter.runCommands([{ sql: 'INSERT INTO notes VALUES (?, ?)', params: [{ name: "p0", value: "n" }, { name: "p1", value: 5 }] }]);
    expect((await run(adapter, "SELECT typeof(tag) FROM notes WHERE body = 'n'")).sets[0]!.rows).toEqual([["integer"]]);
    await run(adapter, "DELETE FROM notes WHERE body = 'n'");
  });
});

describe("BASED-SQLITE-SCRIPT", () => {
  test("CREATE is the original text, with the table's indexes and triggers after it", async () => {
    const adapter = open();
    const details = await adapter.getTableDetails("", "customers");
    const sql = await adapter.scriptObject({ kind: "table", details }, "create");
    const copy = new Database(":memory:");
    copy.exec("CREATE TABLE notes (body TEXT, tag)");
    copy.exec(sql);
    expect(copy.query("SELECT name FROM sqlite_master WHERE name <> 'notes' ORDER BY name").values()).toEqual([["customers"], ["ix_name"], ["tr_name"]]);
    expect(await adapter.scriptObject({ kind: "table", details }, "insert")).toBe(
      'INSERT INTO "customers" ("name", "credit", "big", "photo")\nVALUES (/* name (varchar) */, /* credit (decimal) */, /* big (integer) */, /* photo (blob) */);',
    );
  });
});
