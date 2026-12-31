// Traces: BASED-SAVED-QUERIES
import { useEffect, useState } from "react";
import type { SavedQuery } from "../api/types";
import { useStore } from "../store";
import { textForSaving } from "../editorRun";
import { IconButton } from "./IconButton";
import { TrashIcon } from "./icons";

export function SavedQueriesPanel() {
  const connectionId = useStore((s) => s.activeConnectionId);
  const queries = useStore((s) => s.savedQueries);
  const load = useStore((s) => s.loadSavedQueries);
  const remove = useStore((s) => s.deleteSavedQuery);
  const openTab = useStore((s) => s.newQueryTabWithContent);
  const insert = useStore((s) => s.insertSqlIntoEditor);
  const edit = (input: Partial<SavedQuery>) => useStore.setState({ savedQueryDialog: input });
  const [search, setSearch] = useState("");
  const [confirming, setConfirming] = useState<string | null>(null);

  // Another window can have changed the list.
  useEffect(() => void load(), [load, connectionId]);

  if (!connectionId) return <div className="p-4 text-faint text-[length:var(--fs-base)] italic">No connection.</div>;
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = queries.filter((q) => words.every((w) => `${q.name}\n${q.sql}`.toLowerCase().includes(w)));

  return (
    <div className="h-full flex flex-col">
      <div className="px-3 py-1.5 flex items-center gap-1.5">
        <input
          className="flex-1 min-w-0 px-2 py-1 rounded border border-line bg-ink-900 text-paper text-[length:var(--fs-sm)] focus:outline-none focus:border-brass-soft"
          placeholder="Search saved queries…"
          aria-label="Search saved queries"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <IconButton title="Save a query" aria-label="Save a query" className="text-lg text-muted hover:text-brass" onClick={() => edit({ sql: textForSaving(), connectionId })}>
          +
        </IconButton>
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto border-t border-line-soft">
        {shown.length === 0 && (
          <div className="p-4 text-faint italic text-[length:var(--fs-base)]">
            {queries.length > 0 ? "No saved query matches." : "No saved queries yet. The + saves the SQL of the open tab."}
          </div>
        )}
        {shown.map((q) => (
          <div key={q.id} className="border-b border-line-soft px-3 py-1.5 hover:bg-ink-900 group">
            <div className="flex items-center gap-1">
              <button className="flex-1 min-w-0 text-left" title={`${q.sql.slice(0, 600)}\n\nClick to open in a new tab`} onClick={() => openTab(q.name, q.sql)}>
                <div className="truncate text-[length:var(--fs-base)] text-paper-dim group-hover:text-paper">{q.name}</div>
                <div className="truncate font-mono text-[length:var(--fs-xs)] text-faint">{q.sql.trim().replace(/\s+/g, " ").slice(0, 120)}</div>
              </button>
              <IconButton title={`Edit ${q.name}`} aria-label={`Edit ${q.name}`} className="text-faint hover:text-brass" onClick={() => edit(q)}>
                ✎
              </IconButton>
              <IconButton title={`Delete ${q.name}`} aria-label={`Delete ${q.name}`} className="text-faint hover:text-err" onClick={() => setConfirming(confirming === q.id ? null : q.id)}>
                <TrashIcon />
              </IconButton>
            </div>
            <div className="flex items-center gap-2 text-[length:var(--fs-xs)] text-faint">
              <span>{q.connectionId ? "This connection" : "All connections"}</span>
              <button className="text-brass hover:underline" title="Put the SQL at the cursor of the open query tab" onClick={() => insert(q.sql)}>
                Insert
              </button>
              {confirming === q.id && (
                <button className="ml-auto text-err font-bold hover:underline" onClick={() => void remove(q.id)}>
                  Confirm delete
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
