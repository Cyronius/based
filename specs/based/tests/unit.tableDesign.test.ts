// Traces: BASED-TABLE-DESIGN
import { expect, test } from "bun:test";
import { designSql, SQLITE_DIALECT } from "@based/core";
import type { TableDesign } from "../../../ui/src/api/types";
import { blankDesign, designChanged, newForeignKey, newIndex, removeColumn } from "../../../ui/src/lib/tableDesign";

const design = (): TableDesign => {
  const d = blankDesign("sqlite", "");
  const extra = { ...d.columns[0]!, id: "b", name: "b", type: "TEXT" };
  return { ...d, name: "t", columns: [...d.columns, extra], primaryKey: [d.columns[0]!.id, "b"] };
};

test("BASED-TABLE-DESIGN: a removed column leaves its key, its indexes, and its foreign keys", () => {
  const d = design();
  const [id] = d.columns.map((c) => c.id);
  d.indexes = [
    { ...newIndex("t", 0), columns: [{ column: "b", descending: false }] },
    { ...newIndex("t", 1), columns: [{ column: id!, descending: false }, { column: "b", descending: true }] },
  ];
  d.foreignKeys = [{ ...newForeignKey("t", "", []), columns: ["b"], refTable: "p", refColumns: ["id"] }];
  const after = removeColumn(d, "b");
  expect(after.primaryKey).toEqual([id!]);
  expect(after.indexes.map((i) => [i.name, i.columns])).toEqual([["ix_t_2", [{ column: id!, descending: false }]]]);
  expect(after.foreignKeys).toEqual([]);
});

test("BASED-TABLE-DESIGN: an untouched form holds nothing to save, and each new key gets a free name", () => {
  const d = design();
  expect(designChanged({ before: null, after: blankDesign("postgres", "public") })).toBe(false);
  expect(designChanged({ before: null, after: d })).toBe(true);
  expect(designChanged({ before: d, after: structuredClone(d) })).toBe(false);
  expect(newForeignKey("t", "", ["fk_t_1", "fk_t_2"]).name).toBe("fk_t_3");
});

test("BASED-TABLE-DESIGN: a half-filled foreign key gives a reason and no script", () => {
  const d = design();
  d.foreignKeys = [{ ...newForeignKey("t", "", []), refTable: "p" }];
  expect(() => designSql(null, d, SQLITE_DIALECT)).toThrow("Choose a column and a table for each foreign key.");
  d.foreignKeys[0]!.columns = ["b"];
  expect(() => designSql(null, d, SQLITE_DIALECT)).toThrow("Choose a column in p for the foreign key.");
});
