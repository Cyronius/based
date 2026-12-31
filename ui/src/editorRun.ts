// Traces: BASED-RUN-SCOPE, BASED-SQL-FORMAT
// Decides what text a run sends: the selection when there is one, else the whole buffer (F5 /
// toolbar Run) or the statement at the cursor (Ctrl+Enter). Editors register here so the global
// key handler and the toolbar can read the selection of an editor that does not have focus.
import type * as monaco from "monaco-editor";
import { useStore } from "./store";
import { statementAt } from "@based/sql";
import { activeDialect } from "./lib/engineProfile";

const editors = new Map<string, monaco.editor.IStandaloneCodeEditor>();

export function registerEditor(tabId: string, editor: monaco.editor.IStandaloneCodeEditor): () => void {
  editors.set(tabId, editor);
  return () => {
    if (editors.get(tabId) === editor) editors.delete(tabId);
  };
}

const FLASH_MS = 700;

function flash(editor: monaco.editor.IStandaloneCodeEditor, range: monaco.IRange): void {
  const deco = editor.createDecorationsCollection([{ range, options: { className: "run-flash", isWholeLine: false } }]);
  setTimeout(() => deco.clear(), FLASH_MS);
}

/** What "Save query" starts with: the selection of the active query tab, else its whole text. */
export function textForSaving(): string {
  const { tabs, activeTabId } = useStore.getState();
  const tab = tabs.find((t) => t.id === activeTabId);
  if (tab?.kind !== "query") return "";
  const editor = editors.get(tab.id);
  const selection = editor?.getSelection();
  return (selection && !selection.isEmpty() && editor?.getModel()?.getValueInRange(selection)) || tab.content;
}

/** Lays out the queries that the selection touches, or all of them. One undo step takes it back. */
export async function formatFromEditor(tabId: string): Promise<void> {
  const editor = editors.get(tabId);
  const model = editor?.getModel();
  if (!editor || !model) return;
  const { applyEdits, formatSql, moveOffset } = await import("@based/sql/format");
  const selection = editor.getSelection();
  const text = model.getValue();
  const offsets = selection ? [selection.getStartPosition(), selection.getEndPosition()].map((p) => model.getOffsetAt(p)) : [0, 0];
  const range = selection && !selection.isEmpty() ? { start: offsets[0]!, end: offsets[1]! } : undefined;
  const { edits, skipped } = formatSql(text, activeDialect(useStore.getState()), { tabSize: model.getOptions().tabSize, range });
  if (edits.length > 0) {
    const after = applyEdits(text, edits);
    editor.pushUndoStop();
    editor.executeEdits(
      "format",
      edits.map((e) => {
        const [from, to] = [model.getPositionAt(e.start), model.getPositionAt(e.end)];
        return { range: { startLineNumber: from.lineNumber, startColumn: from.column, endLineNumber: to.lineNumber, endColumn: to.column }, text: e.text };
      }),
    );
    editor.pushUndoStop();
    const [start, end] = offsets.map((o) => model.getPositionAt(moveOffset(text, after, o)));
    editor.setSelection({ startLineNumber: start!.lineNumber, startColumn: start!.column, endLineNumber: end!.lineNumber, endColumn: end!.column });
    editor.revealPositionInCenterIfOutsideViewport(end!);
  }
  if (skipped.length > 0) {
    const lines = `${skipped.length === 1 ? "line" : "lines"} ${skipped.slice(0, 5).join(", ")}${skipped.length > 5 ? ", …" : ""}`;
    useStore.getState().addOutput(tabId, `Format left ${skipped.length === 1 ? "1 query" : `${skipped.length} queries`} as written, because it cannot read ${skipped.length === 1 ? "it" : "them"}: ${lines}.`);
  }
  editor.focus();
}

export function runFromEditor(tabId: string, scope: "all" | "statement", opts: { estimate?: boolean } = {}): void {
  const store = useStore.getState();
  const editor = editors.get(tabId);
  const model = editor?.getModel();
  if (!editor || !model) {
    void store.runQuery(tabId, opts);
    return;
  }
  // A run is the end of typing; an open completion list would sit over the SQL that ran.
  editor.trigger("run", "hideSuggestWidget", null);
  const selection = editor.getSelection();
  if (selection && !selection.isEmpty()) {
    const sql = model.getValueInRange(selection);
    if (!sql.trim()) return;
    flash(editor, selection);
    void store.runQuery(tabId, { sql, startLine: selection.startLineNumber, ...opts });
    return;
  }
  if (scope === "statement") {
    const text = model.getValue();
    const position = editor.getPosition();
    const span = position ? statementAt(text, model.getOffsetAt(position), activeDialect(store)) : null;
    if (span && text.slice(span.start, span.end).trim() !== text.trim()) {
      const start = model.getPositionAt(span.start);
      const end = model.getPositionAt(span.end);
      flash(editor, { startLineNumber: start.lineNumber, startColumn: start.column, endLineNumber: end.lineNumber, endColumn: end.column });
      void store.runQuery(tabId, { sql: text.slice(span.start, span.end), startLine: start.lineNumber, ...opts });
      return;
    }
  }
  void store.runQuery(tabId, opts);
}
