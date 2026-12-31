// Traces: BASED-PG-VALUES, BASED-PG-ENGINE, BASED-LSP-MSSQL-NATIVE
import { describe, expect, test } from "bun:test";
import { POSTGRES_DIALECT, SNOWFLAKE_DIALECT, SQLITE_DIALECT, TSQL_DIALECT, typedIdent } from "../../../core/src/db/dialect";
import { errorPosition, pgPlanTree, pgValue } from "../../../core/src/db/pgConnection";
import { buildEditCommands } from "../../../core/src/db/tableEdit";

describe("BASED-PG-VALUES: text form to wire value", () => {
  test("a number becomes a JS number only when no digit is lost", () => {
    expect(pgValue(20, "7")).toBe(7);
    expect(pgValue(20, "-9223372036854775808")).toBe("-9223372036854775808");
    expect(pgValue(1700, "1.5")).toBe(1.5);
    expect(pgValue(1700, "1.50")).toBe("1.50");
    expect(pgValue(1700, "0.12345678901234567890")).toBe("0.12345678901234567890");
    expect(pgValue(701, "Infinity")).toBe("Infinity");
    expect(pgValue(16, "f")).toBe(false);
    expect(pgValue(1184, "infinity")).toBe("infinity");
    expect(pgValue(25, null)).toBe(null);
  });

  test("an error position counts characters, not UTF-16 units", () => {
    expect(errorPosition("SELECT 1;\nSELECT '🙂', x", 10, 13)).toEqual({ textLine: 2, textColumn: 14 });
    expect(errorPosition("SELECT x", 0, 8)).toEqual({ textLine: 1, textColumn: 8 });
  });

  test("a plan node's own time excludes its children, over all loops", () => {
    const tree = pgPlanTree({
      "Node Type": "Nested Loop", "Actual Total Time": 10, "Actual Loops": 1, "Actual Rows": 4, "Plan Rows": 3,
      Plans: [{ "Node Type": "Index Scan", "Relation Name": "t", "Index Name": "ix", "Index Cond": "(a = 1)", "Actual Total Time": 2, "Actual Loops": 4, "Actual Rows": 1 }],
    });
    expect(tree).toMatchObject({
      operator_timing: 2, operator_cardinality: 4,
      children: [{ operator_type: "Index Scan", operator_timing: 8, operator_cardinality: 4, extra_info: { Table: "t · ix", Condition: ["Index Cond: (a = 1)"] } }],
    });
  });
});

describe("BASED-PG-ENGINE: names", () => {
  test("completion quotes a name only when the bare form would not find it", () => {
    expect(["orders", "Orders", "order", "a b", "2x"].map((n) => typedIdent(POSTGRES_DIALECT, n))).toEqual(["orders", '"Orders"', '"order"', '"a b"', '"2x"']);
    expect(["Orders", "order-items"].map((n) => typedIdent(SQLITE_DIALECT, n))).toEqual(["Orders", '"order-items"']);
    expect(["ORDERS", "orders"].map((n) => typedIdent(SNOWFLAKE_DIALECT, n))).toEqual(["ORDERS", '"orders"']);
    expect(["Orders", "User"].map((n) => typedIdent(TSQL_DIALECT, n))).toEqual(["Orders", "[User]"]);
  });

  test("edit commands number their placeholders and escape quotes in names", () => {
    const [cmd] = buildEditCommands(
      { schema: "public", table: 'a"b', columns: [{ name: "id", isPrimaryKey: true }], updates: [{ key: { id: 1 }, set: { x: "v", y: null } }] },
      POSTGRES_DIALECT,
    );
    expect(cmd!.sql).toBe('UPDATE "public"."a""b" SET "x"=$1, "y"=$2 WHERE "id"=$3');
    expect(cmd!.params!.map((p) => p.value)).toEqual(["v", null, 1]);
  });
});
