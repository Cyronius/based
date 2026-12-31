import { useEffect, useRef, useState } from "react";
import { useStore } from "../store";
import { ObjectExplorer } from "./ObjectExplorer";
import { HistoryPanel } from "./HistoryPanel";
import { SavedQueriesPanel } from "./SavedQueriesPanel";
import { ThemePicker } from "./ThemePicker";
import { IconButton } from "./IconButton";
import { Tabs } from "./Tabs";
import { authLabel, connTarget, profileFor } from "../lib/engineProfile";
import { LEFT_RANGE, useRailFit, useRailLayout } from "../railLayout";
import { ChevronLeftIcon, ExplorerIcon } from "./icons";
import { MiddleTruncate } from "./MiddleTruncate";

// Traces: BASED-HISTORY-UI — which lower-pane view the rail shows, persisted across restarts.
const RAIL_VIEW_KEY = "based:leftRailView";

// Traces: BASED-LANCE-CREATE-TABLE-UI — right-click menu on a connection row. "New table…" appears
// only for the active, connected connection on engines with the createTable capability (creation
// runs through the live session adapter, so only the active connection can host it).
function ConnectionContextMenu({ connId, x, y, onClose }: { connId: string; x: number; y: number; onClose: () => void }) {
  const activeConnectionId = useStore((s) => s.activeConnectionId);
  const status = useStore((s) => s.status);
  const capabilities = useStore((s) => s.capabilities);
  const setDialog = useStore((s) => s.setDialog);
  const newTable = useStore((s) => s.newTable);
  const connections = useStore((s) => s.connections);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  const canCreateTable = connId === activeConnectionId && status === "connected" && (!!capabilities?.createTable || !!capabilities?.tableDesign);
  const full = connections.find((c) => c.id === connId);
  const item = (label: string, onClick: () => void) => (
    <button
      key={label}
      className="w-full text-left px-3 py-1.5 text-[length:var(--fs-base)] text-paper-dim hover:bg-ink-900"
      onClick={() => {
        onClick();
        onClose();
      }}
    >
      {label}
    </button>
  );

  return (
    <div
      ref={ref}
      className="fixed z-50 w-48 rounded border border-line bg-ink-850 shadow-xl shadow-black/40 fade-up py-1"
      style={{ top: Math.min(y, window.innerHeight - 90), left: Math.min(x, window.innerWidth - 200) }}
    >
      {canCreateTable && item("New table…", newTable)}
      {full && item("Edit connection…", () => setDialog({ mode: "edit", connection: full }))}
    </div>
  );
}

function ConnectionSelector() {
  const connections = useStore((s) => s.connections);
  const engines = useStore((s) => s.engines);
  const activeConnectionId = useStore((s) => s.activeConnectionId);
  const status = useStore((s) => s.status);
  const connect = useStore((s) => s.connect);
  const setDialog = useStore((s) => s.setDialog);
  const [open, setOpen] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; connId: string } | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      ref.current?.querySelector<HTMLElement>("button")?.focus();
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const active = connections.find((c) => c.id === activeConnectionId);

  // Traces: BASED-UI-A11Y-KEYBOARD — listbox keys: focus lands on the current option, arrows move.
  useEffect(() => {
    if (!open) return;
    const options = [...(ref.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])];
    (options.find((o) => o.getAttribute("aria-selected") === "true") ?? options[0])?.focus();
  }, [open]);
  const onListKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    e.preventDefault();
    const items = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="option"], [data-list-extra]')];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next =
      e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : Math.max(0, Math.min(items.length - 1, at + (e.key === "ArrowDown" ? 1 : -1)));
    items[next]?.focus();
  };

  return (
    <div className="relative" ref={ref}>
      <button
        className="w-full text-left px-3 py-2 rounded border border-line bg-ink-900 hover:border-brass-soft/60 transition-colors group"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={active ? `Connection: ${active.name}` : "Select a connection"}
        onClick={() => setOpen(!open)}
      >
        {active ? (
          <>
            <div className="flex items-baseline justify-between gap-2">
              <span className="font-medium truncate" title={active.name}>
                {active.name}
              </span>
              <span
                className={`size-1.5 rounded-full shrink-0 ${
                  status === "connected" ? "bg-ok" : status === "disconnected" ? "bg-faint" : "bg-brass pulse-soft"
                }`}
              />
            </div>
            <div className="text-[length:var(--fs-sm)] text-muted truncate">{authLabel(active, engines)}</div>
          </>
        ) : (
          <div className="text-muted py-0.5">Select a connection…</div>
        )}
      </button>

      {open && (
        <div
          role="listbox"
          aria-label="Connections"
          className="absolute z-30 mt-1 w-full rounded border border-line bg-ink-850 shadow-xl shadow-black/40 fade-up"
          onKeyDown={onListKey}
        >
          {connections.map((c) => (
            <div
              key={c.id}
              className="flex items-center group border-b border-line-soft last:border-b-0"
              onContextMenu={(e) => {
                e.preventDefault();
                setCtxMenu({ x: e.clientX, y: e.clientY, connId: c.id });
              }}
            >
              <button
                role="option"
                aria-selected={c.id === activeConnectionId}
                className={`flex-1 text-left px-3 py-2 hover:bg-ink-800 focus-visible:bg-ink-800 focus-visible:outline-none min-w-0 ${c.id === activeConnectionId ? "text-brass" : ""}`}
                onClick={() => {
                  setOpen(false);
                  void connect(c.id);
                }}
              >
                <div className="truncate" title={c.name}>
                  {c.name}
                </div>
                <MiddleTruncate
                  className="text-[length:var(--fs-sm)] text-muted"
                  before={`${profileFor(c, engines)?.label ?? ""} · `}
                  text={connTarget(c, engines) || "local"}
                  after={authLabel(c, engines) ? ` · ${authLabel(c, engines)}` : ""}
                />
              </button>
              <IconButton
                title="Edit connection"
                aria-label="Edit connection"
                className="mr-1 text-faint opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 hover:text-brass"
                onClick={() => {
                  setOpen(false);
                  setDialog({ mode: "edit", connection: c });
                }}
              >
                ✎
              </IconButton>
            </div>
          ))}
          <button
            data-list-extra
            className="w-full text-left px-3 py-2 text-brass hover:bg-ink-800 focus-visible:bg-ink-800 focus-visible:outline-none"
            onClick={() => {
              setOpen(false);
              setDialog({ mode: "new" });
            }}
          >
            + New connection
          </button>
        </div>
      )}
      {ctxMenu && (
        <ConnectionContextMenu
          connId={ctxMenu.connId}
          x={ctxMenu.x}
          y={ctxMenu.y}
          onClose={() => {
            setCtxMenu(null);
            setOpen(false);
          }}
        />
      )}
    </div>
  );
}

type RailView = "objects" | "saved" | "history";

export function LeftRail() {
  const databases = useStore((s) => s.databases);
  const database = useStore((s) => s.database);
  const schemas = useStore((s) => s.schemas);
  const schemaFilter = useStore((s) => s.schemaFilter);
  const setSchemaFilter = useStore((s) => s.setSchemaFilter);
  const setDatabase = useStore((s) => s.setDatabase);
  const activeConnectionId = useStore((s) => s.activeConnectionId);
  const status = useStore((s) => s.status);
  const connections = useStore((s) => s.connections);
  const engines = useStore((s) => s.engines);
  const capabilities = useStore((s) => s.capabilities);
  const openDiagramTab = useStore((s) => s.openDiagramTab);
  const openDocsTab = useStore((s) => s.openDocsTab);
  const activeConn = connections.find((c) => c.id === activeConnectionId);
  // Both affordances are engine-shaped, so both come from the engine profile rather than from an
  // id comparison. The database selector exists when the engine declares a `database` field at all
  // (LanceDB has a single implicit one); the schema filter also serves base-folder LanceDB, whose
  // subfolders populate `schemas` (BASED-LANCE-SQL-GATING).
  const activeProfile = activeConn ? profileFor(activeConn, engines) : undefined;
  const sqlEngine = !activeConn || (activeProfile?.fields.some((f) => f.key === "database") ?? true);
  const showSchemaFilter = !activeProfile || activeProfile.namespace.key != null || schemas.length > 0;
  // Traces: BASED-DIAGRAM-UI — opens the ER diagram scoped to the current schema filter.
  const diagramButton = capabilities?.relations && activeConnectionId && (
    <IconButton
      title="View ER diagram"
      aria-label="View ER diagram"
      className="shrink-0 text-faint hover:text-brass"
      disabled={status !== "connected"}
      onClick={() => openDiagramTab(schemaFilter)}
    >
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2">
        <rect x="1.5" y="2" width="5" height="4" rx="0.5" />
        <rect x="9.5" y="2" width="5" height="4" rx="0.5" />
        <rect x="5.5" y="10" width="5" height="4" rx="0.5" />
        <path d="M4 6v2.5h4M12 6v2.5H8" strokeLinecap="round" />
      </svg>
    </IconButton>
  );

  const selectCls =
    "w-full px-2 py-1.5 rounded border border-line bg-ink-900 text-paper text-[length:var(--fs-base)] focus:outline-none focus:border-brass-soft disabled:opacity-40";

  const fit = useRailFit();
  const setLeft = useRailLayout((l) => l.setLeft);
  const [dragging, setDragging] = useState(false);
  const [railView, setRailView] = useState<RailView>(() => {
    const saved = localStorage.getItem(RAIL_VIEW_KEY);
    return saved === "history" || saved === "saved" ? saved : "objects";
  });

  useEffect(() => {
    if (!dragging) return;
    const onMove = (e: MouseEvent) => {
      setLeft(Math.min(LEFT_RANGE.max, Math.max(LEFT_RANGE.min, e.clientX)));
    };
    const onUp = () => setDragging(false);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [dragging]);

  if (fit.leftCollapsed)
    return (
      <aside className="shrink-0 flex flex-col bg-ink-950" style={{ width: fit.left }}>
        <button
          className="flex-1 flex flex-col items-center pt-3 gap-2 text-paper-dim hover:text-brass hover:bg-ink-900/50"
          title={activeConn ? `Expand explorer — ${activeConn.name}` : "Expand explorer"}
          aria-label="Expand explorer"
          onClick={() => {
            useRailLayout.getState().setExplorerCollapsed(false);
            useRailLayout.getState().setKeep("left");
          }}
        >
          <ExplorerIcon />
          <span className="text-[length:var(--fs-base)] font-semibold" style={{ writingMode: "vertical-rl" }}>
            Explorer
          </span>
        </button>
      </aside>
    );

  return (
    <aside className="relative shrink-0 flex flex-col bg-ink-950" style={{ width: fit.left }}>
      <div
        className="absolute right-0 top-0 z-10 h-full w-1 translate-x-1/2 cursor-ew-resize hover:bg-brass/40 active:bg-brass/50"
        title="Drag to resize"
        onMouseDown={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
      />
      <div className="px-4 pt-3 pb-2 flex items-center justify-between">
        <span className="font-display italic font-semibold text-xl tracking-tight text-paper">based</span>
        <div className="flex items-center gap-1">
          {/* Traces: BASED-HELP-DOCS — opens the help tab; works with no connection active. */}
          <IconButton
            className="text-faint hover:text-brass"
            title="Help & keyboard shortcuts"
            aria-label="Help & keyboard shortcuts"
            onClick={() => openDocsTab()}
          >
            ?
          </IconButton>
          <ThemePicker />
          <IconButton
            className="text-faint hover:text-paper"
            title="Collapse explorer"
            aria-label="Collapse explorer"
            onClick={() => {
              useRailLayout.getState().setExplorerCollapsed(true);
              useRailLayout.getState().setKeep(undefined);
            }}
          >
            <ChevronLeftIcon />
          </IconButton>
        </div>
      </div>

      <div className="px-3 space-y-2">
        <div className="flex items-center gap-1.5">
          <div className="flex-1 min-w-0">
            <ConnectionSelector />
          </div>
          {/* An engine without schemas has no filter row to hold the button. */}
          {!showSchemaFilter && diagramButton}
        </div>
        {/* No connection: no database or schema to pick, so no empty selectors. */}
        {sqlEngine && activeConnectionId && (
          <select
            className={selectCls}
            value={database ?? ""}
            disabled={!activeConnectionId || status !== "connected"}
            onChange={(e) => void setDatabase(e.target.value)}
            title="Database"
          >
            {database == null && <option value="">— database —</option>}
            {databases.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        )}
        {showSchemaFilter && activeConnectionId && (
          <div className="flex items-center gap-1.5">
            <select
              className={selectCls}
              value={schemaFilter}
              disabled={!activeConnectionId || status !== "connected"}
              onChange={(e) => setSchemaFilter(e.target.value)}
              title="Schema filter"
            >
              <option value="">All schemas</option>
              {schemas.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
            {diagramButton}
          </div>
        )}
      </div>

      <Tabs
        label="Sidebar view"
        className="mt-3 px-3"
        tabs={[
          { id: "objects", label: "Objects" },
          { id: "saved", label: "Saved" },
          { id: "history", label: "History" },
        ]}
        value={railView}
        onChange={(v) => {
          setRailView(v);
          localStorage.setItem(RAIL_VIEW_KEY, v);
        }}
      />
      <div className="flex-1 min-h-0 border-t border-line-soft">
        {railView === "objects" ? <ObjectExplorer /> : railView === "saved" ? <SavedQueriesPanel /> : <HistoryPanel />}
      </div>
    </aside>
  );
}
