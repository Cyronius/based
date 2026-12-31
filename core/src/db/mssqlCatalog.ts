// Traces: BASED-EXPLORER-CATALOG
import { bq as q, formatTypeTsql, keyList, scriptIndex } from "./scripter";
import type { CatalogKind, CatalogObject, ScriptTableColumn, TableDetails, TableIndex } from "./types";

type Row = Record<string, unknown>;
export interface MssqlCatalogSource {
  query(sql: string, inputs?: Record<string, string>): Promise<Row[]>;
  getIndexes(schema: string, table: string): Promise<TableIndex[]>;
  getTableDetails(schema: string, table: string): Promise<TableDetails>;
}

const text = (v: unknown) => (v == null ? null : String(v));

const LISTS: Record<CatalogKind, string> = {
  index: `SELECT s.name AS sch, i.name, o.name AS tab, LOWER(IIF(i.is_unique = 1, 'unique ', '') + i.type_desc) AS detail
    FROM sys.indexes i JOIN sys.objects o ON o.object_id = i.object_id JOIN sys.schemas s ON s.schema_id = o.schema_id
    WHERE o.type IN ('U', 'V') AND o.is_ms_shipped = 0 AND i.type > 0 AND i.is_primary_key = 0 AND i.is_unique_constraint = 0 AND i.is_hypothetical = 0
    ORDER BY s.name, i.name, o.name`,
  trigger: `SELECT ISNULL(s.name, '') AS sch, t.name, o.name AS tab, IIF(o.name IS NULL, 'on the database', IIF(t.is_disabled = 1, 'disabled', NULL)) AS detail
    FROM sys.triggers t LEFT JOIN sys.objects o ON o.object_id = t.parent_id AND t.parent_class = 1 LEFT JOIN sys.schemas s ON s.schema_id = o.schema_id
    WHERE t.is_ms_shipped = 0 ORDER BY s.name, t.name`,
  sequence: `SELECT s.name AS sch, q.name, NULL AS tab, TYPE_NAME(q.user_type_id) AS detail
    FROM sys.sequences q JOIN sys.schemas s ON s.schema_id = q.schema_id ORDER BY s.name, q.name`,
  synonym: `SELECT s.name AS sch, y.name, NULL AS tab, y.base_object_name AS detail
    FROM sys.synonyms y JOIN sys.schemas s ON s.schema_id = y.schema_id ORDER BY s.name, y.name`,
  type: `SELECT s.name AS sch, t.name, NULL AS tab, CASE WHEN t.is_table_type = 1 THEN 'table' WHEN t.is_assembly_type = 1 THEN 'CLR' ELSE TYPE_NAME(t.system_type_id) END AS detail
    FROM sys.types t JOIN sys.schemas s ON s.schema_id = t.schema_id WHERE t.is_user_defined = 1 ORDER BY s.name, t.name`,
};

export async function listMssqlCatalog(source: MssqlCatalogSource, kind: CatalogKind): Promise<CatalogObject[]> {
  const rows = await source.query(LISTS[kind]);
  return rows.map((r) => ({ type: kind, schema: String(r.sch), name: String(r.name), table: text(r.tab), detail: text(r.detail) }));
}

export async function mssqlCatalogDdl(source: MssqlCatalogSource, o: CatalogObject): Promise<{ create: string; drop: string }> {
  const target = o.schema ? `${q(o.schema)}.${q(o.name)}` : q(o.name);
  const at = { schema: o.schema, name: o.name };
  const missing = () => new Error(`No ${o.type} ${target} in this database.`);
  switch (o.type) {
    case "index": {
      const table = `${q(o.schema)}.${q(o.table ?? "")}`;
      const index = (await source.getIndexes(o.schema, o.table ?? "")).find((i) => i.name === o.name);
      if (!index) throw missing();
      const create = scriptIndex(table, index);
      if (!create) throw new Error(`based cannot script an index of the type ${index.typeDesc}.`);
      return { create, drop: `DROP INDEX IF EXISTS ${q(o.name)} ON ${table};` };
    }
    case "trigger": {
      const [row] = await source.query(
        `SELECT m.definition FROM sys.triggers t JOIN sys.sql_modules m ON m.object_id = t.object_id
         WHERE t.name = @name AND ISNULL(OBJECT_SCHEMA_NAME(t.object_id), '') = @schema`,
        at,
      );
      if (row?.definition == null) throw new Error(`The text of ${target} is encrypted, or this login cannot read it.`);
      return { create: String(row.definition).trim(), drop: `DROP TRIGGER IF EXISTS ${target}${o.table ? "" : " ON DATABASE"};` };
    }
    case "sequence": {
      const [r] = await source.query(
        `SELECT TYPE_NAME(q.user_type_id) AS type, q.precision, CONVERT(varchar(50), q.start_value) AS start, CONVERT(varchar(50), q.increment) AS step,
                CONVERT(varchar(50), q.minimum_value) AS low, CONVERT(varchar(50), q.maximum_value) AS high, q.is_cycling, q.is_cached, q.cache_size
         FROM sys.sequences q WHERE q.name = @name AND SCHEMA_NAME(q.schema_id) = @schema`,
        at,
      );
      if (!r) throw missing();
      const type = /^(decimal|numeric)$/.test(String(r.type)) ? `${r.type}(${r.precision}, 0)` : r.type;
      const cache = r.is_cached ? (r.cache_size == null ? "CACHE" : `CACHE ${r.cache_size}`) : "NO CACHE";
      const lines = [`AS ${type}`, `START WITH ${r.start}`, `INCREMENT BY ${r.step}`, `MINVALUE ${r.low}`, `MAXVALUE ${r.high}`, r.is_cycling ? "CYCLE" : "NO CYCLE", cache];
      return { create: `CREATE SEQUENCE ${target}\n  ${lines.join("\n  ")};`, drop: `DROP SEQUENCE IF EXISTS ${target};` };
    }
    case "synonym": {
      const [r] = await source.query(`SELECT base_object_name AS base FROM sys.synonyms WHERE name = @name AND SCHEMA_NAME(schema_id) = @schema`, at);
      if (!r) throw missing();
      return { create: `CREATE SYNONYM ${target} FOR ${r.base};`, drop: `DROP SYNONYM IF EXISTS ${target};` };
    }
    case "type": {
      const [r] = await source.query(
        `SELECT TYPE_NAME(t.system_type_id) AS type, t.max_length, t.precision, t.scale, t.is_nullable, t.is_assembly_type, OBJECT_NAME(tt.type_table_object_id) AS shape
         FROM sys.types t LEFT JOIN sys.table_types tt ON tt.user_type_id = t.user_type_id
         WHERE t.is_user_defined = 1 AND t.name = @name AND SCHEMA_NAME(t.schema_id) = @schema`,
        at,
      );
      if (!r) throw missing();
      if (r.is_assembly_type) throw new Error("based cannot script a CLR type.");
      const drop = `DROP TYPE IF EXISTS ${target};`;
      if (r.shape) return { create: `CREATE TYPE ${target} AS TABLE (\n  ${tableTypeLines(await source.getTableDetails("sys", String(r.shape))).join(",\n  ")}\n);`, drop };
      const bytes = Number(r.max_length);
      const base = formatTypeTsql({
        type: String(r.type),
        maxLength: bytes > 0 && /^n(var)?char$/.test(String(r.type)) ? bytes / 2 : bytes,
        precision: Number(r.precision),
        scale: Number(r.scale),
      } as ScriptTableColumn);
      return { create: `CREATE TYPE ${target} FROM ${base} ${r.is_nullable ? "NULL" : "NOT NULL"};`, drop };
    }
  }
}

/** SQL Server makes the constraint names of a table type itself, so they stay out. */
function tableTypeLines(d: TableDetails): string[] {
  const columns = d.columns.map((c) => {
    if (c.computedDefinition != null) return `${q(c.name)} AS ${c.computedDefinition}${c.computedPersisted ? " PERSISTED" : ""}`;
    const fallback = d.defaultConstraints.find((x) => x.column === c.name);
    return `${q(c.name)} ${formatTypeTsql(c)}${c.isIdentity ? ` IDENTITY(${c.identitySeed ?? 1},${c.identityIncrement ?? 1})` : ""} ${c.nullable ? "NULL" : "NOT NULL"}${fallback ? ` DEFAULT ${fallback.definition}` : ""}`;
  });
  const keys = d.indexes.map((i) => {
    const head = i.isPrimaryKey ? "PRIMARY KEY" : i.isUniqueConstraint ? "UNIQUE" : `INDEX ${q(i.name)}${i.isUnique ? " UNIQUE" : ""}`;
    return `${head} ${i.typeDesc} (${keyList(i.keyColumns)})`;
  });
  return [...columns, ...keys, ...d.checkConstraints.map((c) => `CHECK ${c.definition}`)];
}
