// Traces: BASED-UI-READONLY-MIRROR, BASED-RUN-SCOPE
// The webview's isReadOnly decides whether chat SQL gets Run or Open; it must agree with core's
// classifier, which gates the agent's run_query. statementAt picks what Ctrl+Enter runs.
import { describe, expect, test } from "bun:test";
import { isReadOnly as uiIsReadOnly, statementAt } from "../../../ui/src/lib/sqlText";
import { isReadOnly as coreIsReadOnly } from "../../../core/src/db/classify";

const CASES: Array<[string, boolean]> = [
  ["SELECT * FROM dbo.Orders", true],
  ["  (SELECT 1)", true],
  ["WITH c AS (SELECT 1 AS x) SELECT x FROM c", true],
  ["WITH c AS (SELECT 1 AS x) DELETE FROM t WHERE id IN (SELECT x FROM c)", false],
  ["SELECT * INTO dbo.Copy FROM dbo.Orders", false],
  ["EXEC dbo.DoThing", false],
  ["UPDATE t SET a = 1", false],
  ["SELECT 'DROP TABLE x' AS s", true],
  ["SELECT 1 -- then DELETE everything", true],
  ["/* UPDATE */ SELECT 1", true],
  ["SELECT 1; DROP TABLE t", false],
  ["", false],
  ["-- only a comment", false],
  // Comment and quote marks inside other literals must not hide the next statement.
  ["SELECT '--' ; DELETE FROM t", false],
  ["SELECT '/*' ; DELETE FROM t ; SELECT '*/'", false],
  ["SELECT [a'b] FROM t; DELETE FROM t; SELECT 'x'", false],
  ["SELECT \"a'b\" FROM t; DELETE FROM t; SELECT 'x'", false],
  ["SELECT 1 /* ' */; DELETE FROM t; SELECT 'x'", false],
  ["SELECT 1 -- it's\n; DELETE FROM t; SELECT 'x'", false],
  // Snowflake: backslash escapes, $$ strings, and // comments.
  ["SELECT 'a\\''; DELETE FROM t; SELECT ''", false],
  ["SELECT $$it's$$; DELETE FROM t; SELECT 'x'", false],
  ["SELECT 1 // it's\n; DELETE FROM t; SELECT 'x'", false],
  // DuckDB: E'' strings, their continuation on a new line, and $tag$ strings.
  ["SELECT E'\\'', 'a\\'; DELETE FROM t --'", false],
  ["SELECT E'a'\n'b\\'' // 1; DELETE FROM t --'", false],
  ["SELECT $q$ ' $q$; DELETE FROM t; SELECT 'x'", false],
  // SQL Server: GO splits a batch even inside a string or comment.
  ["SELECT '\nGO\nDELETE FROM t\nGO\n'", false],
  ["SELECT 1 /*\nGO\nDELETE FROM t\nGO\n*/", false],
  ["SELECT 1\nGO\nsp_rename 'a', 'b'", false],
  ["SELECT 1\nGO\n[sp_rename] 'a', 'b'", false],
  ["SELECT 1DELETE FROM t", false],
  ["SELECT 0xINSERT t VALUES (1)", false],
  ["SELECT 1 AS a KILL 53", false],
  ["SELECT 1 AS a ROLLBACK", false],
  // Text that engines read differently, or that never closes, is refused.
  ["SELECT 'open", false],
  ["SELECT 1 /* open", false],
  ["SELECT 1 /* a /* b */ ' */; DELETE FROM t --'", false],
  ["SELECT 1 -- a\rDELETE FROM t", false],
  // Every statement must be a read.
  ["SELECT 1; COPY t TO 'x.csv'", false],
  ["SELECT 1; CALL p()", false],
  // Ordinary reads stay allowed.
  ["SELECT 1; SELECT 2;", true],
  [";WITH c AS (SELECT 1 AS x) SELECT x FROM c", true],
  ["SELECT 1\r\nGO\r\nSELECT 2\r\nGO\r\n-- end", true],
  ["SELECT 'it''s -- fine /* here' AS [a b], \"c d\" FROM t -- don't", true],
  ["SELECT 1.5, 1e5, 1E+3, 0xFF, .5 FROM t1 WHERE d > '2024-01-01'", true],
  ["SELECT v:a.b[0]::string, $1 FROM t", true],
  ["SELECT $$raw 'text'$$ AS s", true],
  ["SELECT list[1:2], ['a', 'b'] FROM t", true],
  ["SELECT 'https://x.y/z' AS url, N'é — ok' AS n, naïve FROM t", true],
  ["SELECT @deleteCount, last_update FROM #updates", true],
];

describe("BASED-UI-READONLY-MIRROR: ui isReadOnly mirrors core classify", () => {
  for (const [sql, expected] of CASES) {
    test(JSON.stringify(sql), () => {
      expect(uiIsReadOnly(sql)).toBe(expected);
      expect(coreIsReadOnly(sql)).toBe(expected);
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
