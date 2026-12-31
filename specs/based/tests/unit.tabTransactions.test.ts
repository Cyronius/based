// Traces: BASED-TAB-TRANSACTION-CLOSE
import { describe, expect, test } from "bun:test";
import { heldTransactions } from "../../../ui/src/lib/tabTransactions";
import type { TabState } from "../../../ui/src/store";

const query = (id: string, mode: "auto" | "manual", open: boolean, running = false) =>
  ({ kind: "query", id, title: `Tab ${id}`, running, transaction: { mode, open } }) as unknown as TabState;

describe("heldTransactions", () => {
  const tabs = [
    query("a", "auto", false),
    query("b", "auto", true),
    query("c", "manual", false),
    query("d", "manual", false, true),
    query("e", "auto", false, true),
    { kind: "table", id: "f", title: "dbo.T" } as unknown as TabState,
  ];

  test("holds open transactions and manual runs in progress", () => {
    expect(heldTransactions(tabs, null)).toEqual([
      { id: "b", title: "Tab b" },
      { id: "d", title: "Tab d" },
    ]);
  });

  test("looks only at the tabs that close", () => {
    expect(heldTransactions(tabs, new Set(["a", "d", "f"]))).toEqual([{ id: "d", title: "Tab d" }]);
  });
});
