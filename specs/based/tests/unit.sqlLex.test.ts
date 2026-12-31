// Traces: BASED-SQL-LEX
import { describe, expect, test } from "bun:test";
import { lex, LEX_RULES, nameOf, splitStatements, statementAt, type DialectId } from "@based/sql";

const ALL = Object.keys(LEX_RULES) as DialectId[];
const texts = (sql: string, d: DialectId) => splitStatements(sql, d).map((s) => s.text);
const kinds = (sql: string, d: DialectId) => lex(sql, d).filter((t) => t.kind !== "space").map((t) => [t.kind, t.text]);

describe("BASED-SQL-LEX: tokens", () => {
  test("tokens cover the text exactly, whatever it holds", () => {
    const nasty = ["", "'", "E'", "$$", "$a$ x", "[", "`", "/*", "--", "//", "\u{1F600}a\u00a0b", "DELIMITER $$\nx$$", "\r\n\tGO\r\n", "1e", "0x", "\\'"];
    for (const d of ALL) {
      for (const a of nasty) {
        for (const b of nasty) {
          const sql = a + b;
          expect(lex(sql, d).map((t) => t.text).join("")).toBe(sql);
        }
      }
    }
  });

  test("double quotes are a name, except in MySQL where they are a string", () => {
    for (const d of ALL) expect(kinds('"a b"', d)[0]![0]).toBe(d === "mysql" ? "string" : "ident");
  });

  test("line comment marks", () => {
    const isComment = (sql: string, d: DialectId) => kinds(sql, d)[0]![0] === "comment";
    expect(ALL.filter((d) => isComment("-- x", d))).toEqual(ALL);
    expect(ALL.filter((d) => isComment("--x", d))).toEqual(ALL.filter((d) => d !== "mysql"));
    expect(ALL.filter((d) => isComment("# x", d))).toEqual(["mysql"]);
    expect(ALL.filter((d) => isComment("// x", d))).toEqual(["snowflake"]);
  });

  test("nested block comments", () => {
    const nested = ALL.filter((d) => kinds("/* a /* b */ c */", d).length === 1);
    expect(nested).toEqual(["tsql", "postgres", "duckdb"]);
  });

  test("nameOf removes quotes and undoubles the closing mark", () => {
    expect(nameOf(lex("[a]]b]", "tsql")[0]!)).toBe("a]b");
    expect(nameOf(lex('"a""b"', "postgres")[0]!)).toBe('a"b');
    expect(nameOf(lex("`a``b`", "mysql")[0]!)).toBe("a`b");
  });
});

describe("BASED-SQL-LEX: splitStatements", () => {
  test("a `;` inside any literal does not split, in every dialect", () => {
    for (const d of ALL) expect(texts("SELECT ';' /* ; */ -- ;\n, 2; SELECT 3", d)).toEqual(["SELECT ';' /* ; */ -- ;\n, 2", "SELECT 3"]);
  });

  test("Postgres: a dollar-quoted body and a BEGIN ATOMIC body stay whole", () => {
    const plpgsql = "CREATE FUNCTION f() RETURNS int AS $fn$ BEGIN; x := 'a'; RETURN 1; END; $fn$ LANGUAGE plpgsql";
    expect(texts(`${plpgsql}; SELECT 1`, "postgres")).toEqual([plpgsql, "SELECT 1"]);
    const atomic = "CREATE FUNCTION g() RETURNS int BEGIN ATOMIC SELECT 1; SELECT 2; END";
    expect(texts(`${atomic}; SELECT 1`, "postgres")).toEqual([atomic, "SELECT 1"]);
  });

  test("SQLite: a trigger body stays whole; BEGIN and END as transaction commands split", () => {
    const trigger = "CREATE TRIGGER trg AFTER INSERT ON t BEGIN UPDATE t SET a = CASE WHEN 1 THEN 2 END; DELETE FROM u; END";
    expect(texts(`${trigger}; SELECT 1;`, "sqlite")).toEqual([trigger, "SELECT 1"]);
    expect(texts("BEGIN; INSERT INTO t VALUES (1); END;", "sqlite")).toEqual(["BEGIN", "INSERT INTO t VALUES (1)", "END"]);
    expect(texts("BEGIN IMMEDIATE; SELECT 1; COMMIT", "sqlite")).toEqual(["BEGIN IMMEDIATE", "SELECT 1", "COMMIT"]);
  });

  test("MySQL: DELIMITER changes the terminator and is not sent; END IF does not close the body", () => {
    const proc = "CREATE PROCEDURE p() BEGIN IF 1 THEN SELECT 1; END IF; SELECT 2; END";
    expect(texts(`DELIMITER $$\n${proc}$$\nDELIMITER ;\nSELECT 3;`, "mysql")).toEqual([proc, "SELECT 3"]);
    expect(texts(`${proc};\nSELECT 3`, "mysql")).toEqual([proc, "SELECT 3"]);
  });

  test("Snowflake: a scripting block stays whole", () => {
    const block = "BEGIN FOR r IN c DO LET x := 1; END FOR; RETURN 1; END";
    expect(texts(`${block}; SELECT 1`, "snowflake")).toEqual([block, "SELECT 1"]);
  });

  test("a quoted or dotted name that looks like a block word opens no block", () => {
    expect(texts('SELECT t.begin, "case" FROM t; SELECT 2', "postgres")).toHaveLength(2);
  });

  test("line and offset point at the statement in the script", () => {
    expect(splitStatements("SELECT 1;\n-- note\nSELECT 2;", "duckdb").map((s) => [s.line, s.offset])).toEqual([
      [1, 0],
      [3, 9],
    ]);
  });
});

test("BASED-RUN-SCOPE: the cursor inside a trigger body picks the whole trigger", () => {
  const trigger = "CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT 1; SELECT 2; END;";
  const sql = `SELECT 0;\n${trigger}\nSELECT 3;`;
  const span = statementAt(sql, sql.indexOf("SELECT 2"), "sqlite")!;
  expect(sql.slice(span.start, span.end)).toBe(trigger);
});
