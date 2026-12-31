// Traces: BASED-EXPLORER-FILTER, BASED-GO-TO-OBJECT
import { describe, expect, test } from "bun:test";
import type { DbObject } from "../../../ui/src/api/types";
import { matchesFilter, rankObjects } from "../../../ui/src/lib/objectMatch";

const make = (schema: string, ...names: string[]): DbObject[] => names.map((name) => ({ schema, name, type: "table" }));
const objects = [...make("sales", "OrderLines", "Orders", "PreOrders", "Customer_Order"), ...make("dbo", "Users", "usp_order_get", "Border"), ...make("order", "Items")];
const names = (query: string, limit = 50) => rankObjects(objects, query, limit).map((o) => o.name);

describe("BASED-GO-TO-OBJECT", () => {
  test("an exact name is first, then names that start with it, then its schema, words, and other places", () => {
    expect(names("orders")).toEqual(["Orders", "PreOrders"]);
    expect(names("order")).toEqual(["Orders", "OrderLines", "Items", "PreOrders", "usp_order_get", "Customer_Order", "Border"]);
  });

  test("schema.name, words in any order, and first letters", () => {
    expect(names("sales.ord")).toEqual(["Orders", "OrderLines"]);
    expect(names("lines order")).toEqual(["OrderLines"]);
    expect(names("uog")).toEqual(["usp_order_get"]);
    expect(names("co")).toEqual(["Customer_Order"]);
    expect(names("zzz")).toEqual([]);
  });

  test("no query shows the first objects; the limit holds", () => {
    expect(names("  ", 2)).toEqual(["OrderLines", "Orders"]);
    expect(names("order", 1)).toEqual(["Orders"]);
  });
});

describe("BASED-EXPLORER-FILTER", () => {
  test("every word must occur in schema.name, in any case", () => {
    const left = (q: string) => objects.filter((o) => matchesFilter(o, q)).map((o) => o.name);
    expect(left("SALES order")).toEqual(["OrderLines", "Orders", "PreOrders", "Customer_Order"]);
    expect(left("uog")).toEqual([]);
    expect(left("")).toHaveLength(objects.length);
  });

  test("characters with a meaning in patterns are plain text", () => {
    expect(make("dbo", "a[1]", "ab").filter((o) => matchesFilter(o, "[1]")).map((o) => o.name)).toEqual(["a[1]"]);
  });
});
