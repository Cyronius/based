// Traces: BASED-TAB-TRANSACTION-CLOSE
import type { TabState } from "../store";

/** Tabs whose transaction dies with their session; `ids` null means every tab. A manual-mode run
 *  still in progress counts, because it can already hold changes. */
export function heldTransactions(tabs: TabState[], ids: Set<string> | null): { id: string; title: string }[] {
  return tabs.flatMap((t) => {
    if (t.kind !== "query" || (ids && !ids.has(t.id))) return [];
    const held = t.transaction.open || (t.running && t.transaction.mode === "manual");
    return held ? [{ id: t.id, title: t.title }] : [];
  });
}
