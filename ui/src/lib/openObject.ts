// Traces: BASED-EXPLORER-ACTION, BASED-GO-TO-OBJECT
import type { DbObject, DbObjectType } from "../api/types";
import { useStore } from "../store";

export const OBJECT_GLYPHS: Record<DbObjectType, string> = { table: "▦", view: "◫", procedure: "≡", function: "λ" };

/** The settings-driven open action, degraded to what the engine supports. */
export function openObject(o: DbObject): void {
  const { capabilities, explorerTableAction, explorerRoutineAction, scriptObjects, openTableTab, openRoutineTab } = useStore.getState();
  const relation = o.type === "table" || o.type === "view";
  const wanted = relation ? explorerTableAction : explorerRoutineAction;
  if (wanted === "script-create" && capabilities?.script) {
    void scriptObjects([{ schema: o.schema, name: o.name, type: o.type }], "create");
  } else if (o.type === "table" || o.type === "view") {
    const unsupported = wanted === "script-create" || (wanted === "sql" && !capabilities?.sql);
    void openTableTab(o.schema, o.name, o.type, unsupported ? "details" : wanted);
  } else void openRoutineTab(o.schema, o.name, o.type);
}
