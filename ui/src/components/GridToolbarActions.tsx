// Traces: BASED-GRID-EXPORT-STANDARD
// The standard grid export/copy action set — Copy / Copy as Markdown / Save as CSV / Open in
// Excel — shared by the SQL results toolbar (ResultsPane), the Data tab toolbar (TableDataGrid),
// and the embeddings Selection grid. useGridExportActions holds the behavior; GridToolbarActions
// renders the toolbar buttons and GridContextMenu renders the same actions on right-click, both
// from the SAME hook instance so notices surface in one place.
import { useState } from "react";
import { api, type FullExportFormat, type FullExportRequest } from "../api/client";
import type { WireValue } from "../api/types";
import { selectionMarkdown, selectionTsv, sliceRows, type SelectionSlice } from "../gridSelectionText";
import { IconButton } from "./IconButton";
import { CopyIcon } from "./icons";
import { MenuButton, type MenuAction } from "./MenuButton";
import { useStore } from "../store";

export interface GridExportActions {
  notice: string | null;
  /** Selection (or whole view) as tab-separated text — Excel-pasteable. */
  copy: () => Promise<void>;
  /** Selection (or whole view) as a markdown table (BASED-GRID-COPY-MD). */
  copyMarkdown: () => Promise<void>;
  /** File export via /api/export. scope "view" = the whole current view (toolbar behavior);
   *  "selection" = the current selection, falling back to the whole view (context menu). */
  exportFile: (format: "csv" | "xlsx", opts?: { openAfter?: boolean; scope?: "view" | "selection" }) => Promise<void>;
}

export function useGridExportActions({
  columns,
  getRows,
  getSlice,
}: {
  columns: { name: string }[];
  /** Getter (not a snapshot) so export always reads the CURRENT view — sorted/filtered results,
   *  pending-edit overlays — WYSIWYG (BASED-GRID-SORT). */
  getRows: () => WireValue[][];
  /** Getter for the current selection slice (whole-view slice when nothing is selected). */
  getSlice: () => SelectionSlice;
}): GridExportActions {
  const [notice, setNotice] = useState<string | null>(null);

  const flash = (text: string, ms = 1500) => {
    setNotice(text);
    setTimeout(() => setNotice(null), ms);
  };

  return {
    notice,
    copy: async () => {
      await navigator.clipboard.writeText(selectionTsv(getSlice(), columns, getRows()));
      flash("Copied");
    },
    copyMarkdown: async () => {
      await navigator.clipboard.writeText(selectionMarkdown(getSlice(), columns, getRows()));
      flash("Copied markdown");
    },
    exportFile: async (format, opts) => {
      setNotice(opts?.openAfter ? "Opening…" : "Exporting…");
      try {
        const data =
          opts?.scope === "selection" ? sliceRows(getSlice(), columns, getRows()) : { columns, rows: getRows() };
        const res = await api<{ path: string | null }>("/api/export", {
          method: "POST",
          body: JSON.stringify({ format, ...data, openAfter: opts?.openAfter ?? false }),
        });
        setNotice(res.path ? (opts?.openAfter ? "Opened in Excel" : `Saved ${res.path.split(/[\\/]/).pop()}`) : null);
      } catch (err) {
        setNotice(err instanceof Error ? err.message : String(err));
      }
      setTimeout(() => setNotice(null), 4000);
    },
  };
}

/** One height for every toolbar control, equal to the natural height of the `py-1` fs-md text
 *  buttons that share these toolbars (Review SQL / Commit / Discard): 1.5 line-height × fs-md
 *  content + 8px padding + 2px border. Keeps all controls flush at any --font-scale. */
const controlH = "h-[calc(var(--fs-md)*1.5_+_10px)]";
const btn = `inline-flex items-center ${controlH} px-2 text-[length:var(--fs-sm)] rounded border border-line text-muted hover:text-paper hover:border-brass-soft/60 disabled:opacity-35`;

export function MarkdownIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2">
      <rect x="1.5" y="3.5" width="13" height="9" rx="1.5" />
      <path d="M3.5 10.5V5.5l2 2.5 2-2.5v5" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M11.25 5.5v4.5M9.5 8.5l1.75 2 1.75-2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function CsvIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2">
      <path d="M4 2.5h5l3 3v8H4z" strokeLinejoin="round" />
      <path d="M9 2.5v3h3" strokeLinejoin="round" />
      <line x1="6" y1="8.5" x2="10" y2="8.5" />
      <line x1="6" y1="10.75" x2="10" y2="10.75" />
    </svg>
  );
}

export function ExcelIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2">
      <rect x="2.5" y="2.5" width="11" height="11" rx="1" />
      <line x1="2.5" y1="6.25" x2="13.5" y2="6.25" />
      <line x1="2.5" y1="10" x2="13.5" y2="10" />
      <line x1="8" y1="2.5" x2="8" y2="13.5" />
    </svg>
  );
}

/** What "All rows to …" reads again, or a sentence that says why it cannot. */
export type FullExport = FullExportRequest | string;

const FULL_FORMATS: Array<{ format: FullExportFormat; label: string; icon?: React.ReactNode }> = [
  { format: "csv", label: "All rows to CSV…", icon: <CsvIcon /> },
  { format: "xlsx", label: "All rows to Excel…", icon: <ExcelIcon /> },
  { format: "json", label: "All rows to JSON…" },
  { format: "jsonl", label: "All rows to JSON Lines…" },
  { format: "sql", label: "All rows to SQL INSERT…" },
];

// Traces: BASED-EXPORT-FULL
function fullExportItems(full: FullExport | undefined): MenuAction[] {
  if (full === undefined) return [];
  if (typeof full === "string") return [{ label: "All rows to a file", hint: full, disabled: true, separatorBefore: true, run: () => {} }];
  return FULL_FORMATS.map(({ format, label, icon }, i) => ({
    label,
    icon,
    separatorBefore: i === 0,
    run: () => void useStore.getState().startFullExport(full, format),
  }));
}

// Traces: BASED-UI-NARROW-LAYOUT — under 40rem of toolbar the set folds into one menu so the row never wraps.
export function GridToolbarActions({ actions, full, onFitColumns }: { actions: GridExportActions; full?: FullExport; onFitColumns: () => void }) {
  const files: MenuAction[] = [
    { label: "Save as CSV", hint: full && "The rows in the grid", icon: <CsvIcon />, run: () => void actions.exportFile("csv"), separatorBefore: true },
    { label: "Open in Excel", hint: full && "The rows in the grid", icon: <ExcelIcon />, run: () => void actions.exportFile("xlsx", { openAfter: true }) },
    ...fullExportItems(full),
  ];
  return (
    <>
      {actions.notice && <span className="text-[length:var(--fs-sm)] text-brass mr-1">{actions.notice}</span>}
      <MenuButton
        className={`${btn} shrink-0 justify-center w-[calc(var(--fs-md)*1.5_+_10px)] px-0 @min-[40rem]:hidden`}
        title="Fit columns, copy, or export"
        label="More actions"
        items={[
          { label: "Fit columns", run: onFitColumns },
          { label: "Copy", icon: <CopyIcon />, run: () => void actions.copy(), separatorBefore: true },
          { label: "Copy as Markdown", icon: <MarkdownIcon />, run: () => void actions.copyMarkdown() },
          ...files,
        ]}
      >
        ⋯
      </MenuButton>
      <span className="contents @max-[40rem]:hidden">
      <button className={`${btn} whitespace-nowrap shrink-0`} title="Reset column widths to fit their content" onClick={onFitColumns}>
        Fit columns
      </button>
      <IconButton
        size="bar"
        className="text-muted hover:text-brass hover:border-brass-soft/60"
        title="Copy selection (or all) to clipboard"
        aria-label="Copy"
        onClick={() => void actions.copy()}
      >
        <CopyIcon />
      </IconButton>
      <MenuButton
        className={`${btn} whitespace-nowrap shrink-0`}
        title="Copy as markdown, or save to a file"
        items={[
          { label: "Copy as Markdown", icon: <MarkdownIcon />, run: () => void actions.copyMarkdown() },
          ...files,
        ]}
      >
        Export ▾
      </MenuButton>
      </span>
    </>
  );
}
