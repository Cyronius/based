// Traces: BASED-GO-TO-OBJECT
import { useEffect, useMemo, useRef, useState } from "react";
import { rankObjects } from "../lib/objectMatch";
import { OBJECT_GLYPHS, openObject } from "../lib/openObject";
import { useStore } from "../store";
import type { DbObject } from "../api/types";
import { Dialog } from "./Dialog";

const LIMIT = 50;

export function GoToObjectDialog() {
  const open = useStore((s) => s.goToOpen);
  return open ? <GoToObject /> : null;
}

function GoToObject() {
  const objects = useStore((s) => s.objects);
  const [query, setQuery] = useState("");
  const [at, setAt] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);
  const hits = useMemo(() => rankObjects(objects, query, LIMIT), [objects, query]);
  const close = () => useStore.getState().setGoToOpen(false);
  const choose = (o: DbObject | undefined) => {
    if (!o) return;
    close();
    openObject(o);
  };

  useEffect(() => {
    listRef.current?.children[at]?.scrollIntoView({ block: "nearest" });
  }, [at]);

  return (
    <Dialog title="Go to object" onClose={close} className="w-[560px] max-h-[70vh] flex flex-col">
      <div className="px-5 pt-4 pb-2">
        <input
          data-autofocus
          role="combobox"
          aria-expanded="true"
          aria-controls="go-to-list"
          aria-activedescendant={hits[at] ? `go-to-${at}` : undefined}
          aria-label="Object name"
          placeholder="Name, schema.name, or first letters"
          className="w-full px-3 py-2 rounded border border-line bg-ink-950 text-paper text-[length:var(--fs-base)] focus:outline-none focus:border-brass-soft"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setAt(0);
          }}
          onKeyDown={(e) => {
            const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : e.key === "PageDown" ? 10 : e.key === "PageUp" ? -10 : 0;
            if (step !== 0) {
              e.preventDefault();
              e.stopPropagation();
              setAt(Math.max(0, Math.min(hits.length - 1, at + step)));
            } else if (e.key === "Enter") {
              e.preventDefault();
              e.stopPropagation();
              choose(hits[at]);
            }
          }}
        />
      </div>
      <ul id="go-to-list" ref={listRef} role="listbox" aria-label="Objects" className="flex-1 min-h-0 overflow-y-auto pb-2">
        {hits.map((o, i) => (
          <li
            key={`${o.type}:${o.schema}.${o.name}`}
            id={`go-to-${i}`}
            role="option"
            aria-selected={i === at}
            className={`flex items-center gap-2 px-5 py-1 cursor-pointer text-[length:var(--fs-base)] ${i === at ? "bg-ink-800 text-paper" : "text-paper-dim hover:bg-ink-850"}`}
            onClick={() => choose(o)}
          >
            <span className="w-3 text-center text-faint text-[length:var(--fs-sm)]">{OBJECT_GLYPHS[o.type]}</span>
            <span className="truncate font-mono text-[length:var(--fs-sm)]">{o.name}</span>
            <span className="ml-auto shrink-0 text-[length:var(--fs-sm)] text-faint">
              {o.schema && `${o.schema} · `}
              {o.type}
            </span>
          </li>
        ))}
        {hits.length === 0 && <li className="px-5 py-2 text-[length:var(--fs-base)] text-muted">{objects.length === 0 ? "This database has no objects." : "No object has this name."}</li>}
      </ul>
    </Dialog>
  );
}
