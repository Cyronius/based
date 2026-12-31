// Traces: BASED-UI-EXPLORER (manual), BASED-UI-SCRIPT-AS (multi-select + Script as),
//         BASED-EXPLORER-ACTION (settings-driven double-click), BASED-EXPLORER-FILTER
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useStore } from "../store";
import { fetchCatalog } from "../api/client";
import type { CatalogKind, CatalogObject, DbObject, DbObjectType } from "../api/types";
import { profileFor } from "../lib/engineProfile";
import { matchesFilter } from "../lib/objectMatch";
import { OBJECT_GLYPHS, openObject } from "../lib/openObject";
import { accel } from "../platform";
import { ExplorerContextMenu } from "./ExplorerContextMenu";
import { IconButton } from "./IconButton";

type ExplorerObject = DbObject | CatalogObject;
type ExplorerType = ExplorerObject["type"];

// Traces: BASED-EXPLORER-CATALOG
const CATALOG_GROUPS: Array<{ type: CatalogKind; label: string; glyph: string }> = [
  { type: "index", label: "Indexes", glyph: "⌗" },
  { type: "trigger", label: "Triggers", glyph: "↯" },
  { type: "sequence", label: "Sequences", glyph: "№" },
  { type: "synonym", label: "Synonyms", glyph: "≈" },
  { type: "type", label: "Types", glyph: "τ" },
];
const isCatalogObject = (o: ExplorerObject): o is CatalogObject => isCatalogType(o.type);
const isCatalogType = (type: ExplorerType): type is CatalogKind => CATALOG_GROUPS.some((g) => g.type === type);

const GROUPS: Array<{ type: DbObjectType; label: string; glyph: string }> = [
  { type: "table", label: "Tables", glyph: OBJECT_GLYPHS.table },
  { type: "view", label: "Views", glyph: OBJECT_GLYPHS.view },
  { type: "procedure", label: "Stored Procedures", glyph: OBJECT_GLYPHS.procedure },
  { type: "function", label: "Functions", glyph: OBJECT_GLYPHS.function },
];

const keyOf = (o: ExplorerObject) => `${o.type}:${o.schema}.${o.name}${"table" in o && o.table ? ` on ${o.table}` : ""}`;

export function ObjectExplorer() {
  const objects = useStore((s) => s.objects);
  const schemaFilter = useStore((s) => s.schemaFilter);
  const capabilities = useStore((s) => s.capabilities);
  const status = useStore((s) => s.status);
  const activeConnectionId = useStore((s) => s.activeConnectionId);
  const connections = useStore((s) => s.connections);
  const engines = useStore((s) => s.engines);
  const newTable = useStore((s) => s.newTable);
  const scriptObjects = useStore((s) => s.scriptObjects);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  // Traces: BASED-UI-SCRIPT-AS — selection is type-homogeneous: plain click selects one, ctrl
  // toggles, shift ranges within the anchor's group; clicking another group's row resets.
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [anchor, setAnchor] = useState<{ type: ExplorerType; index: number } | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);

  const activeConn = connections.find((c) => c.id === activeConnectionId);
  // Traces: BASED-ENGINE-PROFILE-WIRE — tree shape comes from the engine's namespace profile:
  // "typed" groups tables/views/procedures/functions, "flat" is one list of the engine's leaf
  // objects. A schema-namespaced engine also gets schema qualification and the schema filter.
  const profile = activeConn ? profileFor(activeConn, engines) : undefined;
  const typed = profile ? profile.namespace.grouping === "typed" : true;
  const namespaced = profile ? profile.namespace.key === "schema" : true;
  const noRoutines = !!profile?.namespace.noRoutines;
  const catalogKinds = capabilities?.catalog;
  const objectGroups = typed
    ? GROUPS.filter((g) => !noRoutines || g.type === "table" || g.type === "view")
    : GROUPS.filter((g) => g.type === "table");
  const groups: Array<{ type: ExplorerType; label: string; glyph: string }> = [...objectGroups, ...CATALOG_GROUPS.filter((g) => catalogKinds?.includes(g.type))];
  const [filter, setFilter] = useState("");
  const filtering = filter.trim() !== "";
  useEffect(() => setFilter(""), [activeConnectionId]);
  const wasClosed = (type: ExplorerType) => collapsed[type] ?? isCatalogType(type);
  // A match in a collapsed group must not stay hidden.
  const isClosed = (type: ExplorerType) => !filtering && wasClosed(type);
  const [catalog, setCatalog] = useState<Partial<Record<CatalogKind, CatalogObject[] | { error: string }>>>({});
  const catalogOf = useRef(objects);
  const loadCatalog = (kind: CatalogKind) =>
    void fetchCatalog(kind).then(
      (list) => catalogOf.current === objects && setCatalog((c) => ({ ...c, [kind]: list })),
      (err: unknown) => catalogOf.current === objects && setCatalog((c) => ({ ...c, [kind]: { error: err instanceof Error ? err.message : String(err) } })),
    );
  const toggle = (type: ExplorerType) => {
    const open = isClosed(type);
    setCollapsed({ ...collapsed, [type]: !open });
    if (open && isCatalogType(type)) loadCatalog(type);
  };
  // A new object list means another database, or a refresh.
  useEffect(() => {
    if (catalogOf.current === objects) return;
    catalogOf.current = objects;
    setCatalog({});
    for (const g of CATALOG_GROUPS) if (!wasClosed(g.type) && catalogKinds?.includes(g.type)) loadCatalog(g.type);
  }, [objects]);

  const inSchema = useMemo(() => {
    const all: ExplorerObject[] = [...objects, ...Object.values(catalog).flatMap((c) => (Array.isArray(c) ? c : []))];
    return namespaced && schemaFilter ? all.filter((o) => o.schema === schemaFilter) : all;
  }, [objects, catalog, schemaFilter, namespaced]);
  const grouped = useMemo(() => {
    const map = new Map<ExplorerType, ExplorerObject[]>();
    for (const g of groups) map.set(g.type, []);
    for (const o of inSchema) if (matchesFilter(o, filter)) map.get(o.type)?.push(o);
    return map;
  }, [inSchema, filter, groups]);

  const displayName = (o: ExplorerObject) =>
    namespaced ? (schemaFilter || !o.schema ? o.name : `${o.schema}.${o.name}`) : o.schema ? `${o.schema}/${o.name}` : o.name;

  const selectedObjects = useMemo(() => {
    const out: ExplorerObject[] = [];
    for (const items of grouped.values()) for (const o of items) if (selected.has(keyOf(o))) out.push(o);
    return out;
  }, [grouped, selected]);

  function handleClick(e: React.MouseEvent, o: ExplorerObject, index: number) {
    const k = keyOf(o);
    if (e.shiftKey && anchor && anchor.type === o.type) {
      const items = grouped.get(o.type) ?? [];
      const [lo, hi] = [Math.min(anchor.index, index), Math.max(anchor.index, index)];
      const range = items.slice(lo, hi + 1).map(keyOf);
      setSelected(new Set(e.ctrlKey || e.metaKey ? [...selected, ...range] : range));
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      // Ctrl-toggle; joining from a different group resets to this row (type-homogeneous).
      const sameGroup = anchor?.type === o.type && selectedObjects.every((s) => s.type === o.type);
      const next = new Set(sameGroup ? selected : []);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      setSelected(next);
      setAnchor({ type: o.type, index });
      return;
    }
    setSelected(new Set([k]));
    setAnchor({ type: o.type, index });
  }

  function handleContextMenu(e: React.MouseEvent, o: ExplorerObject, index: number) {
    e.preventDefault();
    if (!selected.has(keyOf(o))) {
      setSelected(new Set([keyOf(o)]));
      setAnchor({ type: o.type, index });
    }
    setMenu({ x: e.clientX, y: e.clientY });
  }

  const open = (o: ExplorerObject) => (isCatalogObject(o) ? void scriptObjects([o], "create") : openObject(o));

  // Traces: BASED-UI-A11Y-KEYBOARD — the explorer is a tree with one tab stop (roving tabindex).
  const treeRef = useRef<HTMLDivElement>(null);
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const typeAhead = useRef({ text: "", at: 0 });
  type Node = { key: string; group: ExplorerType; obj: ExplorerObject | null; index: number; label: string };
  const nodes: Node[] = [];
  for (const g of groups) {
    if (filtering && !grouped.get(g.type)?.length) continue;
    nodes.push({ key: `group:${g.type}`, group: g.type, obj: null, index: -1, label: g.label });
    if (!isClosed(g.type)) {
      (grouped.get(g.type) ?? []).forEach((o, index) => nodes.push({ key: keyOf(o), group: g.type, obj: o, index, label: displayName(o) }));
    }
  }
  const tabStop = nodes.some((n) => n.key === focusKey) ? focusKey : (nodes[0]?.key ?? null);
  const focusNode = (key: string) => {
    setFocusKey(key);
    treeRef.current?.querySelector<HTMLElement>(`[data-node="${CSS.escape(key)}"]`)?.focus();
  };

  function onTreeKey(e: KeyboardEvent<HTMLDivElement>) {
    const at = nodes.findIndex((n) => n.key === tabStop);
    const node = nodes[at];
    if (!node) return;
    const groupCollapsed = isClosed(node.group);
    const move = (i: number) => {
      const n = nodes[Math.max(0, Math.min(nodes.length - 1, i))];
      if (n) focusNode(n.key);
    };
    let handled = true;
    if (e.key === "ArrowDown") move(at + 1);
    else if (e.key === "ArrowUp") move(at - 1);
    else if (e.key === "Home") move(0);
    else if (e.key === "End") move(nodes.length - 1);
    else if (e.key === "ArrowRight") {
      if (!node.obj && groupCollapsed) toggle(node.group);
      else if (!node.obj) move(at + 1);
    } else if (e.key === "ArrowLeft") {
      if (!node.obj && !groupCollapsed) toggle(node.group);
      else if (node.obj) focusNode(`group:${node.group}`);
    } else if (e.key === "Enter") {
      if (node.obj) open(node.obj);
      else toggle(node.group);
    } else if (e.key === " " && node.obj) {
      setSelected(new Set([node.key]));
      setAnchor({ type: node.obj.type, index: node.index });
    } else if (((e.key === "F10" && e.shiftKey) || e.key === "ContextMenu") && node.obj) {
      if (!selected.has(node.key)) {
        setSelected(new Set([node.key]));
        setAnchor({ type: node.obj.type, index: node.index });
      }
      const r = (e.target as HTMLElement).getBoundingClientRect();
      setMenu({ x: r.left + 24, y: r.bottom });
    } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && e.key !== " ") {
      const now = Date.now();
      const t = typeAhead.current;
      t.text = now - t.at < 600 ? t.text + e.key.toLowerCase() : e.key.toLowerCase();
      t.at = now;
      const order = [...nodes.slice(at + (t.text.length === 1 ? 1 : 0)), ...nodes.slice(0, at + 1)];
      const hit = order.find((n) => n.obj && (n.obj.name.toLowerCase().startsWith(t.text) || n.label.toLowerCase().startsWith(t.text)));
      if (hit) focusNode(hit.key);
    } else handled = false;
    if (e.key.length !== 1) typeAhead.current.text = "";
    if (handled) e.preventDefault();
  }

  if (status !== "connected" && objects.length === 0) {
    return <div className="p-4 text-faint text-[length:var(--fs-base)] italic">No connection.</div>;
  }

  const firstMatch = nodes.find((n) => n.obj);
  return (
    <div className="h-full flex flex-col">
      <div className="relative px-3 py-1.5 shrink-0">
        <input
          className="w-full pl-2 pr-8 py-1 rounded border border-line bg-ink-900 text-paper text-[length:var(--fs-sm)] focus:outline-none focus:border-brass-soft"
          placeholder="Filter objects…"
          aria-label="Filter objects"
          title={`Filter this list by name. Go to any object: ${accel("P")}`}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && filter) setFilter("");
            else if (e.key === "ArrowDown" && nodes[0]) focusNode((filtering && firstMatch ? firstMatch : nodes[0]).key);
            else if (e.key === "Enter" && !e.ctrlKey && !e.metaKey && filtering && firstMatch?.obj) open(firstMatch.obj);
            else return;
            e.preventDefault();
          }}
        />
        {filter && (
          <IconButton size="sm" title="Clear filter" aria-label="Clear filter" className="absolute right-3 top-1/2 -translate-y-1/2 text-faint hover:text-paper" onClick={() => setFilter("")}>
            ✕
          </IconButton>
        )}
      </div>
      {filtering && !firstMatch && <div className="px-4 py-2 text-faint text-[length:var(--fs-base)] italic">No object has this name.</div>}
      <div
        ref={treeRef}
        role="tree"
        aria-label="Database objects"
        aria-multiselectable="true"
        className="flex-1 min-h-0 overflow-y-auto pb-1"
        onKeyDown={onTreeKey}
      >
        {groups.map((g) => {
          const items = grouped.get(g.type) ?? [];
          const isCollapsed = isClosed(g.type);
          const loaded = isCatalogType(g.type) ? catalog[g.type] : objects;
          const loadError = loaded && "error" in loaded ? loaded.error : null;
          if (filtering && items.length === 0) return null;
          // Traces: BASED-LANCE-CREATE-TABLE-UI — the "+" beside Tables opens the New Table dialog.
          // It sits next to (not inside) the collapse toggle: buttons don't nest.
          const canAdd = g.type === "table" && (!!capabilities?.createTable || !!capabilities?.tableDesign) && status === "connected";
          return (
            <section key={g.type}>
              <div className="flex items-center pr-1 hover:bg-ink-900 group">
                <button
                  data-node={`group:${g.type}`}
                  role="treeitem"
                  aria-level={1}
                  aria-expanded={!isCollapsed}
                  tabIndex={tabStop === `group:${g.type}` ? 0 : -1}
                  className="flex-1 min-w-0 flex items-center gap-2 px-3 py-1.5 focus-visible:outline-none focus-visible:shadow-[inset_0_0_0_1px_var(--color-brass)]"
                  onFocus={() => setFocusKey(`group:${g.type}`)}
                  onClick={() => toggle(g.type)}
                >
                  <span className={`text-faint text-[length:var(--fs-xs)] transition-transform ${isCollapsed ? "" : "rotate-90"}`}>▶</span>
                  <span className="ledger-label group-hover:text-muted">{g.label}</span>
                  <span className="ml-auto text-[length:var(--fs-xs)] font-mono text-faint">{loaded && !loadError ? items.length : ""}</span>
                </button>
                {canAdd && (
                  <IconButton
                    size="sm"
                    title="New table"
                    aria-label="New table"
                    className="shrink-0 text-faint opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:text-brass"
                    onClick={newTable}
                  >
                    +
                  </IconButton>
                )}
              </div>
              {!isCollapsed && loadError && <div className="pl-8 pr-3 py-1 text-err text-[length:var(--fs-sm)]">{loadError}</div>}
              {!isCollapsed && !loaded && <div className="pl-8 pr-3 py-1 text-faint text-[length:var(--fs-sm)] pulse-soft">Loading…</div>}
              {!isCollapsed &&
                items.map((o, index) => {
                  const isSelected = selected.has(keyOf(o));
                  return (
                    <div
                      key={keyOf(o)}
                      data-node={keyOf(o)}
                      role="treeitem"
                      aria-level={2}
                      aria-selected={isSelected}
                      tabIndex={tabStop === keyOf(o) ? 0 : -1}
                      onFocus={() => setFocusKey(keyOf(o))}
                      className={`flex items-center gap-2 pl-8 pr-3 py-[3px] text-[length:var(--fs-base)] select-none cursor-pointer focus-visible:outline-none focus-visible:shadow-[inset_0_0_0_1px_var(--color-brass)] ${
                        isSelected ? "bg-ink-850 text-paper" : "text-paper-dim hover:bg-ink-900 hover:text-paper"
                      }`}
                      title={`${displayName(o)}${isCatalogObject(o) ? `${o.table ? ` on ${o.table}` : ""}${o.detail ? ` (${o.detail})` : ""}` : ""} — double-click to open`}
                      onClick={(e) => handleClick(e, o, index)}
                      onContextMenu={(e) => handleContextMenu(e, o, index)}
                      onDoubleClick={() => open(o)}
                    >
                      <span className="text-faint text-[length:var(--fs-sm)] w-3 text-center">{g.glyph}</span>
                      <span className="truncate font-mono text-[length:var(--fs-sm)]">{displayName(o)}</span>
                      {isCatalogObject(o) && <span className="ml-auto pl-2 truncate shrink-[3] font-mono text-[length:var(--fs-xs)] text-faint">{o.table ?? o.detail}</span>}
                    </div>
                  );
                })}
            </section>
          );
        })}
        {menu && selectedObjects.length > 0 && (
          <ExplorerContextMenu objects={selectedObjects} x={menu.x} y={menu.y} onClose={() => setMenu(null)} />
        )}
      </div>
    </div>
  );
}
