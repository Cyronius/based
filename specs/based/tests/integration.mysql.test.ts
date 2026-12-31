// Traces: BASED-MYSQL-ENGINE, BASED-MYSQL-VALUES, BASED-MYSQL-SCRIPT, BASED-TAB-SESSION, BASED-TAB-TRANSACTION
// Runs when BASED_TEST_MYSQL_HOST names a server where the user may create a database. BASED_TEST_MARIADB_PORT adds MariaDB.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { buildEditCommands, type ConnectionConfig, type ExecuteOptions, type QueryChunk, type WireValue } from "@based/core";
import { MysqlAdapter } from "@based/core/mysql";

const env = process.env;
const live = !!env.BASED_TEST_MYSQL_HOST;
if (!live) console.warn("[integration.mysql] BASED_TEST_MYSQL_HOST is not set, skipping all suites");

const DB = `based_t${process.pid}`;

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

const SEED = `
CREATE TABLE customers (id bigint unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY, name varchar(50) NOT NULL COLLATE utf8mb4_bin DEFAULT 'it''s', credit decimal(10,2) DEFAULT 0.00,
  mood enum('ok','bad'), flags bit(4), made datetime(6) DEFAULT CURRENT_TIMESTAMP(6), doubled decimal(12,2) GENERATED ALWAYS AS (credit * 2) STORED,
  CONSTRAINT credit_positive CHECK (credit >= 0), UNIQUE KEY ix_name (name(10), credit)) COMMENT 'It''s the table';
CREATE TABLE \`order items\` (order_id int NOT NULL, line int NOT NULL, customer bigint unsigned, PRIMARY KEY (order_id, line),
  CONSTRAINT fk_customer FOREIGN KEY (customer) REFERENCES customers (id) ON DELETE CASCADE);
CREATE TABLE notes (body text, n int);
CREATE VIEW rich AS SELECT name FROM customers WHERE credit > 100;
DELIMITER //
CREATE FUNCTION add_note(b text) RETURNS bigint DETERMINISTIC MODIFIES SQL DATA BEGIN INSERT INTO notes VALUES (b, 0); RETURN (SELECT count(*) FROM notes); END//
CREATE PROCEDURE two_sets(IN a int, OUT total int) BEGIN SELECT a AS first; SELECT a + 1 AS second; SET total = a; END//
CREATE TRIGGER tr_name BEFORE UPDATE ON customers FOR EACH ROW BEGIN SET @changed = NEW.name; END//
DELIMITER ;
INSERT INTO customers (name, credit, mood, flags) VALUES ('Ada', 150.50, 'ok', b'0101'), ('Grace', 0, NULL, NULL);
INSERT INTO \`order items\` VALUES (1, 1, 1);
INSERT INTO notes VALUES ('first', 1), ('second', 2);`;

const servers: Array<[string, string | undefined]> = [["MySQL", env.BASED_TEST_MYSQL_PORT ?? "3306"], ["MariaDB", env.BASED_TEST_MARIADB_PORT]];

for (const [label, port] of servers) {
  const maria = label === "MariaDB";
  const adapters: MysqlAdapter[] = [];
  const open = (settings: Record<string, unknown> = {}, password = env.BASED_TEST_MYSQL_PASSWORD ?? "", database = DB): MysqlAdapter => {
    const cfg = {
      id: "m", name: "m", engine: "mysql", authType: "mysql-password", database,
      settings: { host: env.BASED_TEST_MYSQL_HOST, port, username: env.BASED_TEST_MYSQL_USER, tls: env.BASED_TEST_MYSQL_TLS ?? "require", ...settings },
    };
    const adapter = new MysqlAdapter(cfg as unknown as ConnectionConfig, () => password);
    adapters.push(adapter);
    return adapter;
  };

  describe.skipIf(!live || !port)(label, () => {
    beforeAll(async () => {
      await run(open({}, undefined, env.BASED_TEST_MYSQL_DB), `CREATE DATABASE ${DB} CHARACTER SET utf8mb4`);
      const seeded = await run(open(), SEED);
      if (seeded.status !== "ok") throw new Error(JSON.stringify(seeded.errors));
    });
    afterAll(async () => {
      await run(open(), `DROP DATABASE ${DB}`);
      await Promise.all(adapters.map((a) => a.disconnect()));
    });

    describe("BASED-MYSQL-ENGINE: connect and browse", () => {
      test("the probe names server and user; bad passwords and unknown certificates fail", async () => {
        expect(await open().probe()).toMatchObject({ ok: true, serverVersion: expect.stringContaining(label), identity: `${env.BASED_TEST_MYSQL_USER}@%` });
        expect(await open({}, "wrong").probe()).toMatchObject({ ok: false, error: expect.stringContaining("Access denied") });
        expect(await open({ tls: "verify" }).probe()).toMatchObject({ ok: false, error: expect.stringMatching(/certificate/i) });
      });

      test("lists tables, views, and routines, and no system databases", async () => {
        const adapter = open();
        expect((await adapter.listObjects()).map((o) => `${o.schema}${o.type} ${o.name}`).sort()).toEqual([
          "function add_note", "procedure two_sets", "table customers", "table notes", "table order items", "view rich",
        ]);
        const databases = await adapter.listDatabases();
        expect(databases).toContain(DB);
        expect(databases).not.toContain("information_schema");
      });

      test("columns, indexes, and details", async () => {
        const adapter = open();
        const d = await adapter.getTableDetails("", "customers");
        expect(d.columns.map((c) => [c.name, c.type, c.nullable, c.isPrimaryKey])).toEqual([
          ["id", "bigint unsigned", false, true], ["name", "varchar", false, false], ["credit", "decimal", true, false], ["mood", "enum('ok','bad')", true, false],
          ["flags", "bit", true, false], ["made", "datetime", true, false], ["doubled", "decimal", true, false],
        ]);
        expect(d.columns[1]).toMatchObject({ maxLength: 50, collation: "utf8mb4_bin" });
        expect(d.columns[2]).toMatchObject({ precision: 10, scale: 2 });
        expect(d.columns[0]!.isIdentity).toBe(true);
        expect(d.columns[6]).toMatchObject({ computedDefinition: expect.stringContaining("* 2"), computedPersisted: true });
        expect(d.indexes).toMatchObject([
          { name: "PRIMARY", isPrimaryKey: true },
          { name: "ix_name", isUnique: true, keyColumns: [{ name: "name(10)", descending: false }, { name: "credit", descending: false }] },
        ]);
        expect(d.checkConstraints).toMatchObject([{ name: "credit_positive", definition: expect.stringContaining(">= 0") }]);
        expect(d.defaultConstraints.map((c) => [c.column, c.definition.toLowerCase()])).toEqual([["name", "'it''s'"], ["credit", "0.00"], ["made", "current_timestamp(6)"]]);
        expect(d.triggers).toEqual([{ name: "tr_name", isInsteadOf: false, isDisabled: false, events: ["UPDATE"] }]);
        expect((await adapter.getTableDetails("", "order items")).foreignKeys).toEqual([
          { name: "fk_customer", columns: ["customer"], refSchema: "", refTable: "customers", refColumns: ["id"], onDelete: "CASCADE", onUpdate: maria ? "RESTRICT" : "NO_ACTION", isDisabled: false },
        ]);
        expect((await adapter.getTableColumns("", "order items"))[2]!.fkTarget).toBe("customers.id");
        expect(await adapter.getRoutineParameters("", "two_sets")).toMatchObject([{ name: "a", mode: "in", ordinal: 1 }, { name: "total", mode: "out", ordinal: 2 }]);
        const graph = await adapter.getRelations();
        expect(graph.tables.map((t) => t.name).sort()).toEqual(["customers", "notes", "order items"]);
        expect(graph.foreignKeys).toMatchObject([{ schema: "", table: "order items", columns: ["customer"], refTable: "customers", refColumns: ["id"] }]);
        // Traces: BASED-FK-NAVIGATION
        for (const table of ["order items", "customers"]) expect(await adapter.getTableRelations("", table)).toEqual(graph.foreignKeys);
        expect(await adapter.getTableRelations("", "notes")).toEqual([]);
      });
    });

    describe("BASED-MYSQL-VALUES: results", () => {
      test("values keep every digit, repeated names, and their types", async () => {
        const { sets } = await run(open(), `SELECT 1 AS a, 2 AS a, 9007199254740993 AS big, CAST(1.10 AS decimal(5,2)) AS d, 1.5 AS e, x'0102' AS bin, NULL AS nothing,
          CAST('2026-01-02 03:04:05.123456' AS datetime(6)) AS at, mood, flags, name, '🙂' AS smile FROM customers WHERE id = 1`);
        expect(sets[0]!.columns.slice(0, 2)).toEqual(["a", "a"]);
        expect(sets[0]!.rows).toEqual([[1, 2, "9007199254740993", "1.10", 1.5, { $: "bin", len: 2, preview: "0x0102" }, null, "2026-01-02 03:04:05.123456", "ok", 5, "Ada", "🙂"]]);
        expect(sets[0]!.types.slice(7)).toEqual(["datetime", "enum", "bit", "varchar", "varchar"]);
      });

      test("the row cap keeps the true count", async () => {
        const { sets } = await run(open(), "WITH RECURSIVE g AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM g WHERE n < 900) SELECT n FROM g", { rowCap: 100 });
        expect([sets[0]!.rows.length, sets[0]!.rowCount]).toEqual([100, 900]);
      });

      test("an error gives line and column, and later statements do not run", async () => {
        const { errors, sets } = await run(open(), "SELECT 1;\n-- 🙂\nSELECT '🙂',\n  1 FORM customers;\nSELECT 3");
        expect(errors).toMatchObject([{ textLine: 4, textColumn: 10, statement: 2, statementCount: 3 }]);
        expect(sets).toHaveLength(1);
        expect((await run(open(), "SELECT 1;\n\nSELECT nope FROM customers")).errors[0]).toMatchObject({ textLine: 3, message: expect.stringContaining("nope") });
      });

      test("a procedure gives each of its result sets; warnings and counts reach the output", async () => {
        const call = await run(open(), "CALL two_sets(4, @t); SELECT @t");
        expect(call.sets.map((s) => [s.columns[0], s.rows])).toEqual([["first", [[4]]], ["second", [[5]]], ["@t", [[4]]]]);
        const { messages } = await run(open(), "BEGIN; UPDATE notes SET n = 1; INSERT IGNORE INTO customers (id, name) VALUES (1, 'x'); ROLLBACK");
        expect(messages.slice(0, 2)).toEqual(["(2 matched, 1 changed)", "(0 rows affected)"]);
        expect(messages[2]).toContain("Duplicate entry");
      });

      test("a read gets a measured plan; a write runs once and gets an estimate", async () => {
        const adapter = open();
        const read = await run(adapter, "SELECT c.name FROM customers c JOIN `order items` o ON o.customer = c.id WHERE o.line > 0", { capturePlan: true });
        expect(read.messages).toEqual([]);
        const flat = (n: { children: never[] }): Array<{ extra_info: { Table?: string }; operator_cardinality: number | null }> => [n as never, ...n.children.flatMap(flat)];
        const scans = flat(read.plans[0][0]).filter((n) => n.extra_info.Table);
        expect(scans.map((n) => n.operator_cardinality)).toEqual([1, 1]);
        expect(scans.map((n) => n.extra_info.Table!.split(" · ")[0]).sort()).toEqual(["c", "o"]);
        const quoted = await run(adapter, String.raw`SELECT id FROM customers WHERE name = 'it\'s "x"\\ \n'`, { capturePlan: true });
        expect(quoted.plans).toHaveLength(1);
        const call = await run(adapter, "BEGIN; SELECT add_note('once'); UPDATE notes SET n = n + 1 WHERE n = 1; SELECT count(*) FROM notes; ROLLBACK", { capturePlan: true });
        expect(call.sets.map((s) => s.rows)).toEqual([[[3]], [[3]]]);
        expect(call.messages.join()).toContain("estimate");
        expect(call.status).toBe("ok");
      });
    });

    describe("BASED-TAB-TRANSACTION on MySQL", () => {
      test("a tab keeps its temporary tables and variables; another tab does not see them", async () => {
        const adapter = open();
        const [a, b] = [adapter.openSession(), adapter.openSession()];
        await run(a, "CREATE TEMPORARY TABLE t AS SELECT 7 AS n; SET @v = 3");
        expect((await run(a, "SELECT n, @v FROM t")).sets[0]!.rows).toEqual([[7, 3]]);
        expect((await run(b, "SELECT n FROM t")).status).toBe("error");
        await Promise.all([a.close(), b.close()]);
      });

      test("manual mode: a read leaves nothing open, and a write in a function does", async () => {
        const adapter = open();
        const tab = adapter.openSession();
        await tab.setMode("manual");
        expect((await run(tab, "SELECT * FROM notes; SHOW TABLES; SELECT nope")).transaction).toEqual({ mode: "manual", open: false });
        expect((await run(tab, "SELECT * FROM notes FOR UPDATE")).transaction).toEqual({ mode: "manual", open: true });
        await tab.rollback();
        const call = await run(tab, "SELECT add_note('x')");
        expect([call.sets.at(-1)!.rows, call.transaction]).toEqual([[[3]], { mode: "manual", open: true }]);
        expect(await adapter.countRows("", "notes")).toBe(2);
        expect(await tab.rollback()).toEqual({ mode: "manual", open: false });
        expect((await run(tab, "SELECT count(*) FROM notes")).sets[0]!.rows).toEqual([[2]]);
        await run(tab, "INSERT INTO notes VALUES ('kept', 9)");
        await tab.commit();
        expect((await run(tab, "DELETE FROM notes WHERE n = 9")).transaction!.open).toBe(true);
        await tab.commit();
        expect(await adapter.countRows("", "notes")).toBe(2);
        await tab.close();
      });

      test("a CREATE in a transaction says that it saved the changes before it", async () => {
        const adapter = open();
        const tab = adapter.openSession();
        await tab.setMode("manual");
        const { messages, transaction } = await run(tab, "INSERT INTO notes VALUES ('ddl', 5); CREATE TABLE made_here (n int)");
        expect(messages.at(-1)).toContain("commits at once for CREATE");
        expect(transaction!.open).toBe(false);
        await run(adapter, "DROP TABLE made_here; DELETE FROM notes WHERE n = 5");
        await tab.close();
      });

      test("Cancel stops a sleep and a stream, and the tab works again", async () => {
        const tab = open().openSession();
        await run(tab, "SELECT 1; SET SESSION " + (maria ? "max_recursive_iterations = 100000000" : "cte_max_recursion_depth = 100000000"));
        const t0 = performance.now();
        const sleep = await run(tab, "SELECT SLEEP(20)", {}, 150);
        expect([sleep.status, sleep.errors]).toEqual(["cancelled", []]);
        expect((await run(tab, "WITH RECURSIVE g AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM g WHERE n < 90000000) SELECT n FROM g", { rowCap: 10 }, 150)).status).toBe("cancelled");
        expect(performance.now() - t0).toBeLessThan(5_000);
        expect((await run(tab, "SELECT 1")).sets[0]!.rows).toEqual([[1]]);
        await tab.close();
      }, 30_000);

      test("a killed connection with an open transaction is an error, not a silent retry", async () => {
        const adapter = open();
        const tab = adapter.openSession();
        const { sets } = await run(tab, "BEGIN; DELETE FROM notes; SELECT CONNECTION_ID()");
        await run(adapter, `KILL ${sets[0]!.rows[0]![0]}`);
        await Bun.sleep(200);
        expect((await run(tab, "SELECT 1")).errors[0]).toMatchObject({ message: expect.stringContaining("Nothing in this run was sent") });
        const next = await run(tab, "SELECT count(*) FROM notes");
        expect([next.sets[0]!.rows, next.messages[0]]).toEqual([[[2]], expect.stringContaining("Reconnected")]);
        await tab.close();
      });

      test("readOnly refuses a write in a function, and any statement that is not a read", async () => {
        const adapter = open();
        expect((await run(adapter, "SELECT add_note('x')", { readOnly: true })).errors[0]).toMatchObject({ message: expect.stringContaining("READ ONLY") });
        expect((await run(adapter, "CREATE TABLE sneaky (n int)", { readOnly: true })).errors[0]).toMatchObject({ message: expect.stringContaining("read-only") });
        expect((await run(adapter, "SELECT 1", { readOnly: true })).status).toBe("ok");
        expect((await run(adapter, "BEGIN; DELETE FROM notes")).status).toBe("error");
        expect(await adapter.countRows("", "notes")).toBe(2);
        expect((await adapter.listObjects()).map((o) => o.name)).not.toContain("sneaky");
      });
    });

    describe("BASED-TABLE-DML on MySQL", () => {
      test("pages, filters, and counts", async () => {
        const adapter = open();
        const page = await adapter.readTablePage("", "customers", { offset: 0, limit: 10, orderBy: [{ column: "name", dir: "desc" }], filters: [{ column: "made", op: "like", value: "20%" }] });
        expect(page.rows.map((r) => r[1])).toEqual(["Grace", "Ada"]);
        expect(page.rows[1]!.slice(2, 5)).toEqual(["150.50", "ok", 5]);
        expect((await adapter.readTablePage("", "notes", { offset: 1, limit: 1 })).rows).toEqual([["second", 2]]);
        expect(await adapter.countRows("", "customers", { filters: [{ column: "credit", op: "gt", value: 10 }] })).toBe(1);
      });

      test("edits use the key, and one failure undoes the batch", async () => {
        const adapter = open();
        const columns = await adapter.getTableColumns("", "customers");
        const edit = (change: object) => adapter.runCommands(buildEditCommands({ schema: "", table: "customers", columns, ...change }, adapter.dialect));
        expect(await edit({ updates: [{ key: { id: 2 }, set: { flags: 9, mood: "bad" } }] })).toEqual({ rowsAffected: [1], error: null });
        expect(await edit({ updates: [{ key: { id: 2 }, set: { mood: "bad" } }] })).toEqual({ rowsAffected: [1], error: null });
        expect((await edit({ updates: [{ key: { id: 2 }, set: { mood: null } }], inserts: [{ name: "Neg", credit: -1 }] })).error).toContain("credit_positive");
        expect((await adapter.readTablePage("", "customers", { offset: 1, limit: 1 })).rows[0]!.slice(3, 5)).toEqual(["bad", 9]);
        expect((await edit({ deletes: [{ id: 999 }] })).error).toContain("not found");
        expect(await edit({ inserts: [{ id: "18446744073709551610", name: "\\' OR 1=1 -- " }] })).toEqual({ rowsAffected: [1], error: null });
        expect((await adapter.readTablePage("", "customers", { offset: 2, limit: 1 })).rows[0]!.slice(0, 2)).toEqual(["18446744073709551610", "\\' OR 1=1 -- "]);
        expect(await edit({ inserts: [{}], deletes: [{ id: "18446744073709551610" }] })).toMatchObject({ error: null });
        await run(adapter, "DELETE FROM customers WHERE id > 2");
      });
    });

    describe("BASED-MYSQL-SCRIPT", () => {
      test("the CREATE scripts rebuild the same tables", async () => {
        const adapter = open();
        const script = async (name: string) => adapter.scriptObject({ kind: "table", details: await adapter.getTableDetails("", name) }, "create");
        const before = [await script("customers"), await script("order items")];
        expect(before[0]).not.toContain("AUTO_INCREMENT=");
        expect(before[0]).toContain("CREATE");
        const other = `${DB}_copy`;
        await run(adapter, `CREATE DATABASE ${other} CHARACTER SET utf8mb4`);
        const copy = open({}, undefined, other);
        try {
          expect((await run(copy, before.join("\n"))).errors).toEqual([]);
          const again = [await copy.scriptObject({ kind: "table", details: await copy.getTableDetails("", "customers") }, "create"), await copy.scriptObject({ kind: "table", details: await copy.getTableDetails("", "order items") }, "create")];
          expect(again).toEqual(before);
        } finally {
          await run(adapter, `DROP DATABASE ${other}`);
        }
      });

      test("views and routines run again from their own script", async () => {
        const adapter = open();
        const module = (type: string, name: string) => ({ kind: "module", type, schema: "", name, definition: "" }) as never;
        for (const [type, name] of [["view", "rich"], ["function", "add_note"], ["procedure", "two_sets"]] as const) {
          for (const action of ["drop-create", "alter"] as const) {
            const text = await adapter.scriptObject(module(type, name), action);
            expect([name, action, (await run(adapter, text)).errors]).toEqual([name, action, []]);
          }
        }
        expect((await run(adapter, "CALL two_sets(1, @t)")).sets).toHaveLength(2);
      });
    });
  });
}
