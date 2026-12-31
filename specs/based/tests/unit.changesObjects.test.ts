// Traces: BASED-EXPLORER-REFRESH
import { expect, test } from "bun:test";
import { changesObjects, type DialectId } from "@based/sql";

const YES: Array<[DialectId, string]> = [
  ["tsql", "create view v as select 1 as a"],
  ["tsql", "select 1\nGO\ndrop table t"],
  ["tsql", "if object_id('t') is null create table t(id int)"],
  ["tsql", "select * into copy from t"],
  ["tsql", "exec sp_rename 'a', 'b'"],
  ["tsql", "exec sys.[sp_rename] 'a', 'b'"],
  ["postgres", "with x as (select 1) select * into copy from x"],
  ["mysql", "select 1; rename table a to b"],
  ["snowflake", "undrop table t"],
  ["sqlite", "alter table t add column c"],
];

const NO: Array<[DialectId, string]> = [
  ["tsql", "select 'create table t(id int)' -- drop table t"],
  ["tsql", "insert into t select * from u"],
  ["tsql", "merge into t using u on t.id = u.id when matched then update set a = 1;"],
  ["postgres", 'select "create", rename from t'],
  ["mysql", "select a into @x from t"],
  ["sqlite", "update t set a = 1; delete from t where id = 2"],
];

test.each(YES)("%s changes objects: %s", (dialect, sql) => expect(changesObjects(sql, dialect)).toBe(true));
test.each(NO)("%s changes no objects: %s", (dialect, sql) => expect(changesObjects(sql, dialect)).toBe(false));
