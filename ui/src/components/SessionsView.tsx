// Traces: BASED-SESSION-MONITOR
import { useCallback, useEffect, useRef, useState } from "react";
import { fetchActivity, fetchLocks, stopServerSession } from "../api/client";
import type { ServerActivity, ServerLock, ServerSessionInfo, StopSession } from "../api/types";
import { useStore } from "../store";
import { Dialog } from "./Dialog";
import { IconButton } from "./IconButton";

const EVERY = [
  { seconds: 0, label: "Refresh by hand" },
  { seconds: 2, label: "Every 2 s" },
  { seconds: 5, label: "Every 5 s" },
  { seconds: 30, label: "Every 30 s" },
];

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

function duration(seconds: number | null): string {
  if (seconds == null) return "";
  const [h, m, s] = [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60), seconds % 60];
  return h > 0 ? `${h} h ${m} min` : m > 0 ? `${m} min ${s} s` : `${s} s`;
}

/** Those that block others come first, then those that wait, then the busy ones. */
export function orderSessions(sessions: ServerSessionInfo[]): Array<ServerSessionInfo & { blocks: number }> {
  const blocks = new Map<string, number>();
  for (const s of sessions) for (const id of s.blockedBy) blocks.set(id, (blocks.get(id) ?? 0) + 1);
  const rank = (s: ServerSessionInfo) => (blocks.has(s.id) ? (s.blockedBy.length === 0 ? 0 : 1) : s.blockedBy.length > 0 ? 2 : s.state === "running" ? 3 : s.inTransaction ? 4 : 5);
  return sessions
    .map((s) => ({ ...s, blocks: blocks.get(s.id) ?? 0 }))
    .sort((a, b) => rank(a) - rank(b) || (b.seconds ?? 0) - (a.seconds ?? 0) || Number(a.id) - Number(b.id));
}

export function SessionsView() {
  const status = useStore((s) => s.status);
  const ways = useStore((s) => s.capabilities?.stopSession);
  const openTab = useStore((s) => s.newQueryTabWithContent);
  const [activity, setActivity] = useState<ServerActivity | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [every, setEvery] = useState(5);
  const [search, setSearch] = useState("");
  const [showIdle, setShowIdle] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [locks, setLocks] = useState<ServerLock[] | { error: string } | null>(null);
  const [stopping, setStopping] = useState<{ session: ServerSessionInfo; how: StopSession["how"] } | null>(null);
  const loading = useRef(false);
  const live = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;

  const load = useCallback(async () => {
    if (loading.current) return;
    loading.current = true;
    try {
      const next = await fetchActivity();
      if (!live.current) return;
      setActivity(next);
      setError(null);
      const id = openRef.current;
      if (id && next.sessions.some((s) => s.id === id)) {
        const list = await fetchLocks(id).catch((err: unknown) => ({ error: errorText(err) }));
        if (live.current && openRef.current === id) setLocks(list);
      }
    } catch (err) {
      if (live.current) setError(errorText(err));
    } finally {
      loading.current = false;
    }
  }, []);

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    if (status === "connected") void load();
  }, [status, load]);
  // An error stops the timer, so a login without permission does not ask again and again.
  useEffect(() => {
    if (!every || error || status !== "connected") return;
    const timer = setInterval(() => !document.hidden && void load(), every * 1000);
    return () => clearInterval(timer);
  }, [every, error, status, load]);

  const toggle = (id: string) => {
    const next = open === id ? null : id;
    setOpen(next);
    openRef.current = next;
    setLocks(null);
    if (next) void fetchLocks(next).then((l) => openRef.current === next && setLocks(l), (err: unknown) => openRef.current === next && setLocks({ error: errorText(err) }));
  };

  const all = orderSessions(activity?.sessions ?? []);
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const quiet = (s: (typeof all)[number]) => s.state === "idle" && s.blocks === 0;
  const matches = all.filter((s) => words.every((w) => [s.id, s.user, s.host, s.program, s.database, s.state, s.waitingFor, s.sql].join("\n").toLowerCase().includes(w)));
  const shown = matches.filter((s) => showIdle || !quiet(s) || s.id === open);
  const hidden = matches.length - shown.length;
  const cell = "px-3 py-1.5 border-b border-line-soft align-top";
  const input = "px-2 py-1 rounded border border-line bg-ink-900 text-paper text-[length:var(--fs-sm)] focus:outline-none focus:border-brass-soft";

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-ink-900">
      <div className="px-5 pt-4 pb-3 flex items-center gap-3 shrink-0 flex-wrap">
        <h1 className="font-display text-xl text-paper">Sessions</h1>
        {activity && <span className="text-[length:var(--fs-sm)] text-faint font-mono">{all.length}</span>}
        <div className="flex-1" />
        <label className="flex items-center gap-1.5 text-[length:var(--fs-sm)] text-muted">
          <input type="checkbox" checked={showIdle} onChange={(e) => setShowIdle(e.target.checked)} />
          Show idle
        </label>
        <input className={`${input} w-56`} placeholder="Filter sessions…" aria-label="Filter sessions" value={search} onChange={(e) => setSearch(e.target.value)} />
        <select className={input} aria-label="Refresh interval" value={every} onChange={(e) => setEvery(Number(e.target.value))}>
          {EVERY.map((o) => (
            <option key={o.seconds} value={o.seconds}>
              {o.label}
            </option>
          ))}
        </select>
        <IconButton title="Refresh" aria-label="Refresh sessions" className="text-faint hover:text-brass" onClick={() => void load()}>
          ↻
        </IconButton>
      </div>
      {error && <div className="mx-5 mb-3 px-3 py-2 text-[length:var(--fs-base)] text-err bg-err/10 border border-err/30 rounded">{error}</div>}
      {activity?.note && <div className="mx-5 mb-3 text-[length:var(--fs-sm)] text-muted">{activity.note}</div>}
      <div className="flex-1 min-h-0 overflow-auto px-5 pb-5">
        {!activity && !error && <div className="text-muted pulse-soft text-[length:var(--fs-base)]">Loading sessions…</div>}
        {activity && (
          <table className="w-full text-[length:var(--fs-base)] border-collapse">
            <thead>
              <tr className="text-left">
                {["ID", "State", "For", "User", "Program", "Host", "Database", "Statement"].map((h) => (
                  <th key={h} className="ledger-label font-semibold px-3 py-2 border-b border-line whitespace-nowrap">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.map((s) => (
                <SessionRows key={s.id} session={s} open={open === s.id} cell={cell} onToggle={() => toggle(s.id)}>
                  <div className="space-y-3">
                    {s.waitingFor && <div className="text-[length:var(--fs-sm)] text-muted">Waits for {s.waitingFor}</div>}
                    {s.sql && <pre className="max-h-60 overflow-auto rounded border border-line bg-ink-950 p-2 font-mono text-[length:var(--fs-sm)] text-paper-dim whitespace-pre-wrap">{s.sql}</pre>}
                    <Locks locks={locks} />
                    <div className="flex items-center gap-3">
                      {s.sql && (
                        <button className="text-brass hover:underline text-[length:var(--fs-sm)]" onClick={() => openTab(null, s.sql!)}>
                          Open statement in new tab
                        </button>
                      )}
                      <div className="flex-1" />
                      {ways?.includes("cancel") && s.state !== "idle" && s.state !== "idle in transaction" && (
                        <button className="px-3 py-1 text-[length:var(--fs-sm)] rounded border border-line text-paper-dim hover:bg-ink-800" onClick={() => setStopping({ session: s, how: "cancel" })}>
                          Cancel statement…
                        </button>
                      )}
                      {ways?.includes("end") && (
                        <button className="px-3 py-1 text-[length:var(--fs-sm)] rounded border border-err/50 text-err hover:bg-err/10" onClick={() => setStopping({ session: s, how: "end" })}>
                          End session…
                        </button>
                      )}
                    </div>
                  </div>
                </SessionRows>
              ))}
            </tbody>
          </table>
        )}
        {activity && shown.length === 0 && <div className="px-3 py-3 text-faint italic text-[length:var(--fs-base)]">{words.length > 0 ? "No session matches." : "No session is busy."}</div>}
        {hidden > 0 && (
          <button className="px-3 py-2 text-[length:var(--fs-sm)] text-muted hover:text-brass" onClick={() => setShowIdle(true)}>
            {hidden} idle {hidden === 1 ? "session is" : "sessions are"} hidden. Show {hidden === 1 ? "it" : "them"}.
          </button>
        )}
      </div>
      {stopping && <StopDialog {...stopping} onClose={() => setStopping(null)} onDone={() => void load()} />}
    </div>
  );
}

function SessionRows({ session: s, open, cell, onToggle, children }: { session: ServerSessionInfo & { blocks: number }; open: boolean; cell: string; onToggle: () => void; children: React.ReactNode }) {
  const tone = s.blockedBy.length > 0 || s.blocks > 0 ? "text-err font-bold" : s.state === "running" ? "text-ok" : s.inTransaction ? "text-brass" : "text-faint";
  return (
    <>
      <tr className={`cursor-pointer ${open ? "bg-ink-850" : "hover:bg-ink-850"}`} onClick={onToggle}>
        <td className={`${cell} font-mono text-paper whitespace-nowrap`}>
          <button className="flex items-center gap-2" aria-expanded={open} aria-label={`Session ${s.id}`}>
            <span className={`text-faint text-[length:var(--fs-xs)] ${open ? "rotate-90" : ""}`}>▶</span>
            {s.id}
          </button>
        </td>
        <td className={`${cell} whitespace-nowrap ${tone}`}>
          {s.state}
          {s.blockedBy.length > 0 && <div className="text-[length:var(--fs-sm)]">blocked by {s.blockedBy.join(", ")}</div>}
          {s.blocks > 0 && (
            <div className="text-[length:var(--fs-sm)]">
              blocks {s.blocks} {s.blocks === 1 ? "session" : "sessions"}
            </div>
          )}
        </td>
        <td className={`${cell} font-mono text-muted whitespace-nowrap`}>{duration(s.seconds)}</td>
        <td className={`${cell} text-paper-dim`}>{s.user}</td>
        <td className={`${cell} text-muted`}>{s.program}</td>
        <td className={`${cell} text-muted`}>{s.host}</td>
        <td className={`${cell} text-muted`}>{s.database}</td>
        <td className={`${cell} w-full max-w-0`}>
          <div className="truncate font-mono text-[length:var(--fs-sm)] text-muted">{s.sql?.replace(/\s+/g, " ").slice(0, 300)}</div>
        </td>
      </tr>
      {open && (
        <tr className="bg-ink-850">
          <td colSpan={8} className="px-9 pt-1 pb-3 border-b border-line-soft">
            {children}
          </td>
        </tr>
      )}
    </>
  );
}

function Locks({ locks }: { locks: ServerLock[] | { error: string } | null }) {
  if (!locks) return <div className="text-faint text-[length:var(--fs-sm)] pulse-soft">Loading locks…</div>;
  if ("error" in locks) return <div className="text-err text-[length:var(--fs-sm)]">{locks.error}</div>;
  if (locks.length === 0) return <div className="text-faint text-[length:var(--fs-sm)]">The server lists no locks for this session.</div>;
  return (
    <table className="text-[length:var(--fs-sm)]">
      <thead>
        <tr className="text-left">
          {["Lock on", "Kind", "Mode", "Status", "Count"].map((h) => (
            <th key={h} className="ledger-label pr-5 pb-1">
              {h}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {locks.map((l, i) => (
          <tr key={i} className="font-mono text-paper-dim">
            <td className="pr-5">{l.object}</td>
            <td className="pr-5 text-muted">{l.kind.toLowerCase()}</td>
            <td className="pr-5">{l.mode}</td>
            <td className={`pr-5 ${l.granted ? "text-muted" : "text-err font-bold"}`}>{l.granted ? "held" : "waits"}</td>
            <td className="text-muted">{l.count}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function StopDialog({ session: s, how, onClose, onDone }: { session: ServerSessionInfo; how: StopSession["how"]; onClose: () => void; onDone: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const who = [s.user, s.program, s.host].filter(Boolean).join(" · ");
  return (
    <Dialog title={how === "end" ? `End session ${s.id}?` : `Cancel the statement of session ${s.id}?`} onClose={onClose}>
      <div className="px-5 py-4 space-y-3 text-[length:var(--fs-base)] text-paper-dim">
        <p>{who}</p>
        <p>
          {how === "end"
            ? `The server closes this connection${s.inTransaction ? " and rolls back its open transaction. Its changes are lost" : ""}.`
            : "The statement stops with an error. The session stays open."}
        </p>
        {s.sql && <pre className="max-h-32 overflow-auto rounded border border-line bg-ink-950 p-2 font-mono text-[length:var(--fs-sm)] whitespace-pre-wrap">{s.sql.slice(0, 2000)}</pre>}
        {error && <p className="text-err">{error}</p>}
      </div>
      <div className="px-5 pb-4 flex justify-end gap-2">
        <button data-autofocus className="px-3 py-1.5 text-[length:var(--fs-base)] rounded border border-line text-paper-dim hover:bg-ink-800" onClick={onClose}>
          Keep it
        </button>
        <button
          disabled={busy}
          className="px-3 py-1.5 text-[length:var(--fs-base)] rounded border border-err/50 bg-err/10 text-err hover:bg-err/20 disabled:opacity-40"
          onClick={() => {
            setBusy(true);
            stopServerSession({ id: s.id, token: s.token, how }).then(
              () => {
                onClose();
                onDone();
              },
              (err: unknown) => {
                setError(errorText(err));
                setBusy(false);
              },
            );
          }}
        >
          {how === "end" ? "End session" : "Cancel statement"}
        </button>
      </div>
    </Dialog>
  );
}
