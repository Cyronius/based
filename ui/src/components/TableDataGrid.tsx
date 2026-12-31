// Traces: BASED-UI-TABLE-EDIT (manual), BASED-LANCE-SEARCH-UI
// SSMS-style editable data grid for a table tab's Data view. Browses rows page-by-page and, when the
// table has a primary key, edits cells / inserts / deletes rows into a pending change set, previews the
// generated parameterized SQL (Review SQL), and commits it in one transaction. Pending edits, new rows,
// and deletions live in the tab's grid session in the store (BASED-TABLE-EDIT-RETAIN), so they
// outlive this component; nothing touches the DB until Commit.
// When `searchCapable` (LanceDB, pgvector), the search toolbar (vector/keyword/hybrid) is always shown above
// the browse toolbar. The grid itself shows the raw browsed page until a search is run; the search
// result then takes over (read-only) until cleared, by normalizing SearchRows into a TablePage shape
// (BASED-LANCE-SEARCH-UI).
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import {
  CompactSelection,
  GridCellKind,
  type EditableGridCell,
  type GridCell,
  type GridSelection,
  type Item,
  type DataEditorProps,
} from "@glideapps/glide-data-grid";
import type { TableGridSession, TableTabState } from "../store";
import { useStore } from "../store";
import { gridPendingCount } from "../lib/gridPending";
import { commitTableEdit, fetchTablePage, fetchTableRelations, previewTableEdit, searchTable } from "../api/client";
import {
  cellText,
  vecHeaderSuffix,
  vecValues,
  type DbCommandPreview,
  type SearchMode,
  type SearchRows,
  type TableChangeSet,
  type TableFilter,
  type TablePage,
  type TableSort,
  type WireValue,
  type RelationsForeignKey,
} from "../api/types";
import { gridCellOverrides } from "../theme";
import { computeSelectionSlice, selectionContains } from "../gridSelectionText";
import { NUMERIC_TYPES, parseFilterToTableFilter } from "../gridView";
import { cellDisplayText, DataGrid, type DataGridColumnDef } from "./DataGrid";
import { GridColumnMenu } from "./GridColumnMenu";
import { GridContextMenu } from "./GridContextMenu";
import { describeLink, rowLinks, type RowLink } from "../lib/rowLinks";
import { GridToolbarActions, useGridExportActions, type FullExport } from "./GridToolbarActions";
import { ImportCsvDialog } from "./ImportCsvDialog";
import { IconButton } from "./IconButton";
import { TrashIcon } from "./icons";
import { ErrorBox } from "./ErrorDetail";
import { RunButton } from "./RunButton";
import { accel } from "../platform";
import { MenuButton } from "./MenuButton";
import { defaultSearchMode } from "../lib/searchDefault";
import { formatScore, matchRanges, queryTerms, SCORE_COLUMN } from "../lib/searchDisplay";
import { plural } from "../lib/plural";


type DisplayRef = { kind: "existing"; orig: number } | { kind: "new"; idx: number };

/** Coerce an overlay-edited string to the wire value: numbers for numeric columns, string otherwise. */
function coerceCell(colType: string, raw: string): WireValue {
  // MySQL stores the text "1" as its character code; a Postgres bit string such as "0101" stays text.
  if (colType === "bit" && String(Number(raw)) === raw) return Number(raw);
  if (!NUMERIC_TYPES.test(colType) || raw.trim() === "" || !Number.isFinite(Number(raw))) return raw;
  const n = Number(raw);
  // A JS number would change the last digits of a long value, so that one goes as text.
  return raw.replace(/\D/g, "").length > 15 ? raw.trim() : n;
}

/** Normalize a search result into the same shape the browse path already renders — every column comes
 *  back `isPrimaryKey: false`, so the existing `editable` check makes search results read-only for free. */
function toTablePage(res: SearchRows): TablePage {
  return {
    columns: res.columns.map((c) => ({
      name: c.name,
      type: c.type,
      maxLength: null,
      precision: null,
      scale: null,
      nullable: true,
      isPrimaryKey: false,
      isForeignKey: false,
      fkTarget: null,
    })),
    rows: res.rows,
    orderBy: [],
  };
}

const viewKey = (where: string, sort: TableSort | null, filters: Record<string, string>) =>
  JSON.stringify([where, sort ? `${sort.column}:${sort.dir}` : "", filters]);

const numOrUndef = (s: string): number | undefined => (s.trim() === "" ? undefined : Number(s));

// Traces: BASED-LANCE-SEARCH-UI — the Where example names a real column of this table.
function wherePlaceholder(columns: TableTabState["columns"]): string | undefined {
  const cols = (columns ?? []).filter((c) => !c.isVector);
  const num = cols.find((c) => /int|float|double|decimal|numeric|real/i.test(c.type));
  if (num) return `e.g. ${num.name} > 0`;
  const str = cols.find((c) => /utf8|string|char|text/i.test(c.type));
  return str ? `e.g. ${str.name} = '…'` : undefined;
}

const DEFAULT_POOL = "50";
const DEFAULT_KEEP = "10";
const tuneLabel = "flex items-center gap-1.5";
const tuneField = "px-2 py-1 rounded border border-line bg-ink-950 text-paper";

// The Tuning disclosure is per window: session storage lives exactly as long as this webview.
const TUNING_KEY = "based.searchTuningOpen";
function readTuningOpen(): boolean {
  try {
    return sessionStorage.getItem(TUNING_KEY) === "1";
  } catch {
    return false;
  }
}
function writeTuningOpen(open: boolean): void {
  try {
    sessionStorage.setItem(TUNING_KEY, open ? "1" : "0");
  } catch {
    // storage unavailable — the toggle still works for this view
  }
}

type SetState<T> = (v: T | ((prev: T) => T)) => void;

/** useState over one field of the tab's grid session; `initial` stands in until the field is set. */
function useGridField<K extends keyof TableGridSession>(tabId: string, key: K, initial: TableGridSession[K]): [TableGridSession[K], SetState<TableGridSession[K]>] {
  const stored = useStore((s) => {
    const t = s.tabs.find((x) => x.id === tabId);
    return t?.kind === "table" ? t.grid?.[key] : undefined;
  });
  const initialRef = useRef(initial);
  const set = useCallback<SetState<TableGridSession[K]>>(
    (v) => {
      const st = useStore.getState();
      const t = st.tabs.find((x) => x.id === tabId);
      const cur = (t?.kind === "table" ? t.grid?.[key] : undefined) ?? initialRef.current;
      const next = typeof v === "function" ? (v as (p: TableGridSession[K]) => TableGridSession[K])(cur as TableGridSession[K]) : v;
      st.patchTableGrid(tabId, { [key]: next } as Partial<TableGridSession>);
    },
    [tabId, key],
  );
  return [(stored === undefined ? initialRef.current : stored) as TableGridSession[K], set];
}

const SEARCH_MODES: { id: SearchMode; short: string; label: string; icon: (props: { className?: string }) => ReactElement }[] = [
  {
    id: "vector",
    short: "Vector",
    label: "Vector — meaning-based search over embeddings",
    icon: (p) => (
      <svg {...p} width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3">
        <line x1="3" y1="13" x2="12" y2="4" />
        <path d="M7 4h5v5" strokeLinejoin="round" strokeLinecap="round" />
      </svg>
    ),
  },
  {
    id: "text",
    short: "Keyword",
    label: "Keyword — full-text search (BM25)",
    icon: (p) => (
      <svg {...p} width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3">
        <circle cx="6.5" cy="6.5" r="4" />
        <line x1="9.8" y1="9.8" x2="13.5" y2="13.5" strokeLinecap="round" />
      </svg>
    ),
  },
  {
    id: "hybrid",
    short: "Hybrid",
    label: "Hybrid — vector + keyword",
    icon: (p) => (
      <svg {...p} width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3">
        <circle cx="6" cy="8" r="4.2" />
        <circle cx="10" cy="8" r="4.2" />
      </svg>
    ),
  },
];

export function TableDataGrid({
  tab,
  searchCapable,
  onCellTextChange,
  onCellActivate,
}: {
  tab: TableTabState;
  searchCapable: boolean;
  /** Fires on every selection change with the selected cell's full text (or null if none selected). */
  onCellTextChange?: (text: string | null) => void;
  /** Fires on double-click/Enter/Space on a cell, with its full text — opens the Cell viewer tab. */
  onCellActivate?: (text: string) => void;
}) {
  const pageSize = useStore((s) => s.rowPageSize);
  const openDocsTab = useStore((s) => s.openDocsTab);
  const [page, setPage] = useGridField(tab.id, "page", null);
  const [offset, setOffset] = useGridField(tab.id, "offset", 0);
  const [, setLoadedPageSize] = useGridField(tab.id, "loadedPageSize", null);
  const [, setLoadedKey] = useGridField(tab.id, "loadedKey", "");
  const [loading, setLoading] = useState(page == null);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Traces: BASED-TABLE-FILTER-UI — server-side sort + per-column filter expressions (mini-language,
  // parsed into structured TableFilters at fetch time). Gated on capabilities.orderedBrowse.
  const [sort, setSort] = useGridField(tab.id, "sort", null);
  // Traces: BASED-LANCE-SCAN, BASED-AGENT-SHOW-RESULTS — an engine `where` predicate applied to the
  // BROWSE fetch (distinct from the search tab's prefilter). On an engine without per-column
  // structured filters this is the only way to narrow browsed rows, and it's where a predicate the
  // agent chose lands.
  const [browseWhere, setBrowseWhere] = useGridField(tab.id, "browseWhere", tab.prefillWhere ?? "");
  const [filterExprs, setFilterExprs] = useGridField(tab.id, "filterExprs", {});
  const [headerMenu, setHeaderMenu] = useState<{ col: number; x: number; y: number } | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; cell: Item } | null>(null);
  const [gateNotice, setGateNotice] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const capabilities = useStore((s) => s.capabilities);
  const orderedBrowse = capabilities?.orderedBrowse === true;

  const [searchMode, setSearchMode] = useGridField(tab.id, "searchMode", "vector");
  const [query, setQuery] = useGridField(tab.id, "query", "");
  const [whereText, setWhereText] = useGridField(tab.id, "whereText", "");
  const [embeddingProfileId, setEmbeddingProfileId] = useGridField(tab.id, "embeddingProfileId", "");
  const [rerankerProfileId, setRerankerProfileId] = useGridField(tab.id, "rerankerProfileId", "");
  const [rerankTopN, setRerankTopN] = useGridField(tab.id, "rerankTopN", "");
  const [rerankTemperature, setRerankTemperature] = useGridField(tab.id, "rerankTemperature", "");
  const [rerankTextColumn, setRerankTextColumn] = useGridField(tab.id, "rerankTextColumn", "");
  // Traces: BASED-SEARCH-PARAM-NAMES — candidatePool (was sampleSize: it is an over-fetch pool, not
  // a row sample) and minScore/maxScoreGapFromTop (were floor/delta: direction-aware thresholds, so
  // "min" means "keep the better ones" whichever way the score sorts).
  const [candidatePool, setCandidatePool] = useGridField(tab.id, "candidatePool", DEFAULT_POOL);
  const [keepSize, setKeepSize] = useGridField(tab.id, "keepSize", DEFAULT_KEEP);
  const [minScoreText, setMinScoreText] = useGridField(tab.id, "minScoreText", "");
  const [maxGapText, setMaxGapText] = useGridField(tab.id, "maxGapText", "");
  const [vectorColumn, setVectorColumn] = useGridField(tab.id, "vectorColumn", "");
  const [distanceType, setDistanceType] = useGridField(tab.id, "distanceType", "");
  const [ef, setEf] = useGridField(tab.id, "ef", "");
  const [nprobes, setNprobes] = useGridField(tab.id, "nprobes", "");
  const [searchResult, setSearchResult] = useGridField(tab.id, "searchResult", null);
  const [searchTerms, setSearchTerms] = useGridField(tab.id, "searchTerms", []);
  // Traces: BASED-LANCE-SEARCH-UI — the Data tab leads with rows; the search row opens on demand.
  const [searchOpen, setSearchOpen] = useGridField(tab.id, "searchOpen", false);
  const [modeTouched, setModeTouched] = useGridField(tab.id, "modeTouched", false);
  const queryRef = useRef<HTMLInputElement>(null);
  const [tuningOpen, setTuningOpenState] = useState(() => readTuningOpen());
  const setTuningOpen = (open: boolean) => {
    setTuningOpenState(open);
    writeTuningOpen(open);
  };
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  const embeddingProfiles = useStore((s) => s.embeddingProfiles);
  const rerankerProfiles = useStore((s) => s.rerankerProfiles);

  // Traces: BASED-LANCE-CONN-DEFAULT-PROFILES — seed both pickers from the active connection's
  // defaults, once. `touched` means the user has driven the dropdown (including to "None"), and from
  // then on this panel never re-seeds: an edit to the connection must not stomp the current search.
  // Selected as primitives, never as a fresh object — an unstable selector result re-renders on every
  // unrelated store change.
  const activeConnectionId = useStore((s) => s.activeConnectionId);
  const connections = useStore((s) => s.connections);
  const activeConn = connections.find((c) => c.id === activeConnectionId);
  const defaultEmbeddingId = activeConn?.defaultEmbeddingProfileId ?? "";
  const defaultRerankerId = activeConn?.defaultRerankerProfileId ?? "";
  const [profilesTouched, setProfilesTouched] = useGridField(tab.id, "profilesTouched", false);
  useEffect(() => {
    if (profilesTouched) return;
    setEmbeddingProfileId(embeddingProfiles.some((p) => p.id === defaultEmbeddingId) ? defaultEmbeddingId : "");
    setRerankerProfileId(rerankerProfiles.some((p) => p.id === defaultRerankerId) ? defaultRerankerId : "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profilesTouched, defaultEmbeddingId, defaultRerankerId, embeddingProfiles, rerankerProfiles]);

  // Pending change set (all keyed against the *current* page's original row indexes).
  const [edits, setEdits] = useGridField(tab.id, "edits", {});
  const [newRows, setNewRows] = useGridField(tab.id, "newRows", []);
  const [deleted, setDeleted] = useGridField(tab.id, "deleted", new Set<number>());
  const [selection, setSelection] = useState<GridSelection | undefined>(undefined);

  const [committing, setCommitting] = useState(false);
  const [commitError, setCommitError] = useState<string | null>(null);
  const [review, setReview] = useState<DbCommandPreview[] | null>(null);

  const themeId = useStore((s) => s.theme);
  const overrides = useMemo(() => gridCellOverrides(), [themeId]);
  const fitFnRef = useRef<() => void>(() => {});

  // No search has been run (or its results were cleared) — show the raw browsed page. Once a search
  // result comes back, every result column is isPrimaryKey:false, so hasPk (and therefore editable)
  // is naturally false with no extra gating — search results render read-only for free.
  const hasSearchResult = searchResult !== null;
  const effectivePage = hasSearchResult ? toTablePage(searchResult) : page;
  const hasPk = !!effectivePage?.columns.some((c) => c.isPrimaryKey);
  const canWrite = useStore((s) => s.capabilities?.write ?? true);
  const editable = !hasSearchResult && tab.objectType === "table" && hasPk && canWrite;

  const clearPending = useCallback(() => {
    setEdits({});
    setNewRows([]);
    setDeleted(new Set());
    setSelection(undefined);
    onCellTextChange?.(null);
    setReview(null);
    setCommitError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onCellTextChange]);

  const pendingCount = useMemo(() => gridPendingCount({ edits, newRows, deleted }), [edits, newRows, deleted]);

  /** Structured server-side filters: the followed key and the per-column expressions (empty → undefined). */
  const buildFilters = useCallback(
    (exprs: Record<string, string>, cols: TablePage["columns"] | undefined): TableFilter[] | undefined => {
      if (!cols) return tab.link;
      const out: TableFilter[] = [...(tab.link ?? [])];
      for (const [name, expr] of Object.entries(exprs)) {
        const col = cols.find((c) => c.name === name);
        if (!col) continue;
        const f = parseFilterToTableFilter(name, col.type, expr);
        if (f) out.push(f);
      }
      return out.length > 0 ? out : undefined;
    },
    [tab.link],
  );

  const loadSeq = useRef(0);
  const load = useCallback(
    async (off: number, sortArg?: TableSort | null, filtersArg?: Record<string, string>) => {
      const seq = ++loadSeq.current;
      setLoading(true);
      setLoadError(null);
      const effSort = sortArg === undefined ? sort : sortArg;
      const effExprs = filtersArg === undefined ? filterExprs : filtersArg;
      try {
        const p = await fetchTablePage(
          tab.schema,
          tab.table,
          off,
          pageSize,
          effSort ? [effSort] : undefined,
          buildFilters(effExprs, page?.columns),
          browseWhere || undefined,
        );
        if (seq !== loadSeq.current) return;
        setPage(p);
        setOffset(off);
        setLoadedPageSize(pageSize);
        setLoadedKey(viewKey(browseWhere, effSort, effExprs));
        clearPending();
      } catch (err) {
        if (seq === loadSeq.current) setLoadError(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === loadSeq.current) setLoading(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tab.schema, tab.table, pageSize, clearPending, sort, filterExprs, page?.columns, buildFilters, browseWhere],
  );

  // Effects compare against what the session last loaded, not "first run" refs: a remount (and
  // StrictMode's double run) must reuse the saved page, never refetch over pending edits.
  const gridNow = () => {
    const t = useStore.getState().tabs.find((x) => x.id === tab.id);
    return t?.kind === "table" ? t.grid : undefined;
  };

  // No page yet (new tab, or an agent filter cleared it), or the page size changed: start over at
  // page 1 with sort/filters reset.
  const pageMissing = page == null;
  useEffect(() => {
    const g = gridNow();
    if (g?.page && (g.loadedPageSize === pageSize || gridPendingCount(g) > 0)) return;
    setSort(null);
    setFilterExprs({});
    setHeaderMenu(null);
    setRerankTextColumn("");
    setVectorColumn("");
    void load(0, null, {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.schema, tab.table, pageSize, pageMissing]);

  // Traces: BASED-AGENT-SHOW-RESULTS — where, sort, and filter changes refetch page 1; filter
  // expressions debounce (typed live in the header menu).
  const sortKey = sort ? `${sort.column}:${sort.dir}` : "";
  const filtersKey = JSON.stringify(filterExprs);
  const viewStale = () => {
    const g = gridNow();
    return !!g?.page && gridPendingCount(g) === 0 && g.loadedKey !== viewKey(browseWhere, sort, filterExprs);
  };
  useEffect(() => {
    if (viewStale()) void load(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [browseWhere, sortKey]);
  useEffect(() => {
    if (!viewStale()) return;
    const t = setTimeout(() => void load(0), 450);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filtersKey]);

  // Header interactions are blocked while edits are pending — a reload clears pending state and
  // silently losing edits is unacceptable (BASED-TABLE-FILTER-UI).
  const showGateNotice = useCallback(() => {
    setGateNotice(true);
    setTimeout(() => setGateNotice(false), 3000);
  }, []);

  const display = useMemo<DisplayRef[]>(() => {
    if (!effectivePage) return [];
    const existing: DisplayRef[] = effectivePage.rows.map((_, i) => i).filter((i) => !deleted.has(i)).map((orig) => ({ kind: "existing", orig }));
    const created: DisplayRef[] = newRows.map((_, idx) => ({ kind: "new", idx }));
    return [...existing, ...created];
  }, [effectivePage, newRows, deleted]);

  /** Resolves a display row's current value for one column — committed page value, overridden by a
   *  pending edit, or a new row's in-progress value. Shared by getCellContent and displayRows so
   *  Copy/Export always reflect exactly what's rendered. */
  const valueAt = useCallback(
    (ref: DisplayRef, colIdx: number): WireValue => {
      const meta = effectivePage?.columns[colIdx];
      if (!meta) return null;
      if (ref.kind === "existing") {
        const edit = edits[ref.orig]?.[meta.name];
        return edit !== undefined ? edit : (effectivePage!.rows[ref.orig]?.[colIdx] ?? null);
      }
      return newRows[ref.idx]?.[meta.name] ?? null;
    },
    [effectivePage, edits, newRows],
  );

  /** What's currently rendered — pending edits overlaid, new rows included, deleted rows excluded.
   *  Feeds Copy/CSV/Excel export so they match the grid, not the last-committed page. */
  const displayRows = useMemo<WireValue[][]>(
    () => (effectivePage ? display.map((ref) => effectivePage.columns.map((_, colIdx) => valueAt(ref, colIdx))) : []),
    [display, effectivePage, valueAt],
  );

  // One shared action set feeds both the toolbar buttons and the right-click context menu
  // (BASED-GRID-EXPORT-STANDARD). Columns come from the effective page so search results export too.
  const exportActions = useGridExportActions({
    columns: effectivePage?.columns ?? [],
    getRows: () => displayRows,
    getSlice: () => computeSelectionSlice(selection, effectivePage?.columns.length ?? 0),
  });

  const full: FullExport | undefined = hasSearchResult
    ? undefined
    : {
        source: {
          kind: "table",
          schema: tab.schema,
          table: tab.table,
          sort: sort ? [sort] : undefined,
          filters: buildFilters(filterExprs, page?.columns),
          where: browseWhere || undefined,
        },
        name: tab.table,
      };

  const headerInteractive = orderedBrowse && !hasSearchResult;
  const columns = useMemo<DataGridColumnDef[]>(
    () =>
      (effectivePage?.columns ?? []).map((c, i) => {
        const base = `${c.isPrimaryKey ? `⚿ ${c.name}` : c.name}${vecHeaderSuffix(effectivePage?.rows[0]?.[i])}`;
        if (!headerInteractive) return { id: c.name, title: base };
        const arrow = sort?.column === c.name ? (sort.dir === "asc" ? " ▲" : " ▼") : "";
        const mark = (filterExprs[c.name] ?? "").trim() ? " •" : "";
        return { id: c.name, title: `${base}${mark}${arrow}`, hasMenu: true };
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [effectivePage?.columns, effectivePage?.rows[0], headerInteractive, sort, filterExprs],
  );

  const handleHeaderClicked = useCallback(
    (colIndex: number) => {
      if (!headerInteractive) return;
      const col = effectivePage?.columns[colIndex];
      if (!col) return;
      if (pendingCount > 0) {
        showGateNotice();
        return;
      }
      setSort((prev) => {
        if (prev?.column !== col.name) return { column: col.name, dir: "asc" };
        return prev.dir === "asc" ? { column: col.name, dir: "desc" } : null;
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [headerInteractive, effectivePage?.columns, pendingCount, showGateNotice],
  );

  const handleHeaderMenuClick = useCallback(
    (colIndex: number, bounds: { x: number; y: number; height: number }) => {
      if (!headerInteractive) return;
      if (pendingCount > 0) {
        showGateNotice();
        return;
      }
      setHeaderMenu({ col: colIndex, x: bounds.x, y: bounds.y + bounds.height });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [headerInteractive, pendingCount, showGateNotice],
  );

  const getCellContent = useCallback(
    ([col, row]: Item): GridCell => {
      const ref = display[row];
      const meta = effectivePage?.columns[col];
      if (!ref || !meta) return { kind: GridCellKind.Text, data: "", displayData: "", allowOverlay: false };
      const value = valueAt(ref, col);
      const dirty = ref.kind === "existing" && edits[ref.orig]?.[meta.name] !== undefined;
      const cellEditable = editable || ref.kind === "new";
      const text = value === null ? "" : typeof value === "object" ? cellText(value) : String(value);
      if (hasSearchResult && typeof value === "number" && SCORE_COLUMN.test(meta.name))
        return { kind: GridCellKind.Text, data: text, displayData: formatScore(value), allowOverlay: false, readonly: true, contentAlign: "right" };
      const themeOverride =
        ref.kind === "new" ? overrides.fresh : dirty ? overrides.dirty : value === null ? { textDark: overrides.nullText } : undefined;
      return {
        kind: GridCellKind.Text,
        data: text,
        displayData: value === null ? "NULL" : typeof value === "object" && value.$ === "vec" ? vecValues(value) : text,
        allowOverlay: cellEditable,
        readonly: !cellEditable,
        themeOverride,
      };
    },
    [display, effectivePage, valueAt, edits, editable, overrides, hasSearchResult],
  );

  const scoreMax = useMemo(() => {
    const max = new Map<number, number>();
    if (!searchResult) return max;
    searchResult.columns.forEach((c, i) => {
      if (!SCORE_COLUMN.test(c.name)) return;
      const vals = searchResult.rows.map((r) => r[i]).filter((v): v is number => typeof v === "number");
      if (vals.length) max.set(i, Math.max(...vals.map(Math.abs)));
    });
    return max;
  }, [searchResult]);

  // Traces: BASED-LANCE-SEARCH-SCORE — a bar under each score and a mark under each matched word.
  const drawSearchCell = useCallback<NonNullable<DataEditorProps["drawCell"]>>(
    (args, drawContent) => {
      const { ctx, rect, theme, col, cell } = args;
      const pad = theme.cellHorizontalPadding;
      const max = scoreMax.get(col);
      if (max != null && cell.kind === GridCellKind.Text && max > 0) {
        const v = Math.abs(Number(cell.data));
        ctx.save();
        ctx.fillStyle = theme.accentColor;
        ctx.globalAlpha = 0.45;
        ctx.fillRect(rect.x + pad, rect.y + rect.height - 4, ((rect.width - 2 * pad) * v) / max, 2);
        ctx.restore();
      } else if (searchTerms.length > 0 && cell.kind === GridCellKind.Text && cell.displayData) {
        const line = cell.displayData.split(/\r?\n/, 1)[0]!;
        const ranges = matchRanges(line, searchTerms);
        if (ranges.length) {
          ctx.save();
          ctx.font = `${theme.baseFontStyle} ${theme.fontFamily}`;
          ctx.fillStyle = theme.accentColor;
          ctx.globalAlpha = 0.28;
          const h = (parseFloat(theme.baseFontStyle.replace(/^\D+/, "")) || 12) + 6;
          for (const [a, b] of ranges) {
            const x = rect.x + pad + ctx.measureText(line.slice(0, a)).width;
            if (x > rect.x + rect.width) break;
            const w = Math.min(ctx.measureText(line.slice(a, b)).width, rect.x + rect.width - x);
            ctx.fillRect(x - 1, rect.y + (rect.height - h) / 2, w + 2, h);
          }
          ctx.restore();
        }
      }
      drawContent();
    },
    [scoreMax, searchTerms],
  );

  const onCellEdited = useCallback(
    ([col, row]: Item, newValue: EditableGridCell) => {
      const ref = display[row];
      const meta = effectivePage?.columns[col];
      if (!ref || !meta) return;
      if (newValue.kind !== GridCellKind.Text) return;
      const wire = coerceCell(meta.type, newValue.data);
      if (ref.kind === "existing") {
        setEdits((prev) => ({ ...prev, [ref.orig]: { ...prev[ref.orig], [meta.name]: wire } }));
      } else {
        setNewRows((prev) => prev.map((r, i) => (i === ref.idx ? { ...r, [meta.name]: wire } : r)));
      }
    },
    [display, effectivePage],
  );

  const handleSelectionChange = useCallback(
    (sel: GridSelection) => {
      setSelection(sel);
      const cell = sel.current?.cell;
      onCellTextChange?.(cell ? cellDisplayText(getCellContent(cell)) : null);
    },
    [getCellContent, onCellTextChange],
  );

  const handleCellActivated = useCallback(
    (cell: Item) => onCellActivate?.(cellDisplayText(getCellContent(cell))),
    [getCellContent, onCellActivate],
  );

  // Right-click outside the current selection first selects the clicked cell (standard behavior),
  // then opens the shared context menu at the mouse position (BASED-GRID-CONTEXT-MENU).
  const handleCellContextMenu = useCallback(
    (cell: Item, pos: { x: number; y: number }) => {
      if (!selectionContains(selection, cell)) {
        handleSelectionChange({
          current: { cell, range: { x: cell[0], y: cell[1], width: 1, height: 1 }, rangeStack: [] },
          columns: CompactSelection.empty(),
          rows: CompactSelection.empty(),
        });
      }
      setCtxMenu({ ...pos, cell });
    },
    [selection, handleSelectionChange],
  );

  // Traces: BASED-FK-NAVIGATION
  const [foreignKeys, setForeignKeys] = useState<RelationsForeignKey[]>([]);
  const hasRelations = capabilities?.relations === true && tab.objectType === "table";
  useEffect(() => {
    setForeignKeys([]);
    if (!hasRelations) return;
    let live = true;
    fetchTableRelations(tab.schema, tab.table).then((r) => live && setForeignKeys(r.foreignKeys), () => {});
    return () => {
      live = false;
    };
  }, [hasRelations, activeConnectionId, tab.schema, tab.table]);
  const linksAt = ([col, row]: Item) => {
    const cols = effectivePage?.columns ?? [];
    const ref = display[row];
    if (!ref || !cols[col]) return undefined;
    const values = Object.fromEntries(cols.map((c, i) => [c.name, valueAt(ref, i)]));
    const links = rowLinks(foreignKeys, { schema: tab.schema, table: tab.table, column: cols[col].name }, values);
    return { ...links, open: (link: RowLink) => useStore.getState().openLinkedRows(tab.id, link) };
  };

  const addRow = () => setNewRows((prev) => [...prev, {}]);

  const deleteSelected = () => {
    const rows = selection?.rows?.toArray() ?? [];
    if (rows.length === 0) return;
    const nextDeleted = new Set(deleted);
    const removeNew = new Set<number>();
    for (const r of rows) {
      const ref = display[r];
      if (!ref) continue;
      if (ref.kind === "existing") nextDeleted.add(ref.orig);
      else removeNew.add(ref.idx);
    }
    setDeleted(nextDeleted);
    if (removeNew.size > 0) setNewRows((prev) => prev.filter((_, i) => !removeNew.has(i)));
    setSelection(undefined);
    onCellTextChange?.(null);
  };

  const changeSet = useCallback((): TableChangeSet => {
    const cols = page!.columns;
    const pkCols = cols.filter((c) => c.isPrimaryKey).map((c) => c.name);
    const colIndex = (name: string) => cols.findIndex((c) => c.name === name);
    const keyOf = (orig: number): Record<string, WireValue> =>
      Object.fromEntries(pkCols.map((pk) => [pk, page!.rows[orig]![colIndex(pk)]!]));
    const updates = Object.entries(edits)
      .filter(([i, changed]) => !deleted.has(Number(i)) && Object.keys(changed).length > 0)
      .map(([i, changed]) => ({ key: keyOf(Number(i)), set: changed }));
    const deletes = [...deleted].map((i) => keyOf(i));
    const inserts = newRows.filter((r) => Object.keys(r).length > 0);
    return {
      schema: tab.schema,
      table: tab.table,
      columns: cols.map((c) => ({ name: c.name, isPrimaryKey: c.isPrimaryKey })),
      updates,
      inserts,
      deletes,
    };
  }, [page, edits, deleted, newRows, tab.schema, tab.table]);

  const openReview = async () => {
    try {
      const { commands } = await previewTableEdit(changeSet());
      setReview(commands);
    } catch (err) {
      setCommitError(err instanceof Error ? err.message : String(err));
    }
  };

  const commit = async () => {
    setCommitting(true);
    setCommitError(null);
    try {
      const res = await commitTableEdit(changeSet());
      if (res.error) {
        setCommitError(res.error); // rolled back — keep the pending edits so the grid still shows pre-commit state
      } else {
        await load(offset); // refresh from the DB; clears pending
      }
    } catch (err) {
      setCommitError(err instanceof Error ? err.message : String(err));
    } finally {
      setCommitting(false);
    }
  };

  const rangeLabel = page && page.rows.length > 0 ? `${offset + 1}–${offset + page.rows.length}` : page ? "No rows" : "";
  // Traces: BASED-LANCE-SEARCH-UI — a full result says it hit the Keep limit, not that only that many rows match.
  const keepLimit = Number(keepSize) || Number(DEFAULT_KEEP);
  const searchCapped = !!searchResult && searchResult.rows.length >= keepLimit;
  const searchRangeLabel = searchResult ? `${plural(searchResult.rows.length, "row")}${searchCapped ? ` (top ${keepLimit})` : ""}` : "";

  // Reranking only makes sense over an embedding-scored candidate set; the score thresholds trim
  // that score, and pool/keep tune the reranker's candidate pool — each is meaningless without its
  // prerequisite.
  const hasEmbedding = searchMode !== "text" && !!embeddingProfileId;
  const hasReranker = hasEmbedding && !!rerankerProfileId;

  // Traces: BASED-LANCE-VECTOR-COLUMN — a table with two embeddings is otherwise only reachable via
  // whichever column LanceDB happens to pick, so the picker appears exactly when that's ambiguous.
  const vectorColumnOptions = useMemo(
    () => (page?.columns ?? []).filter((c) => c.isVector).map((c) => c.name),
    [page?.columns],
  );

  // Traces: BASED-LANCE-SEARCH-UI — offer only the modes this table can run. Unknown (indexes not
  // loaded, no page yet) leaves a mode on; the server error still explains a miss.
  const needsTextIndex = capabilities?.textSearchNeedsIndex === true;
  const engineModes = capabilities?.searchModes;
  const modes = engineModes ? SEARCH_MODES.filter((m) => engineModes.includes(m.id)) : SEARCH_MODES;
  const hasFts = engineModes?.includes("text") === false
    ? false
    : needsTextIndex
    ? tab.indexes == null ? null : tab.indexes.some((i) => /INVERTED|FTS/i.test(i.typeDesc))
    : page ? page.columns.some((c) => !c.isVector && /text|char|tsvector/i.test(c.type)) : null;
  const vectorIndexes = tab.indexes?.filter((i) => i.distanceType).map((i) => i.typeDesc) ?? [];
  const hasHnsw = vectorIndexes.some((t) => /HNSW/i.test(t));
  const hasIvf = vectorIndexes.some((t) => /IVF/i.test(t));
  const hasVectorColumn = page ? vectorColumnOptions.length > 0 : null;
  const modeBlock = (m: SearchMode): string | null => {
    if ((m === "text" || m === "hybrid") && hasFts === false) return needsTextIndex ? "Needs a full-text index on a text column" : "Needs a text column";
    if ((m === "vector" || m === "hybrid") && hasVectorColumn === false) return "Needs a vector column";
    return null;
  };
  const currentBlocked = modeBlock(searchMode) !== null;
  const anyModeRuns = SEARCH_MODES.some((m) => modeBlock(m.id) === null);
  useEffect(() => {
    if (!currentBlocked) return;
    const first = SEARCH_MODES.find((m) => modeBlock(m.id) === null);
    if (first) setSearchMode(first.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentBlocked, hasFts, hasVectorColumn]);
  // Until the user picks a mode, open on one that can run right now (BASED-LANCE-SEARCH-DEFAULT).
  const openingMode = defaultSearchMode({ hasFts, hasVectorColumn, hasEmbeddingProfile: !!embeddingProfileId });
  useEffect(() => {
    if (!modeTouched && openingMode && openingMode !== searchMode) setSearchMode(openingMode);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modeTouched, openingMode]);
  const needsProfile = searchMode !== "text" && !embeddingProfileId && !currentBlocked;
  const currentMode = SEARCH_MODES.find((m) => m.id === searchMode) ?? SEARCH_MODES[0]!;
  const searchAvailable = searchCapable && anyModeRuns;
  const openSearch = () => {
    setSearchOpen(true);
    requestAnimationFrame(() => queryRef.current?.focus());
  };
  const closeSearch = () => {
    setSearchResult(null);
    setSearchError(null);
    setSearchOpen(false);
  };
  const embeddingSelectRef = useRef<HTMLSelectElement>(null);
  const chooseProfile = () => {
    if (embeddingProfiles.length === 0) {
      useStore.getState().openSettings("search");
      return;
    }
    setTuningOpen(true);
    requestAnimationFrame(() => embeddingSelectRef.current?.focus());
  };

  // Candidate "document text" columns for the reranker — the table's string columns (from the
  // browsed page, which always has the base schema; search results add score columns).
  const rerankColumnOptions = useMemo(
    () => (page?.columns ?? []).filter((c) => !c.isVector && /utf8|string|text|char/i.test(c.type)).map((c) => c.name),
    [page?.columns],
  );

  // Collapsed Tuning shows each non-default setting as a chip; ✕ puts that one setting back.
  const profileName = (list: Array<{ id: string; name: string }>, id: string) => list.find((x) => x.id === id)?.name ?? "none";
  const tuningChips: Array<{ key: string; name: string; label: string; reset: () => void }> = [];
  if (whereText.trim()) tuningChips.push({ key: "where", name: "where", label: `where ${whereText.trim()}`, reset: () => setWhereText("") });
  if (searchMode !== "text" && embeddingProfileId !== defaultEmbeddingId)
    tuningChips.push({
      key: "embedding",
      name: "embedding",
      label: `embedding ${profileName(embeddingProfiles, embeddingProfileId)}`,
      reset: () => setEmbeddingProfileId(defaultEmbeddingId),
    });
  if (hasEmbedding && vectorColumn) tuningChips.push({ key: "vcol", name: "vector column", label: `vector ${vectorColumn}`, reset: () => setVectorColumn("") });
  if (hasEmbedding && distanceType) tuningChips.push({ key: "metric", name: "distance", label: `distance ${distanceType}`, reset: () => setDistanceType("") });
  if (hasEmbedding && ef.trim()) tuningChips.push({ key: "ef", name: "HNSW candidates", label: `HNSW candidates ${ef.trim()}`, reset: () => setEf("") });
  if (hasEmbedding && nprobes.trim()) tuningChips.push({ key: "probes", name: "IVF probes", label: `IVF probes ${nprobes.trim()}`, reset: () => setNprobes("") });
  if (hasEmbedding && minScoreText.trim()) tuningChips.push({ key: "min", name: "min score", label: `min score ${minScoreText.trim()}`, reset: () => setMinScoreText("") });
  if (hasEmbedding && maxGapText.trim()) tuningChips.push({ key: "gap", name: "max gap", label: `max gap ${maxGapText.trim()}`, reset: () => setMaxGapText("") });
  if (hasEmbedding && rerankerProfileId !== defaultRerankerId)
    tuningChips.push({
      key: "reranker",
      name: "reranker",
      label: `reranker ${profileName(rerankerProfiles, rerankerProfileId)}`,
      reset: () => setRerankerProfileId(defaultRerankerId),
    });
  if (hasReranker && rerankTextColumn) tuningChips.push({ key: "rcol", name: "rerank column", label: `rerank ${rerankTextColumn}`, reset: () => setRerankTextColumn("") });
  if (hasReranker && rerankTopN.trim()) tuningChips.push({ key: "topn", name: "top n", label: `top n ${rerankTopN.trim()}`, reset: () => setRerankTopN("") });
  if (hasReranker && rerankTemperature.trim())
    tuningChips.push({ key: "temp", name: "temperature", label: `temperature ${rerankTemperature.trim()}`, reset: () => setRerankTemperature("") });
  if (hasReranker && candidatePool !== DEFAULT_POOL) tuningChips.push({ key: "pool", name: "pool", label: `pool ${candidatePool}`, reset: () => setCandidatePool(DEFAULT_POOL) });
  if (keepSize !== DEFAULT_KEEP) tuningChips.push({ key: "keep", name: "keep", label: `keep ${keepSize}`, reset: () => setKeepSize(DEFAULT_KEEP) });

  async function runSearch() {
    clearPending();
    setSearching(true);
    setSearchError(null);
    setSelection(undefined);
    onCellTextChange?.(null);
    try {
      const res = await searchTable({
        schema: tab.schema || undefined,
        table: tab.table,
        mode: searchMode,
        query: query.trim() || undefined,
        where: whereText.trim() || undefined,
        vectorColumn: hasEmbedding && vectorColumn ? vectorColumn : undefined,
        distanceType: hasEmbedding && distanceType ? distanceType : undefined,
        ef: hasEmbedding ? numOrUndef(ef) : undefined,
        nprobes: hasEmbedding ? numOrUndef(nprobes) : undefined,
        // Core caps Keep at the pool, so without a reranker the pool grows to fit Keep.
        candidatePool: hasReranker ? numOrUndef(candidatePool) : Math.max(Number(DEFAULT_POOL), numOrUndef(keepSize) ?? 0),
        keepSize: numOrUndef(keepSize),
        embeddingProfileId: hasEmbedding ? embeddingProfileId : undefined,
        rerankerProfileId: hasEmbedding && rerankerProfileId ? rerankerProfileId : undefined,
        rerankerOptions:
          hasReranker && (rerankTopN.trim() || rerankTemperature.trim())
            ? { topN: numOrUndef(rerankTopN), temperature: numOrUndef(rerankTemperature) }
            : undefined,
        rerankTextColumn: hasReranker && rerankTextColumn ? rerankTextColumn : undefined,
        minScore: hasEmbedding ? numOrUndef(minScoreText) : undefined,
        maxScoreGapFromTop: hasEmbedding ? numOrUndef(maxGapText) : undefined,
      });
      setSearchResult(res);
      setSearchTerms(searchMode === "vector" ? [] : queryTerms(query));
    } catch (err) {
      setSearchError(err instanceof Error ? err.message : String(err));
      setSearchResult(null);
    } finally {
      setSearching(false);
    }
  }

  return (
    <div
      className="h-full min-h-0 min-w-0 flex flex-col bg-ink-900"
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f" && searchAvailable) {
          e.preventDefault();
          openSearch();
        }
      }}
    >
      <div className="flex flex-col border-b border-line-soft shrink-0">
        {/* Traces: BASED-LANCE-SEARCH-UI — one primary row (mode, query, Run) that always fits;
            everything that tunes the search sits behind the Tuning disclosure. */}
        {searchAvailable && (searchOpen || hasSearchResult) && (
          <div className={`flex flex-col text-[length:var(--fs-base)]${!hasSearchResult ? " border-b border-line-soft" : ""}`}>
            <div className="flex flex-wrap items-center gap-1.5 px-3 py-1.5">
              <MenuButton
                className="shrink-0 flex items-center gap-1 px-2 h-[26px] rounded border border-brass-soft/60 bg-brass/10 text-brass hover:bg-brass/20"
                title={`Search mode: ${currentMode.label}`}
                label={`Search mode: ${currentMode.short}`}
                items={modes.map((m) => {
                  const blocked = modeBlock(m.id);
                  return {
                    label: m.short,
                    icon: m.id === searchMode ? "✓" : <m.icon />,
                    hint: blocked ?? m.label.split(" — ")[1],
                    disabled: blocked !== null,
                    run: () => {
                      setModeTouched(true);
                      setSearchMode(m.id);
                    },
                  };
                })}
              >
                <currentMode.icon />
                {currentMode.short}
                <span className="text-[length:var(--fs-xs)]">▾</span>
              </MenuButton>
              <input
                ref={queryRef}
                className="flex-1 basis-48 min-w-[8rem] px-2 py-1 rounded border border-line bg-ink-950 text-paper placeholder:text-muted"
                aria-label="Search query"
                placeholder={searchMode === "vector" ? "Meaning to search for…" : "Keywords…"}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void runSearch();
                  else if (e.key === "Escape") {
                    e.preventDefault();
                    closeSearch();
                  }
                }}
              />
              {needsProfile ? (
                <button
                  className="shrink-0 whitespace-nowrap px-2 py-1 rounded border border-brass-soft/60 text-brass hover:bg-brass/10"
                  title={`${currentMode.short} search needs an embedding profile`}
                  onClick={chooseProfile}
                >
                  {embeddingProfiles.length === 0 ? "Add embedding profile" : "Choose embedding profile"}
                </button>
              ) : (
                <RunButton disabled={searching || !query.trim()} onClick={() => void runSearch()}>
                  {searching ? "Searching…" : "Run"}
                </RunButton>
              )}
              {searchResult && (
                <span
                  className="shrink-0 text-muted font-mono"
                  title={searchCapped ? "The search returns at most this many rows; change Keep under Tuning" : undefined}
                >
                  {searchRangeLabel}
                </span>
              )}
              <button
                className="shrink-0 flex items-center gap-1 px-2 py-1 rounded border border-line text-muted hover:text-paper"
                aria-expanded={tuningOpen}
                onClick={() => setTuningOpen(!tuningOpen)}
              >
                Tuning{!tuningOpen && tuningChips.length > 0 ? ` (${tuningChips.length})` : ""}
                <span className={`text-[length:var(--fs-xs)] transition-transform ${tuningOpen ? "rotate-180" : ""}`}>▾</span>
              </button>
              <IconButton
                size="bar"
                title="Help: search modes and Tuning"
                aria-label="Help: search modes and Tuning"
                className="text-muted hover:text-paper"
                onClick={() => openDocsTab("search")}
              >
                ?
              </IconButton>
              <IconButton
                size="bar"
                title="Close search and clear results (Esc)"
                aria-label="Close search"
                className="text-muted hover:text-paper"
                onClick={closeSearch}
              >
                ✕
              </IconButton>
            </div>

            {!tuningOpen && tuningChips.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 px-3 pb-1.5">
                {tuningChips.map((c) => (
                  <span key={c.key} className="inline-flex items-center gap-0.5 rounded-full border border-brass/50 pl-2 text-[length:var(--fs-sm)] text-brass">
                    <span className="max-w-[18rem] truncate">{c.label}</span>
                    <IconButton size="sm" title={`Reset ${c.name}`} aria-label={`Reset ${c.name}`} className="h-5 w-5 text-brass hover:text-paper" onClick={c.reset}>
                      ✕
                    </IconButton>
                  </span>
                ))}
              </div>
            )}

            {tuningOpen && (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 pb-2">
                <label className={tuneLabel}>
                  <span className="text-muted">Where</span>
                  <input
                    className={`${tuneField} w-56`}
                    placeholder={wherePlaceholder(tab.columns)}
                    value={whereText}
                    onChange={(e) => setWhereText(e.target.value)}
                    title="Filter applied before the search, written as an SQL condition"
                  />
                </label>
                <label className={tuneLabel}>
                  <span className="text-muted">Keep</span>
                  <input className={`${tuneField} w-14`} value={keepSize} onChange={(e) => setKeepSize(e.target.value)} title="How many results the search returns" />
                </label>
                {searchMode !== "text" && (
                  <label className={tuneLabel}>
                    <span className="text-muted">Embedding</span>
                    <select
                      ref={embeddingSelectRef}
                      className={`${tuneField} pr-7 max-w-[12rem]`}
                      value={embeddingProfileId}
                      onChange={(e) => {
                        setProfilesTouched(true);
                        setEmbeddingProfileId(e.target.value);
                      }}
                      title="Embedding profile (seeded from this connection's default)"
                    >
                      <option value="">None</option>
                      {embeddingProfiles.map((pr) => (
                        <option key={pr.id} value={pr.id}>
                          {pr.name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {hasEmbedding && vectorColumnOptions.length > 1 && (
                  <label className={tuneLabel}>
                    <span className="text-muted">Vector column</span>
                    <select
                      className={`${tuneField} pr-7 max-w-[10rem]`}
                      value={vectorColumn}
                      onChange={(e) => setVectorColumn(e.target.value)}
                      title="Which vector column to search — this table has more than one embedding"
                    >
                      <option value="">Auto</option>
                      {vectorColumnOptions.map((name) => (
                        <option key={name} value={name}>
                          {name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {hasEmbedding && (
                  <label className={tuneLabel}>
                    <span className="text-muted">Distance</span>
                    <select
                      className={`${tuneField} pr-7`}
                      value={distanceType}
                      onChange={(e) => setDistanceType(e.target.value as typeof distanceType)}
                      title="How to measure closeness. Auto uses the vector index's own measure; another one does not use the index"
                    >
                      <option value="">Auto</option>
                      <option value="cosine">Cosine</option>
                      <option value="l2">L2</option>
                      <option value="dot">Dot</option>
                    </select>
                  </label>
                )}
                {hasEmbedding && hasHnsw && (
                  <label className={tuneLabel}>
                    <span className="text-muted">HNSW candidates</span>
                    <input className={`${tuneField} w-14`} value={ef} onChange={(e) => setEf(e.target.value)} title="How many candidates the HNSW index looks at (ef). More finds better matches but is slower" />
                  </label>
                )}
                {hasEmbedding && hasIvf && (
                  <label className={tuneLabel}>
                    <span className="text-muted">IVF probes</span>
                    <input className={`${tuneField} w-14`} value={nprobes} onChange={(e) => setNprobes(e.target.value)} title="How many partitions of the IVF index to search (nprobes). More finds better matches but is slower" />
                  </label>
                )}
                {hasEmbedding && (
                  <>
                    <label className={tuneLabel}>
                      <span className="text-muted">Min score</span>
                      <input
                        className={`${tuneField} w-16`}
                        value={minScoreText}
                        onChange={(e) => setMinScoreText(e.target.value)}
                        title="Drop results scoring worse than this. Direction-aware: an upper bound on _distance, a lower bound on relevance/rerank scores"
                      />
                    </label>
                    <label className={tuneLabel}>
                      <span className="text-muted">Max gap</span>
                      <input
                        className={`${tuneField} w-16`}
                        value={maxGapText}
                        onChange={(e) => setMaxGapText(e.target.value)}
                        title="Drop results trailing the top result's score by more than this"
                      />
                    </label>
                    <label className={tuneLabel}>
                      <span className="text-muted">Reranker</span>
                      <select
                        className={`${tuneField} pr-7 max-w-[12rem]`}
                        value={rerankerProfileId}
                        onChange={(e) => {
                          setProfilesTouched(true);
                          setRerankerProfileId(e.target.value);
                        }}
                        title="Reranker profile (seeded from this connection's default)"
                      >
                        <option value="">None</option>
                        {rerankerProfiles.map((pr) => (
                          <option key={pr.id} value={pr.id}>
                            {pr.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  </>
                )}
                {hasReranker && (
                  <>
                    <label className={tuneLabel}>
                      <span className="text-muted">Rerank column</span>
                      <select
                        className={`${tuneField} pr-7 max-w-[10rem]`}
                        value={rerankTextColumn}
                        onChange={(e) => setRerankTextColumn(e.target.value)}
                        title="Column sent to the reranker as document text — auto prefers a content-named or longest text column"
                      >
                        <option value="">Auto</option>
                        {rerankColumnOptions.map((name) => (
                          <option key={name} value={name}>
                            {name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className={tuneLabel}>
                      <span className="text-muted">Top n</span>
                      <input className={`${tuneField} w-14`} value={rerankTopN} onChange={(e) => setRerankTopN(e.target.value)} title="Rerank top_n" />
                    </label>
                    <label className={tuneLabel}>
                      <span className="text-muted">Temperature</span>
                      <input
                        className={`${tuneField} w-14`}
                        value={rerankTemperature}
                        onChange={(e) => setRerankTemperature(e.target.value)}
                        title="Rerank temperature"
                      />
                    </label>
                    <label className={tuneLabel}>
                      <span className="text-muted">Pool</span>
                      <input
                        className={`${tuneField} w-14`}
                        value={candidatePool}
                        onChange={(e) => setCandidatePool(e.target.value)}
                        title="Candidate pool — how many candidates to over-fetch before reranking and thresholding"
                      />
                    </label>
                  </>
                )}
              </div>
            )}
          </div>
        )}

        {!hasSearchResult && (
          <div className="@container">
          <div className="flex flex-wrap items-center gap-1.5 px-3 py-1.5 text-[length:var(--fs-base)]">
            <button
              className="px-2 py-1 rounded border border-line text-muted hover:text-paper disabled:opacity-35"
              disabled={loading || offset === 0 || pendingCount > 0}
              onClick={() => void load(Math.max(0, offset - pageSize))}
              title={pendingCount > 0 ? "Commit or discard pending changes first" : "Previous page"}
            >
              ‹ Prev
            </button>
            <button
              className="px-2 py-1 rounded border border-line text-muted hover:text-paper disabled:opacity-35"
              disabled={loading || !page || page.rows.length < pageSize || pendingCount > 0}
              onClick={() => void load(offset + pageSize)}
              title={pendingCount > 0 ? "Commit or discard pending changes first" : "Next page"}
            >
              Next ›
            </button>
            <span className="text-faint font-mono">
              {rangeLabel}
              {!tab.link && tab.rowCount != null && page && page.rows.length > 0 && ` of ${tab.rowCount.toLocaleString()}`}
            </span>
            {/* Traces: BASED-LANCE-SCAN, BASED-AGENT-SHOW-RESULTS — the browse predicate is visible
                and clearable, so a filtered grid never silently looks like the whole table. */}
            {tab.link && (
              <button
                className="rounded-full border border-brass px-2 py-px text-[length:var(--fs-xs)] text-brass hover:bg-brass/10 font-mono max-w-[24rem] truncate"
                title={`Only the linked rows: ${describeLink(tab.link)} — click to show all rows`}
                onClick={() => (pendingCount > 0 ? showGateNotice() : useStore.getState().clearTableLink(tab.id))}
              >
                {describeLink(tab.link)} · clear
              </button>
            )}
            {browseWhere && (
              <button
                className="rounded-full border border-brass px-2 py-px text-[length:var(--fs-xs)] text-brass hover:bg-brass/10 font-mono max-w-[24rem] truncate"
                title={`Filtered by: ${browseWhere} — click to clear`}
                onClick={() => {
                  if (pendingCount > 0) {
                    showGateNotice();
                    return;
                  }
                  setBrowseWhere("");
                }}
              >
                where {browseWhere} · clear
              </button>
            )}
            {Object.values(filterExprs).some((f) => f.trim()) && (
              <button
                className="rounded-full border border-brass px-2 py-px text-[length:var(--fs-xs)] text-brass hover:bg-brass/10"
                title="Server-side filters are active — click to clear"
                onClick={() => {
                  if (pendingCount > 0) {
                    showGateNotice();
                    return;
                  }
                  setFilterExprs({});
                }}
              >
                filtered · clear
              </button>
            )}
            {gateNotice && (
              <span className="text-[length:var(--fs-sm)] text-brass">Commit or discard {pendingCount} pending changes first</span>
            )}
            {searchCapable && !searchOpen && !hasSearchResult && (
              <button
                type="button"
                className="shrink-0 w-56 flex items-center justify-between gap-2 px-2 py-1 rounded border border-line bg-ink-950 text-muted hover:border-brass-soft cursor-text disabled:opacity-50 disabled:cursor-not-allowed"
                disabled={!anyModeRuns}
                aria-keyshortcuts="Control+F"
                title={anyModeRuns ? `Search this table (${accel("F")})` : `Search needs a vector column or a ${needsTextIndex ? "full-text index" : "text column"}`}
                onClick={openSearch}
              >
                <span>{anyModeRuns ? "Search rows…" : needsTextIndex ? "No search index" : "Nothing to search"}</span>
                {anyModeRuns && <span className="text-[length:var(--fs-xs)] text-faint font-mono">{accel("F")}</span>}
              </button>
            )}

            <div className="w-px h-4 bg-line mx-1" />

            {editable ? (
              <>
                <IconButton title="Add row" aria-label="Add row" className="text-lg text-muted hover:text-paper" onClick={addRow}>
                  +
                </IconButton>
                <button
                  className="px-2 py-1 rounded border border-line text-muted hover:text-paper"
                  title="Import rows from a CSV file"
                  onClick={() => setImportOpen(true)}
                >
                  Import CSV
                </button>
                <IconButton
                  title="Delete row"
                  aria-label="Delete row"
                  className="text-muted hover:text-err"
                  disabled={(selection?.rows?.length ?? 0) === 0}
                  onClick={deleteSelected}
                >
                  <TrashIcon />
                </IconButton>
              </>
            ) : (
              // The status bar already badges a read-only connection; only table-level reasons show here.
              canWrite && (
                <span className="text-[length:var(--fs-sm)] text-faint italic">
                  {tab.objectType === "view" ? "Views are read-only." : "No primary key — read-only. Add a PK to edit."}
                </span>
              )
            )}

            <div className="flex-1" />

            {page && <GridToolbarActions actions={exportActions} full={full} onFitColumns={() => fitFnRef.current()} />}

            {editable && pendingCount > 0 && <span className="text-brass font-mono text-[length:var(--fs-sm)]">{pendingCount} pending</span>}
            {editable && (
              <>
                <button
                  className="px-2 py-1 rounded border border-line text-muted hover:text-paper disabled:opacity-35"
                  disabled={pendingCount === 0}
                  onClick={() => void openReview()}
                >
                  Review SQL
                </button>
                <button
                  className="px-2.5 py-1 rounded border border-ok/40 text-ok hover:bg-ok/10 disabled:opacity-35"
                  disabled={pendingCount === 0 || committing}
                  onClick={() => void commit()}
                >
                  {committing ? "Committing…" : "Commit"}
                </button>
                <button
                  className="px-2 py-1 rounded border border-line text-muted hover:text-paper disabled:opacity-35"
                  disabled={pendingCount === 0 || committing}
                  onClick={clearPending}
                >
                  Discard
                </button>
              </>
            )}
          </div>
          </div>
        )}
      </div>

      {commitError && <ErrorBox message={commitError} className="mx-3 mt-2" />}

      {review && (
        <div className="mx-3 mt-2 border border-line rounded bg-ink-950 text-[length:var(--fs-sm)] font-mono max-h-48 overflow-auto">
          <div className="flex items-center justify-between px-3 py-1.5 border-b border-line-soft sticky top-0 bg-ink-950">
            <span className="ledger-label">Review SQL — {review.length} command(s), parameterized</span>
            <IconButton size="sm" title="Close" aria-label="Close review" className="text-muted hover:text-paper" onClick={() => setReview(null)}>
              ✕
            </IconButton>
          </div>
          <div className="p-3 space-y-2">
            {review.length === 0 && <div className="text-faint">No commands.</div>}
            {review.map((cmd, i) => (
              <div key={i}>
                <div className="text-paper-dim whitespace-pre-wrap">{cmd.sql}</div>
                {cmd.params.length > 0 && (
                  <div className="text-faint">
                    {cmd.params.map((p) => `@${p.name} = ${p.value === null ? "NULL" : JSON.stringify(p.value)}`).join("  ·  ")}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="flex-1 min-h-0 mt-2">
        {searching && <div className="px-5 py-3 text-muted pulse-soft text-[length:var(--fs-base)]">Searching…</div>}
        {!searching && !hasSearchResult && loading && (
          <div className="px-5 py-3 text-muted pulse-soft text-[length:var(--fs-base)]">Loading rows…</div>
        )}
        {!searching && !hasSearchResult && loadError && <ErrorBox message={loadError} className="mx-3" />}
        {!searching && !hasSearchResult && searchError && <ErrorBox message={searchError} className="mx-3 mb-2" />}
        {effectivePage && !(searching || (!hasSearchResult && (loading || loadError))) && (
          <DataGrid
            columns={columns}
            rowCount={display.length}
            getCellContent={getCellContent}
            drawCell={hasSearchResult ? drawSearchCell : undefined}
            dataVersion={`${hasSearchResult ? "search" : "browse"}:${offset}:${Object.keys(edits).length}:${newRows.length}:${deleted.size}:${searchResult?.rows.length ?? 0}`}
            onCellEdited={editable || newRows.length > 0 ? onCellEdited : undefined}
            rowMarkers="both"
            rowSelectionMode="multi"
            gridSelection={selection}
            onGridSelectionChange={handleSelectionChange}
            onFitColumns={(fn) => {
              fitFnRef.current = fn;
            }}
            onCellActivated={handleCellActivated}
            onHeaderClicked={headerInteractive ? handleHeaderClicked : undefined}
            onHeaderMenuClick={headerInteractive ? handleHeaderMenuClick : undefined}
            onCellContextMenu={handleCellContextMenu}
            onHeaderContextMenu={headerInteractive ? handleHeaderMenuClick : undefined}
          />
        )}
      </div>
      {ctxMenu && <GridContextMenu x={ctxMenu.x} y={ctxMenu.y} actions={exportActions} links={linksAt(ctxMenu.cell)} onClose={() => setCtxMenu(null)} />}
      {importOpen && page && (
        <ImportCsvDialog
          schema={tab.schema}
          table={tab.table}
          columns={page.columns}
          onClose={() => setImportOpen(false)}
          onImported={() => void load(0)}
        />
      )}
      {headerMenu && effectivePage && (
        <GridColumnMenu
          columnName={effectivePage.columns[headerMenu.col]?.name ?? ""}
          x={headerMenu.x}
          y={headerMenu.y}
          sortDir={sort?.column === effectivePage.columns[headerMenu.col]?.name ? sort.dir : null}
          filter={filterExprs[effectivePage.columns[headerMenu.col]?.name ?? ""] ?? ""}
          onSort={(dir) => {
            const name = effectivePage.columns[headerMenu.col]?.name;
            if (!name) return;
            setSort(dir ? { column: name, dir } : null);
          }}
          onFilterChange={(expr) => {
            const name = effectivePage.columns[headerMenu.col]?.name;
            if (!name) return;
            setFilterExprs((prev) => ({ ...prev, [name]: expr }));
          }}
          onClose={() => setHeaderMenu(null)}
        />
      )}
    </div>
  );
}
