// Traces: BASED-MYSQL-VALUES, BASED-MYSQL-ENGINE
import { describe, expect, test } from "bun:test";
import { splitStatements } from "@based/sql";
import { MYSQL_DIALECT, typedIdent } from "../../../core/src/db/dialect";
import { errorPlace, jsonPlanTree, mysqlPlanTree, mysqlTypeName, mysqlValue, parsePlan } from "../../../core/src/db/mysqlConnection";
import { buildEditCommands } from "../../../core/src/db/tableEdit";
import { coerceCsv } from "../../../core/src/import/coerce";

const field = (columnType: number, characterSet = 63, flags = 0) => ({ name: "x", columnType, characterSet, flags });
const text = (columnType: number, s: string) => mysqlValue(field(columnType), Buffer.from(s));

describe("BASED-MYSQL-VALUES", () => {
  test("a number becomes a JS number only when no digit is lost", () => {
    expect([text(8, "7"), text(8, "18446744073709551610"), text(246, "1.50"), text(3, "007"), text(5, "1.5e300")]).toEqual([7, "18446744073709551610", "1.50", "007", 1.5e300]);
    expect(mysqlValue(field(16), Buffer.from([1, 0]))).toBe(256);
    expect(mysqlValue(field(16), Buffer.alloc(8, 255))).toBe("18446744073709551615");
    expect(text(12, "0000-00-00 00:00:00")).toBe("0000-00-00 00:00:00");
  });

  test("the character set tells binary from text", () => {
    expect(mysqlValue(field(252, 63), Buffer.from("ab"))).toEqual({ $: "bin", len: 2, preview: "0x6162" });
    expect(mysqlValue(field(252, 45), Buffer.from("é"))).toBe("é");
    expect(text(245, '{"a":1}')).toBe('{"a":1}');
    expect([field(252), field(252, 45), field(254, 45, 256), field(8, 63, 32), field(13, 63, 32)].map(mysqlTypeName)).toEqual(["blob", "text", "enum", "bigint unsigned", "year"]);
  });

  test("an error place counts from the statement's own line", () => {
    const sql = "SELECT 1;\n/* c */ SELECT a,\n  b FORM t";
    const stmt = splitStatements(sql, "mysql")[1]!;
    expect(errorPlace(sql, stmt, "… near 'FORM t' at line 2")).toEqual({ textLine: 3, textColumn: 5 });
    expect(errorPlace(sql, stmt, "… near '' at line 2")).toEqual({ textLine: 3 });
    expect(errorPlace(sql, stmt, "Unknown column 'x'")).toEqual({ textLine: 2 });
  });

  test("MySQL's text plan becomes a tree with each node's own time", () => {
    const tree = mysqlPlanTree(
      [
        "-> Nested loop inner join  (cost=1.1 rows=3) (actual time=0.1..10 rows=4 loops=1)",
        "    -> Filter: (o.line > 0)  (cost=0.35 rows=1) (actual time=0.03..2 rows=2 loops=1)",
        "        -> Table scan on o  (cost=0.35 rows=1) (actual time=0.02..1.5 rows=2 loops=1)",
        "    -> Single-row index lookup on c using PRIMARY (id=o.customer)  (cost=0.35 rows=1) (actual time=0.01..3 rows=1 loops=2)",
      ].join("\n"),
    )!;
    expect(tree).toMatchObject({ operator_type: "Nested loop inner join", operator_timing: 2, operator_cardinality: 4, extra_info: { "Estimated Cardinality": 3 } });
    expect(tree.children).toMatchObject([
      { operator_type: "Filter", operator_timing: 0.5, extra_info: { Condition: ["(o.line > 0)"] }, children: [{ operator_type: "Table scan", extra_info: { Table: "o" } }] },
      { operator_type: "Single-row index lookup", operator_timing: 6, operator_cardinality: 2, extra_info: { Table: "c · PRIMARY", Condition: ["(id=o.customer)"] } },
    ]);
  });

  test("MariaDB's JSON plan can hold text that breaks JSON", () => {
    const value = String.raw`t.a = 'it\'s "x", \\d \n' and t.b = '` + "\u0001'";
    const text = `{\n  "query_block": {\n    "select_id": 1,\n    "attached_condition": "${value}",\n    "ref": ["const"]\n  }\n}`;
    expect(parsePlan(text)).toEqual({ query_block: { select_id: 1, attached_condition: value, ref: ["const"] } });
  });

  test("MariaDB's JSON plan becomes the same shape", () => {
    const tree = jsonPlanTree("query_block", {
      select_id: 1, cost: 0.1,
      nested_loop: [{ table: { table_name: "t", access_type: "ALL", rows: 5, r_rows: 2, r_loops: 3, r_table_time_ms: 0.5, r_other_time_ms: 0.25, attached_condition: "t.n > 0", r_engine_stats: {} } }],
    });
    expect(tree).toMatchObject({
      operator_type: "Query block",
      children: [{ operator_type: "Table scan", operator_cardinality: 6, operator_timing: 0.75, extra_info: { Table: "t", "Estimated Cardinality": 5, Condition: ["attached condition: t.n > 0"] }, children: [] }],
    });
  });
});

describe("BASED-MYSQL-ENGINE: names and edits", () => {
  test("names use backticks, and a row of defaults has MySQL's form", () => {
    expect(["orders", "order", "a`b"].map((n) => typedIdent(MYSQL_DIALECT, n))).toEqual(["orders", "`order`", "`a``b`"]);
    const commands = buildEditCommands({ schema: "", table: "t", columns: [{ name: "id", isPrimaryKey: true }], inserts: [{}], deletes: [{ id: 1 }] }, MYSQL_DIALECT);
    expect(commands.map((c) => c.sql).sort()).toEqual(["DELETE FROM `t` WHERE `id`=?", "INSERT INTO `t` () VALUES ()"]);
  });

  test("a CSV number with more than 15 digits stays text", () => {
    const column = (type: string) => ({ name: "c", type, nullable: true }) as never;
    expect(coerceCsv(column("decimal"), "0.12345678901234567", { nullEmpty: true })).toEqual({ value: "0.12345678901234567" });
    expect(coerceCsv(column("bigint unsigned"), "42", { nullEmpty: true })).toEqual({ value: 42 });
    expect(coerceCsv(column("mediumint unsigned"), "x", { nullEmpty: true })).toMatchObject({ error: expect.stringContaining("not a number") });
  });
});
