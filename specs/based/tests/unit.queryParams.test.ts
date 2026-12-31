// Traces: BASED-QUERY-PARAMS
import { describe, expect, test } from "bun:test";
import { createBinder, guessValue, paramNames, type DialectId } from "@based/sql";

describe("BASED-QUERY-PARAMS: which text is a placeholder", () => {
  const CASES: Array<[DialectId, string, string[]]> = [
    ["tsql", "select * from t where a = @Id and b = :name or c = @id", ["Id", "name"]],
    ["tsql", "declare @a int = 1, @b date\nselect @a, @b, @c, @@rowcount", ["c"]],
    ["tsql", "declare @a int = 1\nGO\nselect @a", ["a"]],
    ["tsql", "exec dbo.p @a = 1, @b = @c", ["c"]],
    ["tsql", "create procedure p @a int as select @a", []],
    ["tsql", "select geography::Point(1, 2, 4326), '@no', [@no] -- @no", []],
    ["postgres", "select a::int, x[1:n], :id, ' :no ', $2 from t where d @> '{}' and j ? 'k'", ["id", "2"]],
    ["postgres", "create function f(int) returns int return $1", []],
    ["sqlite", "select ?, ?; select ?, ?5, :a, @b, $c", ["?1", "?2", "?3", "5", "a", "b", "c"]],
    ["mysql", "select @v, ?, :id, @@version", ["?1", "id"]],
    ["snowflake", "select a:b.c, $1, :id, ? from t", ["id", "?1"]],
    ["snowflake", "begin let x := 1; return :x; end", []],
    ["duckdb", "select {'a':b}, l[1:2], $name, ?", ["name", "?1"]],
  ];
  for (const [dialect, sql, names] of CASES) test(`${dialect}: ${JSON.stringify(sql)}`, () => expect(paramNames(sql, dialect)).toEqual(names));
});

describe("BASED-QUERY-PARAMS: binding", () => {
  test("each statement gets its own placeholders, and positions stay", () => {
    const bind = createBinder("postgres", { a: "x", id: 5 });
    expect(bind("select :a, :id, :A")).toEqual({ text: "select $1, $2 , $1", values: [{ name: "a", value: "x" }, { name: "id", value: 5 }] });
    expect(bind("select :id")).toEqual({ text: "select $1 ", values: [{ name: "id", value: 5 }] });
  });

  test("bare marks count through the whole run", () => {
    const bind = createBinder("sqlite", { "?1": "a", "?2": "b", "?3": null });
    expect(bind("select ?, ?").values.map((v) => v.value)).toEqual(["a", "b"]);
    expect(bind("select ?").values.map((v) => v.value)).toEqual([null]);
  });

  test("without values the text runs as it is", () => {
    expect(createBinder("mysql", undefined)("select ?")).toEqual({ text: "select ?", values: [] });
  });

  test("only a plain number becomes a number", () => {
    expect(["5", "-1.25", "0", "007", "1e5", "9007199254740993", " 5", "", "2026-01-01"].map(guessValue)).toEqual([5, -1.25, 0, "007", "1e5", "9007199254740993", " 5", "", "2026-01-01"]);
  });
});
