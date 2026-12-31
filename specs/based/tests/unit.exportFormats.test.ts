// Traces: BASED-EXPORT-FULL, BASED-EXPORT-JSON, BASED-EXPORT-SQL
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ExcelJS from "exceljs";
import { exportData, InsertScript, jsonKeys, sqlLiteral, type DatabaseAdapter, type ExportFormat, type QueryChunk, type WireValue } from "@based/core";
import { DUCKDB_DIALECT, MYSQL_DIALECT, POSTGRES_DIALECT, SNOWFLAKE_DIALECT, SQLITE_DIALECT, TSQL_DIALECT } from "../../../core/src/db/dialect";

const dir = mkdtempSync(join(tmpdir(), "based-exportformats-"));
const bin: WireValue = { $: "bin", len: 2, preview: "0xab01" };
const vec: WireValue = { $: "vec", dim: 2, preview: [0.5, 1] };

/** An adapter that answers each query with these chunks. */
function adapterOf(chunks: QueryChunk[], status: "ok" | "error" = "ok"): DatabaseAdapter {
  return {
    dialect: SQLITE_DIALECT,
    capabilities: { sql: true, orderedBrowse: true },
    execute(_sql: string, onChunk: (c: QueryChunk) => void) {
      return { cancel() {}, completion: Promise.resolve().then(() => (chunks.forEach(onChunk), { status, durationMs: 0 })) };
    },
  } as unknown as DatabaseAdapter;
}

const resultSet = (names: string[], rows: WireValue[][]): QueryChunk[] => [
  { type: "resultset", columns: names.map((name) => ({ name, type: "" })) },
  { type: "rows", rows },
  { type: "resultsetEnd", rowCount: rows.length, truncated: false },
];

async function write(format: ExportFormat, chunks: QueryChunk[], result = 0, file = `out${result}.${format}`): Promise<string> {
  const path = join(dir, file);
  await exportData(adapterOf(chunks), { kind: "sql", sql: "SELECT 1", result }, format, path);
  return path;
}

describe("BASED-EXPORT-JSON", () => {
  test("a repeated column name gets a number, and never takes the name of another column", () => {
    expect(jsonKeys(["id", "id", "id_2", "id"])).toEqual(["id", "id_3", "id_2", "id_4"]);
  });

  test("JSON is one array, JSON Lines is one object on each line, and both keep types", async () => {
    const rows: WireValue[][] = [[1, "a\n\"b\"", null, true], ["9007199254740993", bin, vec, false]];
    const objects = [
      { a: 1, b: 'a\n"b"', c: null, d: true },
      { a: "9007199254740993", b: "0xab01", c: [0.5, 1], d: false },
    ];
    expect(JSON.parse(readFileSync(await write("json", resultSet(["a", "b", "c", "d"], rows)), "utf8"))).toEqual(objects);
    const lines = readFileSync(await write("jsonl", resultSet(["a", "b", "c", "d"], rows)), "utf8").split("\n");
    expect(lines.slice(0, 2).map((l) => JSON.parse(l))).toEqual(objects);
    expect(lines).toHaveLength(3);
    expect(JSON.parse(readFileSync(await write("json", resultSet(["a"], []), 0, "none.json"), "utf8"))).toEqual([]);
  });
});

describe("BASED-EXPORT-SQL", () => {
  test("literals follow the dialect", () => {
    const all = (v: WireValue, type = "text") => [TSQL_DIALECT, POSTGRES_DIALECT, SQLITE_DIALECT, MYSQL_DIALECT, SNOWFLAKE_DIALECT, DUCKDB_DIALECT].map((d) => sqlLiteral(v, type, d));
    expect(all("it's \\n")).toEqual(["N'it''s \\n'", "'it''s \\n'", "'it''s \\n'", "'it''s \\\\n'", "'it''s \\\\n'", "'it''s \\n'"]);
    expect(all(bin)).toEqual(["0xab01", "'\\xab01'", "X'ab01'", "X'ab01'", "X'ab01'", "from_hex('ab01')"]);
    expect(all(true)).toEqual(["1", "TRUE", "1", "TRUE", "TRUE", "TRUE"]);
  });

  test("text is a bare number only in a number column", () => {
    const literal = (v: string, type: string) => sqlLiteral(v, type, POSTGRES_DIALECT);
    expect(literal("12345678901234567890.10", "numeric")).toBe("12345678901234567890.10");
    expect(literal("007", "text")).toBe("'007'");
    expect(literal("5", "interval")).toBe("'5'");
    expect(literal("NaN", "numeric")).toBe("'NaN'");
    expect(literal("1); DROP TABLE t; --", "int4")).toBe("'1); DROP TABLE t; --'");
  });

  test("100 rows go in one INSERT", () => {
    const script = new InsertScript({ table: "t", skip: new Set(["b"]), identity: false }, SQLITE_DIALECT);
    let sql = script.start([{ name: "a", type: "" }, { name: "b", type: "" }]);
    for (let i = 0; i < 101; i++) sql += script.row([i, "no"]);
    sql += script.end();
    expect(sql.match(/INSERT INTO t \(a\) VALUES/g)).toHaveLength(2);
    expect(sql.endsWith("VALUES\n(100);\n")).toBe(true);
  });

  test("a query's script inserts into the name of the file", async () => {
    const sql = readFileSync(await write("sql", resultSet(["a"], [[1]]), 0, "my orders.sql"), "utf8");
    expect(sql).toBe('INSERT INTO "my orders" (a) VALUES\n(1);\n');
  });
});

describe("BASED-EXPORT-FULL", () => {
  test("only the chosen result set is written", async () => {
    const chunks = [...resultSet(["a"], [[1]]), ...resultSet(["b"], [[2]])];
    expect(readFileSync(await write("csv", chunks, 1), "utf8")).toBe("b\r\n2\r\n");
  });

  test("CSV holds whole binary values and vectors", async () => {
    expect(readFileSync(await write("csv", resultSet(["a", "b"], [[bin, vec]]), 0, "bin.csv"), "utf8")).toBe('a,b\r\n0xab01,"[0.5,1]"\r\n');
  });

  test("an error after some rows keeps the old file and leaves no part", async () => {
    const path = join(dir, "keep.csv");
    writeFileSync(path, "old");
    const chunks: QueryChunk[] = [...resultSet(["a"], [[1]]).slice(0, 2), { type: "error", message: "divide by zero" }];
    await expect(exportData(adapterOf(chunks, "error"), { kind: "sql", sql: "SELECT 1" }, "csv", path)).rejects.toThrow("divide by zero");
    expect(readFileSync(path, "utf8")).toBe("old");
    expect(existsSync(`${path}.part`)).toBe(false);
  });

  test("Excel gets numbers as numbers, and a note when a value is too long for a cell", async () => {
    const path = join(dir, "long.xlsx");
    const { note } = await exportData(adapterOf(resultSet(["n", "t"], [[1.5, "x".repeat(40_000)], [null, "ok"]])), { kind: "sql", sql: "SELECT 1" }, "xlsx", path);
    expect(note).toContain("1 value was longer");
    const book = new ExcelJS.Workbook();
    await book.xlsx.readFile(path);
    const sheet = book.getWorksheet("Results")!;
    expect(sheet.getRow(1).values).toEqual([, "n", "t"] as never);
    expect(sheet.getCell("A2").value).toBe(1.5);
    expect(String(sheet.getCell("B2").value)).toHaveLength(32_767);
    expect(sheet.getCell("B3").value).toBe("ok");
  });
});
