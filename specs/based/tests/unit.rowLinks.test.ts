// Traces: BASED-FK-NAVIGATION
import { describe, expect, test } from "bun:test";
import type { RelationsForeignKey } from "../../../ui/src/api/types";
import { describeLink, rowLinks } from "../../../ui/src/lib/rowLinks";

const fk = (table: string, columns: string[], refTable: string, refColumns: string[], schema = "dbo", refSchema = "dbo"): RelationsForeignKey => ({
  name: `${table}_${columns[0]}`, schema, table, columns, refSchema, refTable, refColumns,
});
const keys = [
  fk("Lines", ["order_id", "part"], "Orders", ["id", "part"]),
  fk("Orders", ["customer"], "Customers", ["code"], "dbo", "crm"),
  fk("Orders", ["billed_to"], "Customers", ["code"], "dbo", "crm"),
  fk("Orders", ["parent"], "Orders", ["id"]),
];
const at = (column: string, table = "Orders", schema = "dbo") => ({ schema, table, column });
const order = { id: 7, part: "A", customer: "c-1", billed_to: null, parent: 3 };

describe("BASED-FK-NAVIGATION", () => {
  test("the clicked column gives the row it points at", () => {
    expect(rowLinks(keys, at("customer"), order).to).toEqual([{ schema: "crm", table: "Customers", label: "crm.Customers", filters: [{ column: "code", op: "eq", value: "c-1" }] }]);
    expect(rowLinks(keys, at("parent"), order).to.map((l) => [l.table, l.filters])).toEqual([["Orders", [{ column: "id", op: "eq", value: 3 }]]]);
    expect(rowLinks(keys, at("id"), order).to).toEqual([]);
  });

  test("an empty key value gives no link", () => {
    expect(rowLinks(keys, at("billed_to"), order).to).toEqual([]);
    expect(rowLinks(keys, at("id"), { ...order, part: null }).from.map((l) => l.label)).toEqual(["Orders (parent)"]);
  });

  test("every row gives the tables that point at it, with all columns of the key", () => {
    const { from } = rowLinks(keys, at("customer"), order);
    expect(from.map((l) => l.label)).toEqual(["Lines (order_id, part)", "Orders (parent)"]);
    expect(describeLink(from[0]!.filters)).toBe("order_id = 7 and part = A");
  });

  test("a table in another MySQL database has no link", () => {
    expect(rowLinks([fk("a", ["x"], "b", ["id"], "", "other"), fk("a", ["x"], "c", ["id"], "", "")], at("x", "a", ""), { x: 1 }).to.map((l) => l.table)).toEqual(["c"]);
  });
});
