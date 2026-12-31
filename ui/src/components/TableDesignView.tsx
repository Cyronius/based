// Traces: BASED-TABLE-DESIGN
import { useEffect, useState, type ReactNode } from "react";
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels";
import { api, fetchDesignSql } from "../api/client";
import type { DesignColumn, DesignForeignKey, DesignIndex, TableColumn, TableDesign } from "../api/types";
import { designChanged, newColumn, newForeignKey, newIndex, removeColumn, TYPE_SUGGESTIONS } from "../lib/tableDesign";
import { useStore, type DesignTabState } from "../store";
import { IconButton } from "./IconButton";
import { TrashIcon } from "./icons";

const field = "px-2 py-1 rounded border border-line bg-ink-950 text-paper text-[length:var(--fs-base)] focus:outline-none focus:border-brass-soft placeholder:text-faint disabled:opacity-50";
const button = "px-3 py-1 rounded border border-line text-paper-dim hover:bg-ink-800 text-[length:var(--fs-base)] disabled:opacity-35 disabled:hover:bg-transparent";
const ACTIONS = ["NO_ACTION", "CASCADE", "SET_NULL", "SET_DEFAULT", "RESTRICT"];

function Section({ label, add, addLabel, children }: { label: string; add?: () => void; addLabel?: string; children: ReactNode }) {
  return (
    <section className="mx-5 mb-5">
      <div className="flex items-center gap-1 mb-1.5">
        <h2 className="ledger-label">{label}</h2>
        {add && (
          <IconButton size="sm" title={addLabel} aria-label={addLabel} className="text-faint hover:text-brass" onClick={add}>
            +
          </IconButton>
        )}
      </div>
      {children}
    </section>
  );
}

function Remove({ label, onClick, disabled }: { label: string; onClick: () => void; disabled?: boolean }) {
  return (
    <IconButton size="sm" title={label} aria-label={label} disabled={disabled} className="text-faint hover:text-err" onClick={onClick}>
      <TrashIcon />
    </IconButton>
  );
}

function ColumnRow({ d, c, engine, edit }: { d: TableDesign; c: DesignColumn; engine: string; edit: (d: TableDesign) => void }) {
  const set = (patch: Partial<DesignColumn>) => edit({ ...d, columns: d.columns.map((x) => (x.id === c.id ? { ...x, ...patch } : x)) });
  const keyAt = d.primaryKey.indexOf(c.id);
  const label = c.name || "new column";
  // SQL Server can set the auto number only when it creates the column.
  const identityLocked = engine === "mssql" && c.was != null;
  return (
    <tr>
      <td className="pr-2 py-1">
        <input className={`${field} font-mono w-52`} aria-label={`Name of ${label}`} value={c.name} placeholder="column name" autoFocus={c.was == null && c.name === ""} onChange={(e) => set({ name: e.target.value })} />
      </td>
      <td className="pr-2 py-1">
        <input className={`${field} font-mono w-48`} aria-label={`Type of ${label}`} list="design-types" value={c.type} disabled={!!c.computed} onChange={(e) => set({ type: e.target.value })} />
      </td>
      <td className="px-2 py-1 text-center">
        <input type="checkbox" aria-label={`${label} allows NULL`} checked={c.nullable && keyAt < 0} disabled={!!c.computed || keyAt >= 0} onChange={(e) => set({ nullable: e.target.checked })} />
      </td>
      <td className="px-2 py-1 text-center whitespace-nowrap">
        <input
          type="checkbox"
          aria-label={`${label} is in the primary key`}
          checked={keyAt >= 0}
          onChange={(e) => edit({ ...d, primaryKey: e.target.checked ? [...d.primaryKey, c.id] : d.primaryKey.filter((k) => k !== c.id) })}
        />
        {d.primaryKey.length > 1 && <span className="inline-block w-3 ml-1 text-[length:var(--fs-xs)] text-faint font-mono">{keyAt >= 0 ? keyAt + 1 : ""}</span>}
      </td>
      <td className="px-2 py-1 text-center">
        <input
          type="checkbox"
          aria-label={`${label} is an auto number`}
          title={identityLocked ? "SQL Server cannot change this on an existing column" : undefined}
          checked={c.identity}
          disabled={!!c.computed || identityLocked}
          onChange={(e) => set(e.target.checked ? { identity: true, nullable: false, default: "" } : { identity: false })}
        />
      </td>
      <td className="pr-2 py-1">
        {c.computed ? (
          <span className="block w-64 truncate px-2 font-mono text-faint" title={c.computed}>
            {c.computed}
          </span>
        ) : (
          <input className={`${field} font-mono w-64`} aria-label={`Default of ${label}`} value={c.default} disabled={c.identity} placeholder={c.identity ? "" : "SQL expression"} onChange={(e) => set({ default: e.target.value })} />
        )}
      </td>
      <td className="py-1">
        <Remove label={`Remove ${label}`} disabled={d.columns.length === 1} onClick={() => edit(removeColumn(d, c.id))} />
      </td>
    </tr>
  );
}

function ColumnSelect({ d, value, label, onChange }: { d: TableDesign; value: string; label: string; onChange: (id: string) => void }) {
  return (
    <select className={`${field} font-mono`} aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">column…</option>
      {d.columns.map((c) => (
        <option key={c.id} value={c.id}>
          {c.name || "(no name)"}
        </option>
      ))}
    </select>
  );
}

function IndexRow({ d, i, edit }: { d: TableDesign; i: DesignIndex; edit: (d: TableDesign) => void }) {
  const set = (patch: Partial<DesignIndex>) => edit({ ...d, indexes: d.indexes.map((x) => (x.id === i.id ? { ...x, ...patch } : x)) });
  return (
    <div className="flex flex-wrap items-center gap-2 py-1">
      {i.locked ? (
        <>
          <span className="font-mono text-paper-dim">{i.name}</span>
          <span className="min-w-0 max-w-2xl truncate font-mono text-faint" title={i.locked}>
            {i.locked}
          </span>
        </>
      ) : (
        <>
          <input className={`${field} font-mono w-52`} aria-label="Index name" value={i.name} onChange={(e) => set({ name: e.target.value })} />
          <label className="flex items-center gap-1.5 text-muted">
            <input type="checkbox" checked={i.unique} onChange={(e) => set({ unique: e.target.checked })} />
            Unique
          </label>
          {i.columns.map((c, n) => (
            <span key={c.column} className="flex items-center rounded border border-line bg-ink-950 pl-2 font-mono text-paper-dim">
              {d.columns.find((x) => x.id === c.column)?.name || "(no name)"}
              <button
                className="ml-2 px-1.5 py-1 text-[length:var(--fs-sm)] text-muted hover:text-brass"
                title="Change the sort order"
                onClick={() => set({ columns: i.columns.map((x, m) => (m === n ? { ...x, descending: !x.descending } : x)) })}
              >
                {c.descending ? "desc" : "asc"}
              </button>
              <IconButton size="sm" title="Remove from index" aria-label="Remove from index" className="text-faint hover:text-err" onClick={() => set({ columns: i.columns.filter((_, m) => m !== n) })}>
                ✕
              </IconButton>
            </span>
          ))}
          <select className={field} aria-label={`Add a column to ${i.name}`} value="" onChange={(e) => e.target.value && set({ columns: [...i.columns, { column: e.target.value, descending: false }] })}>
            <option value="">add column…</option>
            {d.columns
              .filter((c) => !i.columns.some((x) => x.column === c.id))
              .map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name || "(no name)"}
                </option>
              ))}
          </select>
        </>
      )}
      <Remove label={`Remove index ${i.name}`} onClick={() => edit({ ...d, indexes: d.indexes.filter((x) => x.id !== i.id) })} />
    </div>
  );
}

const tableKey = (schema: string, name: string) => JSON.stringify([schema, name]);

function ForeignKeyRow({ d, k, edit }: { d: TableDesign; k: DesignForeignKey; edit: (d: TableDesign) => void }) {
  const objects = useStore((s) => s.objects);
  const [refs, setRefs] = useState<string[]>([]);
  const set = (patch: Partial<DesignForeignKey>) => edit({ ...d, foreignKeys: d.foreignKeys.map((x) => (x.id === k.id ? { ...x, ...patch } : x)) });
  const own = k.refSchema === d.schema && k.refTable === d.name;
  const isNew = d.columns.every((c) => c.was == null);

  useEffect(() => {
    if (!k.refTable || (own && isNew)) return;
    let live = true;
    api<TableColumn[]>(`/api/session/columns?schema=${encodeURIComponent(k.refSchema)}&table=${encodeURIComponent(k.refTable)}`)
      .then((columns) => live && setRefs(columns.map((c) => c.name)))
      .catch(() => live && setRefs([]));
    return () => {
      live = false;
    };
  }, [k.refSchema, k.refTable, own, isNew]);

  const tables = objects.filter((o) => o.type === "table").map((o) => ({ schema: o.schema, name: o.name }));
  for (const t of [{ schema: k.refSchema, name: k.refTable }, { schema: d.schema, name: d.name }]) {
    if (t.name && !tables.some((x) => x.schema === t.schema && x.name === t.name)) tables.unshift(t);
  }
  const options = own && isNew ? d.columns.map((c) => c.name).filter(Boolean) : refs;
  const pair = (n: number, patch: { column?: string; ref?: string }) =>
    set({
      columns: k.columns.map((c, m) => (m === n ? (patch.column ?? c) : c)),
      refColumns: k.columns.map((_, m) => (m === n ? (patch.ref ?? k.refColumns[m] ?? "") : (k.refColumns[m] ?? ""))),
    });
  const action = (event: "onDelete" | "onUpdate", label: string) => (
    <label className="flex items-center gap-1.5 text-muted">
      {label}
      <select className={field} value={k[event]} onChange={(e) => set({ [event]: e.target.value })}>
        {ACTIONS.map((a) => (
          <option key={a} value={a}>
            {a.replaceAll("_", " ").toLowerCase()}
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <div className="flex flex-wrap items-center gap-2 py-1">
      <input className={`${field} font-mono w-52`} aria-label="Foreign key name" value={k.name} placeholder="(no name)" onChange={(e) => set({ name: e.target.value })} />
      <select
        className={`${field} font-mono max-w-64`}
        aria-label="Referenced table"
        value={k.refTable ? tableKey(k.refSchema, k.refTable) : ""}
        onChange={(e) => {
          const [refSchema, refTable] = e.target.value ? (JSON.parse(e.target.value) as [string, string]) : ["", ""];
          setRefs([]);
          set({ refSchema, refTable, refColumns: k.columns.map(() => "") });
        }}
      >
        <option value="">table…</option>
        {tables.map((t) => (
          <option key={tableKey(t.schema, t.name)} value={tableKey(t.schema, t.name)}>
            {t.schema ? `${t.schema}.${t.name}` : t.name}
          </option>
        ))}
      </select>
      {k.columns.map((c, n) => (
        <span key={n} className="flex items-center gap-1">
          <ColumnSelect d={d} value={c} label="Column" onChange={(column) => pair(n, { column })} />
          <span className="text-faint">→</span>
          <select className={`${field} font-mono`} aria-label="Referenced column" value={k.refColumns[n] ?? ""} onChange={(e) => pair(n, { ref: e.target.value })}>
            <option value="">{k.refColumns.length === 0 ? "primary key" : "column…"}</option>
            {[...new Set([...options, ...k.refColumns.filter(Boolean)])].map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
          {k.columns.length > 1 && (
            <IconButton
              size="sm"
              title="Remove this pair"
              aria-label="Remove this pair"
              className="text-faint hover:text-err"
              onClick={() => set({ columns: k.columns.filter((_, m) => m !== n), refColumns: k.refColumns.filter((_, m) => m !== n) })}
            >
              ✕
            </IconButton>
          )}
        </span>
      ))}
      <IconButton size="sm" title="Add a column pair" aria-label="Add a column pair" className="text-faint hover:text-brass" onClick={() => set({ columns: [...k.columns, ""], refColumns: [...k.columns.map((_, m) => k.refColumns[m] ?? ""), ""] })}>
        +
      </IconButton>
      {action("onDelete", "On delete")}
      {action("onUpdate", "On update")}
      <Remove label={`Remove foreign key ${k.name}`} onClick={() => edit({ ...d, foreignKeys: d.foreignKeys.filter((x) => x.id !== k.id) })} />
    </div>
  );
}

export function TableDesignView({ tab }: { tab: DesignTabState }) {
  const engine = useStore((s) => s.capabilities?.engine ?? "");
  const schemas = useStore((s) => s.schemas);
  const editDesign = useStore((s) => s.editDesign);
  const reloadDesign = useStore((s) => s.reloadDesign);
  const scriptDesign = useStore((s) => s.scriptDesign);
  const [script, setScript] = useState<{ sql: string; problem: string | null; of: TableDesign | null }>({ sql: "", problem: null, of: null });
  const [busy, setBusy] = useState(false);
  const { before, after } = tab;
  const changed = designChanged(tab);

  useEffect(() => {
    if (!after) return;
    let live = true;
    const timer = setTimeout(() => {
      fetchDesignSql(before, after)
        .then((r) => live && setScript({ ...r, of: after }))
        .catch((err: Error) => live && setScript({ sql: "", problem: err.message, of: after }));
    }, 200);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [before, after]);

  if (!after) {
    return (
      <div className="flex-1 bg-ink-900 px-5 pt-4">
        {tab.error ? (
          <div role="alert" className="max-w-2xl rounded border border-err/30 bg-err/10 px-4 py-3 text-paper">
            {tab.error}
            <button className={`${button} block mt-3`} onClick={() => void reloadDesign(tab.id)}>
              Try again
            </button>
          </div>
        ) : (
          <div className="text-muted pulse-soft">Loading table…</div>
        )}
      </div>
    );
  }

  const edit = (d: TableDesign) => editDesign(tab.id, d);
  const ready = script.of === after && !!script.sql && !busy;
  const send = async (run: boolean) => {
    setBusy(true);
    await scriptDesign(tab.id, run);
    setBusy(false);
  };

  return (
    <PanelGroup direction="vertical" className="flex-1 min-h-0 bg-ink-900" autoSaveId="table-design">
      <Panel minSize={25} defaultSize={68} className="flex flex-col">
        <div className="flex-1 min-h-0 overflow-auto pt-4">
          <div className="mx-5 mb-5 flex items-end gap-2">
            {after.schema !== "" && (
              <label className="block">
                <span className="ledger-label block mb-1">Schema</span>
                <select className={field} value={after.schema} disabled={before != null} onChange={(e) => edit({ ...after, schema: e.target.value })}>
                  {[...new Set([after.schema, ...schemas])].map((s) => (
                    <option key={s}>{s}</option>
                  ))}
                </select>
              </label>
            )}
            <label className="block">
              <span className="ledger-label block mb-1">Table name</span>
              <input className={`${field} font-mono w-72`} value={after.name} autoFocus={before == null} onChange={(e) => edit({ ...after, name: e.target.value })} />
            </label>
            {before && (
              <button className={button} disabled={!changed} onClick={() => void reloadDesign(tab.id)}>
                Discard changes
              </button>
            )}
          </div>

          <Section label="Columns" addLabel="Add column" add={() => edit({ ...after, columns: [...after.columns, newColumn(engine)] })}>
            <datalist id="design-types">
              {(TYPE_SUGGESTIONS[engine] ?? []).map((t) => (
                <option key={t} value={t} />
              ))}
            </datalist>
            <table className="text-[length:var(--fs-base)]">
              <thead>
                <tr className="text-left">
                  {["Name", "Type", "Null", "Key", "Auto number", "Default", ""].map((h, n) => (
                    <th key={h} className={`ledger-label font-semibold pb-1 whitespace-nowrap ${n > 1 && n < 5 ? "px-2 text-center" : "pr-2"}`}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {after.columns.map((c) => (
                  <ColumnRow key={c.id} d={after} c={c} engine={engine} edit={edit} />
                ))}
              </tbody>
            </table>
          </Section>

          <Section label="Indexes" addLabel="Add index" add={() => edit({ ...after, indexes: [...after.indexes, newIndex(after.name, after.indexes.length)] })}>
            {after.indexes.map((i) => (
              <IndexRow key={i.id} d={after} i={i} edit={edit} />
            ))}
          </Section>

          <Section label="Foreign keys" addLabel="Add foreign key" add={() => edit({ ...after, foreignKeys: [...after.foreignKeys, newForeignKey(after.name, after.schema, after.foreignKeys.map((k) => k.name))] })}>
            {after.foreignKeys.map((k) => (
              <ForeignKeyRow key={k.id} d={after} k={k} edit={edit} />
            ))}
          </Section>

          {(after.notes?.length ?? 0) > 0 && (
            <Section label="Other rules, which stay as they are">
              {after.notes!.map((n) => (
                <div key={n} className="font-mono text-[length:var(--fs-sm)] text-muted">
                  {n}
                </div>
              ))}
            </Section>
          )}
        </div>
      </Panel>
      <PanelResizeHandle className="pane-handle" />
      <Panel minSize={12} defaultSize={32} className="flex flex-col">
        <div className="shrink-0 flex items-center gap-2 px-5 py-2">
          <div className="ledger-label mr-auto">SQL</div>
          <button className={button} disabled={!ready} onClick={() => void send(false)}>
            Open in query tab
          </button>
          <button className={button} disabled={!ready} onClick={() => void send(true)}>
            Run in query tab
          </button>
        </div>
        {(tab.error ?? script.problem) && (changed || tab.error) && (
          <div role="alert" className="mx-5 mb-2 px-3 py-1.5 rounded border border-err/30 bg-err/10 text-err">
            {tab.error ?? script.problem}
          </div>
        )}
        <pre aria-label="SQL for this change" className="flex-1 min-h-0 mx-5 mb-3 px-3 py-2 overflow-auto rounded border border-line-soft bg-ink-950 font-mono text-[length:var(--fs-base)] text-paper-dim whitespace-pre">
          {script.sql || <span className="text-faint">{changed ? "" : "No changes."}</span>}
        </pre>
      </Panel>
    </PanelGroup>
  );
}
