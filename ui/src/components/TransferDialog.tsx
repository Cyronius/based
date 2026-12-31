// Traces: BASED-TRANSFER-UI
import { useEffect, useRef, useState } from "react";
import { fetchTransferPlan, type TransferPlan, type TransferRequest } from "../api/client";
import { engineOf } from "../api/types";
import { plural } from "../lib/plural";
import { TYPE_SUGGESTIONS } from "../lib/tableDesign";
import { useStore } from "../store";
import { Dialog } from "./Dialog";
import { ErrorDetail } from "./ErrorDetail";

const field = "px-2 py-1 rounded border border-line bg-ink-950 text-paper text-[length:var(--fs-base)] focus:outline-none focus:border-brass-soft disabled:opacity-50";
const WHEN: Array<{ value: NonNullable<TransferRequest["whenExists"]>; label: string }> = [
  { value: "skip", label: "Leave them as they are" },
  { value: "append", label: "Add the rows" },
  { value: "replace", label: "Delete their rows first, then add the rows" },
];

export function TransferDialog() {
  const source = useStore((s) => s.transferSource);
  return source && source.length > 0 ? <TransferForm key={JSON.stringify(source)} source={source} /> : null;
}

function TransferForm({ source }: { source: Array<{ schema: string; name: string }> }) {
  const close = () => useStore.getState().setTransferSource(null);
  const startTransfer = useStore((s) => s.startTransfer);
  const activeConnectionId = useStore((s) => s.activeConnectionId);
  const connections = useStore((s) => s.connections);
  // Only the engines that based can create tables on.
  const targets = connections.filter((c) => engineOf(c) in TYPE_SUGGESTIONS);
  const [request, setRequest] = useState<TransferRequest>(() => ({ connectionId: "", tables: source.map((t) => ({ ...t, target: t.name })), whenExists: "skip" }));
  const [plan, setPlan] = useState<TransferPlan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [names, setNames] = useState(source.map((t) => t.name));
  const latest = useRef(0);

  // Each plan opens the target, so it follows a finished edit and not each key.
  const load = async (next: TransferRequest) => {
    setRequest(next);
    const turn = ++latest.current;
    if (!next.connectionId) {
      setPlan(null);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await fetchTransferPlan(next);
      if (turn === latest.current) setPlan(result);
    } catch (err) {
      if (turn !== latest.current) return;
      setPlan(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (turn === latest.current) setBusy(false);
    }
  };
  useEffect(() => () => void (latest.current = -1), []);

  const target = targets.find((c) => c.id === request.connectionId);
  const existing = plan?.tables.filter((t) => t.exists && !t.error) ?? [];
  const blocked = !plan || busy || plan.tables.some((t) => t.error) || (request.whenExists === "skip" && existing.length === plan.tables.length);
  const replaces = request.whenExists === "replace" && existing.length > 0;
  const setTable = (n: number, patch: Partial<TransferRequest["tables"][number]>) => ({ ...request, tables: request.tables.map((t, m) => (m === n ? { ...t, ...patch } : t)) });

  const start = () => {
    void startTransfer({ ...request, database: plan!.database, schema: plan!.schema }, target!.name);
    close();
  };

  return (
    <Dialog title={source.length === 1 ? `Copy ${source[0]!.name}` : `Copy ${plural(source.length, "table")}`} onClose={close} closeOnBackdrop={false} className="w-[760px] max-w-[95vw] max-h-[90vh] flex flex-col">
      <div className="px-5 py-4 flex flex-wrap items-end gap-3 shrink-0">
        <label className="block">
          <span className="ledger-label block mb-1">To connection</span>
          <select className={`${field} w-64`} value={request.connectionId} onChange={(e) => void load({ connectionId: e.target.value, tables: request.tables.map(({ types: _, ...t }) => t), whenExists: request.whenExists })}>
            <option value="">Choose…</option>
            {targets.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
                {c.id === activeConnectionId ? " (this one)" : ""}
              </option>
            ))}
          </select>
        </label>
        {plan && plan.databases.length > 1 && (
          <label className="block">
            <span className="ledger-label block mb-1">Database</span>
            <select className={`${field} max-w-56`} value={plan.database} disabled={busy} onChange={(e) => void load({ ...request, database: e.target.value, schema: undefined })}>
              {[...new Set([plan.database, ...plan.databases])].map((d) => (
                <option key={d}>{d}</option>
              ))}
            </select>
          </label>
        )}
        {plan && plan.schemas.length > 0 && (
          <label className="block">
            <span className="ledger-label block mb-1">Schema</span>
            <select className={`${field} max-w-48`} value={plan.schema} disabled={busy} onChange={(e) => void load({ ...request, database: plan.database, schema: e.target.value })}>
              {plan.schemas.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </label>
        )}
        {busy && <span className="pb-1.5 text-muted pulse-soft">Reading the target…</span>}
      </div>

      <div className="flex-1 min-h-0 overflow-auto px-5 pb-3">
        {error && (
          <div role="alert" className="mb-3 rounded border border-err/30 bg-err/10 px-3 py-2">
            <ErrorDetail message={error} />
          </div>
        )}
        {plan?.tables.map((t, n) => (
          <section key={`${t.schema}.${t.name}`} className="mb-3 border-t border-line-soft pt-2">
            <div className="flex items-center gap-2">
              <span className="font-mono text-paper-dim">{t.schema ? `${t.schema}.${t.name}` : t.name}</span>
              <span className="text-faint">→</span>
              <input
                className={`${field} font-mono w-56`}
                aria-label={`Name of the copy of ${t.name}`}
                value={names[n]}
                onChange={(e) => setNames(names.map((x, m) => (m === n ? e.target.value : x)))}
                onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
                onBlur={() => names[n] !== request.tables[n]!.target && void load(setTable(n, { target: names[n]!, types: undefined }))}
              />
              {!t.error && <span className="text-muted">{t.exists ? "exists" : "new table"}</span>}
            </div>
            {t.error ? (
              <div role="alert" className="mt-1 text-err">
                {t.error}
              </div>
            ) : (
              <details className="mt-1" open={source.length === 1}>
                <summary className="cursor-pointer text-muted">
                  {plural(t.columns.length, "column")}
                  {t.columns.some((c) => c.note) && <span className="text-warn"> · {plural(t.columns.filter((c) => c.note).length, "note")}</span>}
                </summary>
                <table className="mt-1 text-[length:var(--fs-base)]">
                  <tbody>
                    {t.columns.map((c) => (
                      <tr key={c.name}>
                        <td className="pr-4 py-0.5 font-mono text-paper">
                          {c.name}
                          {c.key && (
                            <span className="ml-1.5 text-brass" title="Primary key">
                              ⚿
                            </span>
                          )}
                        </td>
                        <td className="pr-3 font-mono text-faint">{c.sourceType}</td>
                        <td className="pr-3">
                          {t.exists ? (
                            <span className="font-mono text-paper-dim">{c.target ? `→ ${c.type}` : ""}</span>
                          ) : (
                            <input
                              className={`${field} font-mono w-64`}
                              aria-label={`Type of ${c.name} in the copy`}
                              value={request.tables[n]!.types?.[c.name] ?? c.type}
                              onChange={(e) => setRequest(setTable(n, { types: { ...request.tables[n]!.types, [c.name]: e.target.value } }))}
                            />
                          )}
                        </td>
                        <td className="text-warn">{c.note}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </details>
            )}
          </section>
        ))}
        {plan && plan.tables.some((t) => !t.exists && !t.error) && (
          <p className="text-[length:var(--fs-sm)] text-muted">A new table gets the columns, the primary key, and the auto number. It does not get defaults, other indexes, foreign keys, rules, or triggers.</p>
        )}
      </div>

      <div className="px-5 py-3 border-t border-line-soft flex items-center gap-2 shrink-0">
        {existing.length > 0 && (
          <label className="mr-auto flex items-center gap-2 text-muted">
            {plural(existing.length, "table")} in the target {existing.length === 1 ? "exists" : "exist"}:
            <select className={field} value={request.whenExists} onChange={(e) => setRequest({ ...request, whenExists: e.target.value as TransferRequest["whenExists"] })}>
              {WHEN.map((w) => (
                <option key={w.value} value={w.value}>
                  {w.label}
                </option>
              ))}
            </select>
          </label>
        )}
        <button className="ml-auto px-3 py-1.5 rounded border border-line text-muted hover:text-paper text-[length:var(--fs-base)]" onClick={close}>
          Cancel
        </button>
        <button
          className={`px-3 py-1.5 rounded border text-[length:var(--fs-base)] disabled:opacity-35 disabled:hover:bg-transparent ${replaces ? "border-err/40 text-err hover:bg-err/10" : "border-ok/40 text-ok hover:bg-ok/10"}`}
          disabled={blocked}
          onClick={start}
        >
          {replaces ? "Delete rows and copy" : "Copy"}
        </button>
      </div>
    </Dialog>
  );
}
