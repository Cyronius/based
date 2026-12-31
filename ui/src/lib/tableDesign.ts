// Traces: BASED-TABLE-DESIGN
// Changes to a table design as plain data, so that specs can test them without the form.
import type { DesignColumn, DesignForeignKey, DesignIndex, TableDesign } from "../api/types";

/** Offered in the type box; the user can write any other type. */
export const TYPE_SUGGESTIONS: Record<string, string[]> = {
  mssql: ["int", "bigint", "smallint", "tinyint", "bit", "decimal(18,2)", "float", "money", "nvarchar(50)", "nvarchar(max)", "varchar(50)", "varchar(max)", "date", "datetime2(3)", "datetimeoffset(3)", "time(0)", "uniqueidentifier", "varbinary(max)", "xml"],
  postgres: ["integer", "bigint", "smallint", "boolean", "numeric(18,2)", "double precision", "text", "character varying(50)", "date", "timestamp with time zone", "timestamp without time zone", "time without time zone", "uuid", "jsonb", "bytea", "text[]"],
  mysql: ["int", "bigint", "smallint", "tinyint(1)", "decimal(18,2)", "double", "varchar(50)", "text", "longtext", "date", "datetime", "timestamp", "time", "json", "blob", "char(36)"],
  sqlite: ["INTEGER", "TEXT", "REAL", "NUMERIC", "BLOB"],
};

const newId = () => `n:${crypto.randomUUID()}`;

export function newColumn(engine: string, more: Partial<DesignColumn> = {}): DesignColumn {
  const type = engine === "mssql" ? "nvarchar(50)" : engine === "mysql" ? "varchar(50)" : engine === "sqlite" ? "TEXT" : "text";
  return { id: newId(), was: null, name: "", type, nullable: true, default: "", identity: false, computed: null, ...more };
}

export function newIndex(table: string, count: number): DesignIndex {
  return { id: newId(), was: null, name: `ix_${table || "table"}_${count + 1}`, columns: [], unique: false, locked: null };
}

/** `taken`: the names in use, because a key's name must be the only one of its kind. */
export function newForeignKey(table: string, schema: string, taken: string[]): DesignForeignKey {
  let n = 1;
  while (taken.includes(`fk_${table || "table"}_${n}`)) n++;
  return { id: newId(), was: null, name: `fk_${table || "table"}_${n}`, columns: [""], refSchema: schema, refTable: "", refColumns: [""], onDelete: "NO_ACTION", onUpdate: "NO_ACTION" };
}

export function blankDesign(engine: string, schema: string): TableDesign {
  const id = newColumn(engine, { name: "id", type: TYPE_SUGGESTIONS[engine]?.[0] ?? "", nullable: false });
  return { schema, name: "", columns: [id], primaryKey: [id.id], primaryKeyName: null, indexes: [], foreignKeys: [] };
}

export function designChanged({ before, after }: { before: TableDesign | null; after: TableDesign | null }): boolean {
  if (!after) return false;
  return before ? JSON.stringify(before) !== JSON.stringify(after) : after.name !== "" || after.columns.length > 1;
}

/** A column leaves the keys and indexes with it. What has no column left goes too. */
export function removeColumn(d: TableDesign, id: string): TableDesign {
  return {
    ...d,
    columns: d.columns.filter((c) => c.id !== id),
    primaryKey: d.primaryKey.filter((k) => k !== id),
    indexes: d.indexes
      .map((i) => (i.columns.some((c) => c.column === id) ? { ...i, columns: i.columns.filter((c) => c.column !== id) } : i))
      .filter((i) => i.locked || i.columns.length > 0 || !d.indexes.find((o) => o.id === i.id)!.columns.length),
    foreignKeys: d.foreignKeys.filter((k) => !k.columns.includes(id)),
  };
}
