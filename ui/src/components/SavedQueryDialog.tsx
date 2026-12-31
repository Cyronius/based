// Traces: BASED-SAVED-QUERIES
import { useState } from "react";
import type { SavedQuery } from "../api/types";
import { useStore } from "../store";
import { Dialog } from "./Dialog";

export function SavedQueryDialog() {
  const input = useStore((s) => s.savedQueryDialog);
  return input ? <Form key={input.id ?? "new"} input={input} /> : null;
}

function Form({ input }: { input: Partial<SavedQuery> }) {
  const save = useStore((s) => s.saveSavedQuery);
  const activeId = useStore((s) => s.activeConnectionId);
  const [name, setName] = useState(input.name ?? "");
  const [sql, setSql] = useState(input.sql ?? "");
  const [own, setOwn] = useState(input.connectionId != null);
  const [error, setError] = useState<string | null>(null);
  const close = () => useStore.setState({ savedQueryDialog: null });
  const field = "w-full px-2.5 py-1.5 rounded border border-line bg-ink-950 text-paper text-[length:var(--fs-base)] focus:outline-none focus:border-brass-soft placeholder:text-faint";
  const label = "ledger-label block mb-1";

  return (
    <Dialog title={input.id ? "Edit saved query" : "Save query"} onClose={close} closeOnBackdrop={false} className="w-[560px] max-h-[90vh] overflow-y-auto">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          save({ id: input.id, name, sql, connectionId: own ? (input.connectionId ?? activeId) : null }).then(close, (err: unknown) =>
            setError(err instanceof Error ? err.message : String(err)),
          );
        }}
      >
        <div className="px-5 py-4 space-y-3">
          <div>
            <label className={label} htmlFor="saved-name">
              Name
            </label>
            <input id="saved-name" className={field} value={name} onChange={(e) => setName(e.target.value)} placeholder="Orders without a customer" />
          </div>
          <div>
            <label className={label} htmlFor="saved-scope">
              Show for
            </label>
            <select id="saved-scope" className={field} value={own ? "own" : "all"} onChange={(e) => setOwn(e.target.value === "own")}>
              <option value="own">This connection</option>
              <option value="all">All connections</option>
            </select>
          </div>
          <div>
            <label className={label} htmlFor="saved-sql">
              SQL
            </label>
            <textarea id="saved-sql" className={`${field} font-mono text-[length:var(--fs-sm)] resize-y`} rows={10} spellCheck={false} value={sql} onChange={(e) => setSql(e.target.value)} />
          </div>
          {error && <div className="px-3 py-2 rounded border border-err/40 bg-err/10 text-err text-[length:var(--fs-base)]">{error}</div>}
        </div>
        <div className="px-5 py-3 border-t border-line-soft flex justify-end gap-2">
          <button type="button" className="px-3 py-1.5 text-[length:var(--fs-base)] rounded border border-line text-muted hover:text-paper" onClick={close}>
            Cancel
          </button>
          <button type="submit" className="px-4 py-1.5 text-[length:var(--fs-base)] rounded border border-brass-soft bg-brass/15 text-brass hover:bg-brass/25">
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}
