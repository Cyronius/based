import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Panel, PanelGroup, PanelResizeHandle, type ImperativePanelGroupHandle, type ImperativePanelHandle } from "react-resizable-panels";
import type { QueryTabState } from "../store";
import { useStore } from "../store";
import { editorTextHeight } from "../editorModels";
import { EditorPane } from "./EditorPane";
import { ResultsPane } from "./ResultsPane";
import { OutputPane } from "./OutputPane";
import { BottomTabPanel, type BottomTab } from "./BottomTabPanel";
import { CellView } from "./CellView";
import { ChevronUpIcon } from "./icons";
import { accel, cancelLabel, formatLabel } from "../platform";
import { formatFromEditor, runFromEditor } from "../editorRun";
import { FetchSizeInput } from "./FetchSizeInput";
import { RunButton } from "./RunButton";
import { MenuButton } from "./MenuButton";

const fileBtn =
  "shrink-0 whitespace-nowrap px-2.5 py-1 text-[length:var(--fs-base)] rounded border border-line text-muted hover:text-paper hover:border-brass-soft/60";

type BottomTabId = "output" | "cell";

function readFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function writeFlag(key: string): void {
  try {
    localStorage.setItem(key, "1");
  } catch {
    // a lost flag only means the editor may auto-fit once more
  }
}

const ROWS_AFFECTED = /^\(\d+ rows? affected\)$/;

function outputWorthShowing(tab: QueryTabState): boolean {
  return tab.output.some(
    (l) => l.kind === "error" || (l.kind === "message" && (!ROWS_AFFECTED.test(l.text) || tab.resultSets.length === 0)),
  );
}

// Traces: BASED-TAB-TRANSACTION
function TransactionControls({ tab }: { tab: QueryTabState }) {
  const supported = useStore((s) => s.capabilities?.transactions ?? false);
  const setMode = useStore((s) => s.setTransactionMode);
  const end = useStore((s) => s.endTransaction);
  if (!supported) return null;
  const { mode, open } = tab.transaction;
  const manual = mode === "manual";
  return (
    <>
      <button
        className={`${fileBtn} ${manual ? "border-brass/50 text-brass" : ""} disabled:opacity-35`}
        aria-pressed={!manual}
        disabled={open || tab.running}
        title={
          open
            ? "Commit or roll back before you change this"
            : manual
              ? "Changes wait for Commit. Click to commit each statement automatically."
              : "Each statement commits by itself. Click to hold changes until you commit."
        }
        onClick={() => void setMode(tab.id, manual ? "auto" : "manual")}
      >
        {manual ? "Manual commit" : "Auto-commit"}
      </button>
      {(manual || open) && (
        <>
          <button className={`${fileBtn} disabled:opacity-35`} disabled={!open || tab.running} onClick={() => void end(tab.id, "commit")}>
            Commit
          </button>
          <button className={`${fileBtn} disabled:opacity-35`} disabled={!open || tab.running} onClick={() => void end(tab.id, "rollback")}>
            Roll back
          </button>
        </>
      )}
      {open && (
        <span role="status" className="shrink-0 whitespace-nowrap text-[length:var(--fs-sm)] text-brass @max-3xl:sr-only">
          Transaction open
        </span>
      )}
    </>
  );
}

export function QueryTabView({ tab }: { tab: QueryTabState }) {
  const cancelQuery = useStore((s) => s.cancelQuery);
  const saveTab = useStore((s) => s.saveTab);
  const openSqlFile = useStore((s) => s.openSqlFile);
  const status = useStore((s) => s.status);
  const outputRef = useRef<ImperativePanelHandle>(null);
  const resultsRef = useRef<ImperativePanelHandle>(null);
  const groupRef = useRef<ImperativePanelGroupHandle>(null);
  const [resultsMin, setResultsMin] = useState(false);
  const [bottomMin, setBottomMin] = useState(false);

  // Traces: BASED-UI-OUTPUT — closed by default; it opens itself only when the run said something Results cannot.
  const [openTabs, setOpenTabs] = useState<Set<BottomTabId>>(() => new Set(outputWorthShowing(tab) ? ["output"] : []));
  const [activeBottomTab, setActiveBottomTab] = useState<BottomTabId>("output");
  const [cellText, setCellText] = useState<string | null>(null);

  // autoSaveId can restore a collapsed (0-size) layout on remount without firing onCollapse — sync
  // the restore-bar state from the real panel state once.
  useLayoutEffect(() => {
    setResultsMin(resultsRef.current?.isCollapsed() ?? false);
    setBottomMin(outputRef.current?.isCollapsed() ?? false);
    if (openTabs.size === 0) setSizes(null, 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Panel.collapse()/expand() redistribute the freed space among siblings, which can silently
  // re-expand the other collapsed panel — set the whole layout explicitly instead.
  const setSizes = (results: number | null, bottom: number | null) => {
    const layout = groupRef.current?.getLayout();
    if (!layout || layout.length !== 3) return;
    const r = results ?? layout[1]!;
    const b = bottom ?? layout[2]!;
    groupRef.current!.setLayout([100 - r - b, r, b]);
  };
  const collapseResults = () => setSizes(0, null);
  const expandResults = () => setSizes(30, null);
  const collapseBottom = () => setSizes(null, 0);
  const expandBottom = () => setSizes(null, 15);

  // Running a query with results minimized is almost never intended — restore them.
  useEffect(() => {
    if (tab.running) expandResults();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.running]);

  // Traces: BASED-UI-TABS — after a run with results, the editor fits its text until the user drags the split.
  const manualKey = `based:splitManual:${tab.id}`;
  const groupBoxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (tab.running || tab.resultSets.length === 0 || readFlag(manualKey)) return;
    const text = editorTextHeight(tab.id);
    const box = groupBoxRef.current?.clientHeight;
    const layout = groupRef.current?.getLayout();
    if (!text || !box || layout?.length !== 3) return;
    const editor = Math.min(45, ((Math.max(text.content, 6 * text.line) + 8) / box) * 100);
    groupRef.current!.setLayout([editor, 100 - editor - layout[2]!, layout[2]!]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.running]);

  useEffect(() => {
    if (!openTabs.has("output") && outputWorthShowing(tab)) {
      setOpenTabs(new Set(openTabs).add("output"));
      setActiveBottomTab("output");
      expandBottom();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.output.length]);

  const toggleOutput = () => {
    if (openTabs.has("output")) {
      closeBottomTab("output");
      return;
    }
    setOpenTabs(new Set(openTabs).add("output"));
    setActiveBottomTab("output");
    expandBottom();
  };

  const openCellTab = (text: string) => {
    setCellText(text);
    if (!openTabs.has("cell")) setOpenTabs(new Set(openTabs).add("cell"));
    setActiveBottomTab("cell");
    expandBottom();
  };

  const closeBottomTab = (id: BottomTabId) => {
    const next = new Set(openTabs);
    next.delete(id);
    setOpenTabs(next);
    if (next.size === 0) {
      collapseBottom();
    } else if (activeBottomTab === id) {
      setActiveBottomTab([...next][0]!);
    }
  };

  const bottomTabs: BottomTab[] = [];
  if (openTabs.has("output")) bottomTabs.push({ id: "output", label: "Output", content: <OutputPane tab={tab} /> });
  if (openTabs.has("cell")) bottomTabs.push({ id: "cell", label: "Cell", content: <CellView text={cellText} /> });

  const canRun = status === "connected" && !tab.running && tab.content.trim().length > 0;

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="@container border-b border-line-soft shrink-0">
      <div className="flex items-center gap-1.5 px-2 py-1 min-w-0">
        {tab.running ? (
          <button
            className="shrink-0 whitespace-nowrap px-2.5 py-1 text-[length:var(--fs-base)] rounded border border-err/50 text-err hover:bg-err/10"
            title={`Cancel (${cancelLabel})`}
            onClick={() => void cancelQuery(tab.id)}
          >
            ■ Cancel
          </button>
        ) : (
          <RunButton
            title={`Run selection or all (F5) · statement at cursor (${accel("Enter")})`}
            disabled={!canRun}
            onClick={() => runFromEditor(tab.id, "all")}
          />
        )}
        <FetchSizeInput />
        <TransactionControls tab={tab} />
        <button
          className={`${fileBtn} @max-2xl:hidden`}
          title={`Open a .sql file (${accel("O")})`}
          onClick={() => void openSqlFile()}
        >
          Open…
        </button>
        <button
          className={`${fileBtn} @max-2xl:hidden`}
          title={`Save to .sql (${accel("S")})`}
          onClick={() => void saveTab(tab.id)}
        >
          Save{tab.dirty ? " •" : ""}
        </button>
        <button
          className={`${fileBtn} @max-2xl:hidden`}
          title={`Save to a new .sql file (${accel("Shift+S")})`}
          onClick={() => void saveTab(tab.id, { as: true })}
        >
          Save As…
        </button>
        <button
          className={`${fileBtn} disabled:opacity-35 @max-2xl:hidden`}
          title={`Format the selection or the whole tab (${formatLabel})`}
          disabled={!tab.content.trim()}
          onClick={() => void formatFromEditor(tab.id)}
        >
          Format
        </button>
        <span className="hidden @max-2xl:contents">
          <MenuButton
            className="grid place-items-center shrink-0 h-7 w-7 rounded text-muted hover:text-paper hover:bg-ink-800/70"
            title="More file actions"
            label="More file actions"
            items={[
              { label: `Open… (${accel("O")})`, run: () => void openSqlFile() },
              { label: `Save${tab.dirty ? " •" : ""} (${accel("S")})`, run: () => void saveTab(tab.id) },
              { label: `Save As… (${accel("Shift+S")})`, run: () => void saveTab(tab.id, { as: true }) },
              { label: `Format (${formatLabel})`, run: () => void formatFromEditor(tab.id) },
            ]}
          >
            ⋯
          </MenuButton>
        </span>
        {tab.filePath && <span className="min-w-0 text-[length:var(--fs-sm)] text-faint font-mono truncate @max-2xl:hidden">{tab.filePath}</span>}
        <div className="flex-1" />
        <button
          className={`shrink-0 inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-[length:var(--fs-sm)] ${
            openTabs.has("output") ? "bg-ink-800 text-paper" : "text-muted hover:text-paper"
          }`}
          aria-pressed={openTabs.has("output")}
          title="Show the Output panel"
          onClick={toggleOutput}
        >
          Output
          {!openTabs.has("output") && tab.output.length > 0 && (
            <span className="font-mono text-faint" aria-label={`${tab.output.length} messages`}>
              {tab.output.length}
            </span>
          )}
        </button>
      </div>
      </div>

      <div ref={groupBoxRef} className="flex-1 min-h-0 flex flex-col">
      <PanelGroup ref={groupRef} direction="vertical" className="flex-1 min-h-0" autoSaveId={`panes:${tab.id}`}>
        <Panel defaultSize={45} minSize={12}>
          <EditorPane tabId={tab.id} initialContent={tab.content} />
        </Panel>
        <PanelResizeHandle className="pane-handle" onDragging={(d) => d && writeFlag(manualKey)} />
        <Panel
          ref={resultsRef}
          defaultSize={40}
          minSize={10}
          collapsible
          collapsedSize={0}
          onCollapse={() => setResultsMin(true)}
          onExpand={() => setResultsMin(false)}
        >
          <ResultsPane tab={tab} onCellTextChange={setCellText} onCellActivate={openCellTab} onMinimize={collapseResults} />
        </Panel>
        <PanelResizeHandle className="pane-handle" />
        <Panel
          ref={outputRef}
          defaultSize={15}
          minSize={6}
          collapsible
          collapsedSize={0}
          onCollapse={() => setBottomMin(true)}
          onExpand={() => setBottomMin(false)}
        >
          <BottomTabPanel
            tabs={bottomTabs}
            activeId={activeBottomTab}
            onActivate={(id) => setActiveBottomTab(id as BottomTabId)}
            onClose={(id) => closeBottomTab(id as BottomTabId)}
            onMinimize={collapseBottom}
          />
        </Panel>
      </PanelGroup>
      </div>

      {(resultsMin || (bottomMin && bottomTabs.length > 0)) && (
        <div className="h-6 shrink-0 flex items-stretch border-t border-line-soft bg-ink-950">
          {resultsMin && (
            <button
              className="flex items-center gap-1.5 px-2.5 border-r border-line-soft text-[length:var(--fs-sm)] text-muted hover:text-paper hover:bg-ink-900/50"
              title="Restore results"
              onClick={expandResults}
            >
              Results <ChevronUpIcon />
            </button>
          )}
          {bottomMin && bottomTabs.length > 0 && (
            <button
              className="flex items-center gap-1.5 px-2.5 border-r border-line-soft text-[length:var(--fs-sm)] text-muted hover:text-paper hover:bg-ink-900/50"
              title="Restore output panel"
              onClick={expandBottom}
            >
              {bottomTabs.map((t) => t.label).join(" · ")} <ChevronUpIcon />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
