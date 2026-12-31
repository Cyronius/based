// Traces: BASED-TRANSFER-TYPES, BASED-TRANSFER-UI
import { expect, test } from "bun:test";
import { meaningOf, parentsFirst, SQLITE_DIALECT, transferLiteral, TSQL_DIALECT, typeFor } from "@based/core";
import type { TransferResult } from "../../../ui/src/api/client";
import { transferOutcome } from "../../../ui/src/lib/transfer";

test("BASED-TRANSFER-TYPES: a type keeps its size, and a key gets a type that the engine can index", () => {
  const to = (type: string, from: Parameters<typeof meaningOf>[1], target: Parameters<typeof typeFor>[1], key = false) => typeFor(meaningOf(type, from), target, { key, vectors: false });
  expect(to("bigint(20) unsigned", "mysql", "postgres")).toBe("numeric(20,0)");
  expect(to("int(10) unsigned", "mysql", "tsql")).toBe("bigint");
  expect(to("NUMBER(38,0)", "snowflake", "tsql")).toBe("decimal(38,0)");
  expect(to("TIMESTAMP_TZ(9)", "snowflake", "postgres")).toBe("timestamp with time zone");
  expect(to("timestamp(3) with time zone", "postgres", "tsql")).toBe("datetimeoffset(7)");
  expect(to("timestamp", "tsql", "postgres")).toBe("bytea");
  expect(to("nvarchar(max)", "tsql", "mysql")).toBe("longtext");
  expect(to("text", "postgres", "tsql", true)).toBe("nvarchar(450)");
  expect(to("VARCHAR(20)", "sqlite", "postgres")).toBe("text");
  expect(to("integer[]", "postgres", "sqlite")).toBe("TEXT");
});

test("BASED-TRANSFER-TYPES: a value takes the form that the target column reads", () => {
  expect(transferLiteral(5, "nvarchar(50)", TSQL_DIALECT)).toBe("N'5'");
  expect(transferLiteral("123456789012345678.5", "decimal(38,2)", TSQL_DIALECT)).toBe("N'123456789012345678.5'");
  expect(transferLiteral("2026-02-02 20:05:06.5-06", "datetimeoffset(7)", TSQL_DIALECT)).toBe("N'2026-02-02 20:05:06.5 -06:00'");
  expect(transferLiteral("2026-02-03 00:00:00.000", "date", SQLITE_DIALECT)).toBe("'2026-02-03'");
  expect(transferLiteral(true, "INTEGER", SQLITE_DIALECT)).toBe("1");
});

test("BASED-TRANSFER: tables that refer to each other in a circle keep their order", () => {
  const key = (table: string, refTable: string) => ({ name: "", schema: "", table, columns: [], refSchema: "", refTable, refColumns: [] });
  const names = (keys: ReturnType<typeof key>[]) => parentsFirst(["a", "b", "c"].map((name) => ({ schema: "", name })), keys).map((t) => t.name);
  expect(names([key("a", "c"), key("a", "a")])).toEqual(["c", "a", "b"]);
  expect(names([key("a", "b"), key("b", "a")])).toEqual(["b", "a", "c"]);
});

test("BASED-TRANSFER-UI: the result names each table that failed or stayed as it was", () => {
  const t = (name: string, outcome: TransferResult["outcome"], rows = 0, error: string | null = null) => ({ name, target: name, rows, outcome, error });
  expect(transferOutcome([t("a", "copied", 1), t("b", "copied", 2)])).toEqual({ state: "done", rows: 3, message: "2 tables, 3 rows" });
  expect(transferOutcome([t("a", "failed", 0, "no space"), t("b", "copied", 2), t("c", "skipped")])).toEqual({
    state: "error",
    rows: 2,
    message: "a failed: no space. 1 table, 2 rows. not copied, because the target has them: c",
  });
});
