// Traces: BASED-QUERY-PARAMS
import { useState } from "react";
import { guessValue, type ParamValue, type ParamValues } from "@based/sql";
import { useStore } from "../store";
import { recallParam, rememberParams, type ParamEntry } from "../paramMemory";
import { Dialog } from "./Dialog";

const KINDS: Array<{ id: ParamEntry["kind"]; label: string }> = [
  { id: "auto", label: "Auto" },
  { id: "text", label: "Text" },
  { id: "number", label: "Number" },
  { id: "null", label: "NULL" },
];

function labelOf(name: string): string {
  if (name.startsWith("?")) return `Value ${name.slice(1)}`;
  return /^\d/.test(name) ? `$${name}` : name;
}

function valueOf({ text, kind }: ParamEntry): ParamValue {
  if (kind === "null") return null;
  if (kind === "auto") return guessValue(text);
  return kind === "number" ? Number(text) : text;
}

export function ParamsDialog() {
  const prompt = useStore((s) => s.paramPrompt);
  // A new prompt starts with fresh fields.
  return prompt ? <Fields key={`${prompt.tabId}:${prompt.names.join()}`} {...prompt} /> : null;
}

function Fields({ tabId, names, run }: NonNullable<ReturnType<typeof useStore.getState>["paramPrompt"]>) {
  const connectionId = useStore((s) => s.activeConnectionId) ?? "";
  const runQuery = useStore((s) => s.runQuery);
  const [entries, setEntries] = useState<ParamEntry[]>(() => names.map((n) => recallParam(connectionId, n)));
  const close = () => useStore.setState({ paramPrompt: null });
  const change = (i: number, patch: Partial<ParamEntry>) => setEntries(entries.map((e, k) => (k === i ? { ...e, ...patch } : e)));
  const wrong = entries.map((e) => e.kind === "number" && (!e.text.trim() || !Number.isFinite(Number(e.text))));

  const start = (params: ParamValues | null) => {
    close();
    void runQuery(tabId, { ...run, params });
  };
  const field = "px-2.5 py-1.5 rounded border border-line bg-ink-950 text-paper text-[length:var(--fs-base)] focus:outline-none focus:border-brass-soft disabled:opacity-40";

  return (
    <Dialog title={names.length > 1 ? "Values for this query" : "Value for this query"} onClose={close} closeOnBackdrop={false} className="w-[520px] max-h-[90vh] overflow-y-auto">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (wrong.some(Boolean)) return;
          rememberParams(connectionId, names, entries);
          start(Object.fromEntries(names.map((n, i) => [n, valueOf(entries[i]!)])));
        }}
      >
        <div className="px-5 py-4 space-y-3">
          {names.map((name, i) => (
            <div key={name}>
              <label className="ledger-label block mb-1" htmlFor={`param-${i}`}>
                {labelOf(name)}
              </label>
              <div className="flex gap-2">
                <input
                  id={`param-${i}`}
                  className={`${field} flex-1 min-w-0 font-mono`}
                  value={entries[i]!.kind === "null" ? "" : entries[i]!.text}
                  disabled={entries[i]!.kind === "null"}
                  aria-invalid={wrong[i]}
                  spellCheck={false}
                  autoComplete="off"
                  onFocus={(e) => e.currentTarget.select()}
                  onChange={(e) => change(i, { text: e.target.value })}
                />
                <select className={field} aria-label={`Type of ${labelOf(name)}`} value={entries[i]!.kind} onChange={(e) => change(i, { kind: e.target.value as ParamEntry["kind"] })}>
                  {KINDS.map((k) => (
                    <option key={k.id} value={k.id}>
                      {k.label}
                    </option>
                  ))}
                </select>
              </div>
              {wrong[i] && <p className="mt-1 text-[length:var(--fs-sm)] text-err">Enter a number, or choose another type.</p>}
            </div>
          ))}
          <p className="text-[length:var(--fs-sm)] text-faint">Auto sends a plain number as a number, and everything else as text.</p>
        </div>
        <div className="px-5 pb-4 flex items-center gap-2">
          <button
            type="button"
            className="px-3 py-1.5 text-[length:var(--fs-base)] rounded text-muted hover:text-paper"
            title="Send the text without values, because these are not placeholders"
            onClick={() => start(null)}
          >
            Run as written
          </button>
          <div className="flex-1" />
          <button type="button" className="px-3 py-1.5 text-[length:var(--fs-base)] rounded border border-line text-paper-dim hover:bg-ink-800" onClick={close}>
            Cancel
          </button>
          <button type="submit" className="px-3 py-1.5 text-[length:var(--fs-base)] rounded border border-brass/50 bg-brass/15 text-brass hover:bg-brass/25">
            Run
          </button>
        </div>
      </form>
    </Dialog>
  );
}
