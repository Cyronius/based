// Traces: BASED-AGENT-RUNQUERY, BASED-RUN-SCOPE
// isReadOnly gates the agent's run_query and decides whether chat SQL gets Run or Open.
// statementAt picks what Ctrl+Enter runs.
import { describe, expect, test } from "bun:test";
import { isReadOnly, statementAt as statementIn, type DialectId } from "@based/sql";

const ALL: DialectId[] = ["tsql", "postgres", "sqlite", "mysql", "snowflake", "duckdb"];
const statementAt = (sql: string, offset: number) => statementIn(sql, offset, "tsql");

const CASES: Array<[sql: string, readOnly: boolean, dialects?: DialectId[]]> = [
  ["SELECT * FROM dbo.Orders", true],
  ["  (SELECT 1)", true],
  ["WITH c AS (SELECT 1 AS x) SELECT x FROM c", true],
  ["SELECT 'DROP TABLE x' AS s", true],
  ["SELECT 1 -- then DELETE everything", true],
  ["/* UPDATE */ SELECT 1", true],
  ["SELECT 1; SELECT 2;", true],
  [";WITH c AS (SELECT 1 AS x) SELECT x FROM c", true],
  ["SELECT 'it''s -- fine /* here' AS a FROM t -- don't", true],
  ["SELECT 1.5, 1e5, 1E+3, .5 FROM t1 WHERE d > '2024-01-01'", true],
  ["SELECT 'https://x.y/z' AS url, 'é — ok' AS n, naïve FROM t", true],
  ["SELECT 1\r\nGO\r\nSELECT 2\r\nGO\r\n-- end", true, ["tsql"]],
  ["SELECT @delete, #update.id FROM #update", true, ["tsql"]],
  ["SELECT [update] FROM [it's]", true, ["tsql", "sqlite"]],
  ["SELECT `delete` FROM t", true, ["mysql", "sqlite"]],
  ["SELECT v:a.b[0]::string, $1 FROM t", true, ["snowflake"]],
  ["SELECT $$raw 'text'; DELETE$$ AS s", true, ["postgres", "snowflake", "duckdb"]],
  ["SELECT 'C:\\'", true, ["tsql", "postgres", "sqlite", "duckdb"]],

  ["WITH c AS (SELECT 1 AS x) DELETE FROM t WHERE id IN (SELECT x FROM c)", false],
  ["WITH c AS (DELETE FROM t RETURNING *) SELECT * FROM c", false],
  ["SELECT * INTO dbo.Copy FROM dbo.Orders", false],
  ["EXEC dbo.DoThing", false],
  ["UPDATE t SET a = 1", false],
  ["SELECT 1; DROP TABLE t", false],
  ["SELECT 1; COPY t TO 'x.csv'", false],
  ["SELECT 1; CALL p()", false],
  ["", false],
  ["-- only a comment", false],
  // A comment or quote mark inside another literal must not hide the next statement.
  ["SELECT '--' ; DELETE FROM t", false],
  ["SELECT '/*' ; DELETE FROM t ; SELECT '*/'", false],
  ["SELECT 1 /* ' */; DELETE FROM t; SELECT 'x'", false],
  ["SELECT 1 -- it's\n; DELETE FROM t; SELECT 'x'", false],
  ["SELECT \"a'b\" FROM t; DELETE FROM t; SELECT 'x'", false],
  ["SELECT [a'b] FROM t; DELETE FROM t; SELECT 'x'", false, ["tsql", "sqlite"]],
  ["SELECT `a'b` FROM t; DELETE FROM t; SELECT 'x'", false, ["mysql", "sqlite"]],
  ["SELECT 'a\\''; DELETE FROM t; SELECT ''", false, ["mysql", "snowflake"]],
  ["SELECT 'a\\'; DELETE FROM t --'", false, ["tsql", "postgres", "sqlite", "duckdb"]],
  ["SELECT $$it's$$; DELETE FROM t; SELECT 'x'", false, ["postgres", "snowflake", "duckdb"]],
  ["SELECT $q$ ' $q$; DELETE FROM t; SELECT 'x'", false, ["postgres", "duckdb"]],
  ["SELECT E'\\'', 'a\\'; DELETE FROM t --'", false, ["postgres", "duckdb"]],
  ["SELECT E'a'\n'b\\'' ; DELETE FROM t --'", false, ["postgres", "duckdb"]],
  ["SELECT 1 // it's\n; DELETE FROM t; SELECT 'x'", false, ["snowflake"]],
  ["SELECT 1 # it's\n; DELETE FROM t; SELECT 'x'", false, ["mysql"]],
  ["SELECT 1 --' \n; DELETE FROM t; SELECT 'x'", false],
  ["SELECT 1 /*! ; DELETE FROM t */", false, ["mysql"]],
  ["SELECT 1 /*M! ; DELETE FROM t */", false, ["mysql"]],
  ["DELIMITER //\nSELECT 1//", false, ["mysql"]],
  // T-SQL needs no `;` between statements, and a procedure call needs no EXEC at a batch start.
  ["SELECT 1\nGO\nsp_rename 'a', 'b'", false, ["tsql"]],
  ["SELECT 1\nGO\n[sp_rename] 'a', 'b'", false, ["tsql"]],
  ["SELECT 1DELETE FROM t", false],
  ["SELECT 0xINSERT t VALUES (1)", false],
  ["SELECT 1 AS a KILL 53", false, ["tsql"]],
  ["SELECT 1 AS a ROLLBACK", false, ["tsql"]],
  // Text that never closes, or that engines read differently, is refused.
  ["SELECT 'open", false],
  ["SELECT 1 /* open", false],
  ["SELECT 1 /* a /* b */ ' */; DELETE FROM t --'", false],
  ["SELECT 1 -- a\rDELETE FROM t", false],
];

describe("BASED-AGENT-RUNQUERY: isReadOnly per dialect", () => {
  for (const [sql, expected, dialects = ALL] of CASES) {
    test(`${dialects === ALL ? "all" : dialects.join(", ")}: ${JSON.stringify(sql)}`, () => {
      expect(dialects.map((d) => [d, isReadOnly(sql, d)])).toEqual(dialects.map((d) => [d, expected]));
    });
  }
});

/** The statement text Ctrl+Enter would run with the cursor at the `|` marker. */
function runAt(marked: string): string | null {
  const offset = marked.indexOf("|");
  const sql = marked.slice(0, offset) + marked.slice(offset + 1);
  const span = statementAt(sql, offset);
  return span ? sql.slice(span.start, span.end) : null;
}

describe("BASED-RUN-SCOPE: statementAt", () => {
  test("picks the statement under the cursor among `;`-separated ones", () => {
    expect(runAt("SELECT 1;\nSELECT |2;\nSELECT 3;")).toBe("SELECT 2;");
    expect(runAt("SELECT |1; SELECT 2;")).toBe("SELECT 1;");
  });

  test("a cursor just past `;` or in trailing spaces stays on that statement", () => {
    expect(runAt("SELECT 1;|\nSELECT 2;")).toBe("SELECT 1;");
    expect(runAt("SELECT 1;   |\nSELECT 2;")).toBe("SELECT 1;");
  });

  test("GO lines separate batches", () => {
    expect(runAt("SELECT 1\nGO\nSELECT |2\ngo -- end\nSELECT 3")).toBe("SELECT 2");
    expect(runAt("SELECT |1\r\nGO\r\nSELECT 2")).toBe("SELECT 1");
  });

  test("`;` inside strings, comments, brackets, and parens does not split", () => {
    expect(runAt("SELECT 'a;b' AS [x;y] -- c;d\n/* e;f */ FROM t|;\nSELECT 2;")).toBe(
      "SELECT 'a;b' AS [x;y] -- c;d\n/* e;f */ FROM t;",
    );
    expect(runAt("SELECT (SELECT 1; |) AS v;")).toBe("SELECT (SELECT 1; ) AS v;");
  });

  test("a procedure body with BEGIN…END stays whole; BEGIN TRAN does not open a block", () => {
    const proc = "CREATE PROCEDURE p AS\nBEGIN\n  SELECT 1;\n  SELECT |CASE WHEN 1=1 THEN 2 END;\nEND;";
    expect(runAt(proc)).toBe(proc.replace("|", ""));
    expect(runAt("BEGIN TRAN;\nUPDATE t SET a = |1;\nCOMMIT;")).toBe("UPDATE t SET a = 1;");
  });

  test("a blank line between statements belongs to the next one; at the end, to the previous", () => {
    expect(runAt("SELECT 1;\n|\nSELECT 2;")).toBe("SELECT 2;");
    expect(runAt("SELECT 1;\n\n|")).toBe("SELECT 1;");
  });

  test("a single statement without `;` is the whole text; empty text has none", () => {
    expect(runAt("  SELECT *\n  FROM t|  ")).toBe("SELECT *\n  FROM t");
    expect(runAt("  | -- just a comment")).toBeNull();
  });
});
