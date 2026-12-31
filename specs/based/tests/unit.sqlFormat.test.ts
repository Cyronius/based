// Traces: BASED-SQL-FORMAT
import { describe, expect, test } from "bun:test";
import { lex, type DialectId } from "@based/sql";
import { applyEdits, formatSql, moveOffset } from "@based/sql/format";

const format = (sql: string, dialect: DialectId) => applyEdits(sql, formatSql(sql, dialect).edits);
const tokens = (sql: string, dialect: DialectId) => lex(sql, dialect).filter((t) => t.kind !== "space").map((t) => t.text);

describe("BASED-SQL-FORMAT: only space changes", () => {
  const CASES: Array<[DialectId, string]> = [
    ["tsql", "select top 10 a,b=isnull(c,0) from dbo.[My  T] with (nolock) where @x>=1 and a!=-1 cross apply dbo.f(a) option(recompile)"],
    ["tsql", "merge t using s on t.id=s.id\nwhen matched then\nupdate\nset a=s.a\nwhen not matched then\ninsert(id) values(s.id);"],
    ["postgres", "select a::int, b->>'x', f+++g, - -1, E'a\\n' from t -- end\n where a ~* 'x  y' and c @> '{1}'; create view v as select $1"],
    ["mysql", "select COUNT(*), count (*),`a  b`,@x:=1,a<=>b from t where a in(1,2) # hi\n limit 5"],
    ["sqlite", "create trigger t2 after delete on notes begin insert into log(a) values(old.id); select 2; end; select ?1, :nm from t where a like 'a\n   b'"],
    ["snowflake", "select a:b.c::int, t.$1 from t qualify row_number() over(partition by a order by b)=1"],
    ["duckdb", "from t select a, [x for x in l], {'a':1} where a ** 2 > 1"],
  ];
  for (const [dialect, sql] of CASES) {
    test(`${dialect}: ${JSON.stringify(sql)}`, () => {
      const once = format(sql, dialect);
      expect(once).not.toBe(sql);
      expect(tokens(once, dialect)).toEqual(tokens(sql, dialect));
      expect(format(once, dialect)).toBe(once);
    });
  }

  test("a space that decides the meaning stays", () => {
    expect(format("select count (*), max(a) from t", "mysql")).toContain("count (*),\n    max(a)");
    expect(format("select a+++b, - -1 from t", "postgres")).toContain("a +++ b,\n    - -1");
    expect(format("select 'a'\n'b'", "postgres")).toMatch(/'a'\n\s*'b'/);
  });
});

describe("BASED-SQL-FORMAT: layout", () => {
  test("a T-SQL procedure keeps its control flow; each query gets its own indentation", () => {
    const sql = "create procedure p @a int as\nbegin\n    set nocount on;\n    if @a = 1\n        insert into #t(a)\n        select a from x where a=@a\n    exec dbo.q @a=1,  @b=2\n    delete from y where b=2\nend\ngo\nselect 1";
    expect(format(sql, "tsql")).toBe(`create procedure p @a int as
begin
    set nocount on;
    if @a = 1
        insert into
            #t(a)
        select
            a
        from
            x
        where
            a = @a
    exec dbo.q @a=1,  @b=2
    delete from y
    where
        b = 2
end
go
select
    1`);
  });

  test("statements on one line get a line each", () => {
    expect(format("select 1; select 2", "sqlite")).toBe("select\n    1;\nselect\n    2");
  });

  test("only the queries that the selection touches change", () => {
    const sql = "select 1,2;\nselect 3,4;";
    const { edits } = formatSql(sql, "sqlite", { range: { start: 15, end: 16 } });
    expect(applyEdits(sql, edits)).toBe("select 1,2;\nselect\n    3,\n    4;");
  });

  test("text that the library cannot read stays, and its line is reported", () => {
    const sql = "select 1,2;\n\nselect ((1 from t;\nselect 3,4;";
    const { edits, skipped } = formatSql(sql, "postgres");
    expect(skipped).toEqual([3]);
    expect(applyEdits(sql, edits)).toContain("\nselect ((1 from t;");
  });

  test("Windows line breaks stay", () => {
    expect(format("select a,\r\nb from t", "tsql")).toBe("select\r\n    a,\r\n    b\r\nfrom\r\n    t");
  });

  test("the cursor stays at its token", () => {
    const sql = "select a,bcd from t";
    const after = format(sql, "sqlite");
    expect(after.slice(0, moveOffset(sql, after, sql.indexOf("cd")))).toMatch(/b$/);
  });
});
