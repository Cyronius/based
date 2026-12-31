// Traces: BASED-FK-NAVIGATION
import type { RelationsForeignKey, TableFilter, WireValue } from "../api/types";

export interface RowLink {
  schema: string;
  table: string;
  label: string;
  filters: TableFilter[];
}

/** The conditions that find the linked rows, or null when a key value is empty or cannot be compared. */
function filtersFor(columns: string[], from: string[], row: Record<string, WireValue>): TableFilter[] | null {
  const out: TableFilter[] = [];
  for (const [i, column] of columns.entries()) {
    const value = row[from[i]!];
    if (typeof value !== "string" && typeof value !== "number") return null;
    out.push({ column, op: "eq", value });
  }
  return out;
}

/** Links of one row: to the row that the clicked column points at, and to the rows that point at this row. */
export function rowLinks(
  keys: RelationsForeignKey[],
  at: { schema: string; table: string; column: string },
  row: Record<string, WireValue>,
): { to: RowLink[]; from: RowLink[] } {
  const same = (schema: string, table: string) => schema === at.schema && table === at.table;
  const nameOf = (schema: string, table: string) => (schema && schema !== at.schema ? `${schema}.${table}` : table);
  // MySQL names a schema only for a table in another database, which this connection does not show.
  const reachable = (schema: string) => schema === "" || at.schema !== "";
  const link = (schema: string, table: string, label: string, filters: TableFilter[] | null) => (filters && reachable(schema) ? [{ schema, table, label, filters }] : []);
  const to = keys
    .filter((k) => same(k.schema, k.table) && k.columns.includes(at.column))
    .flatMap((k) => link(k.refSchema, k.refTable, nameOf(k.refSchema, k.refTable), filtersFor(k.refColumns, k.columns, row)));
  const from = keys
    .filter((k) => same(k.refSchema, k.refTable))
    .flatMap((k) => link(k.schema, k.table, `${nameOf(k.schema, k.table)} (${k.columns.join(", ")})`, filtersFor(k.columns, k.refColumns, row)))
    .sort((a, b) => a.label.localeCompare(b.label));
  return { to, from };
}

export const describeLink = (filters: TableFilter[]) => filters.map((f) => `${f.column} = ${f.value}`).join(" and ");
