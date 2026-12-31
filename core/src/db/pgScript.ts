// Traces: BASED-PG-SCRIPT
import { POSTGRES_DIALECT } from "./dialect";

export interface PgTableDdl {
  schema: string;
  name: string;
  kind: string;
  unlogged: boolean;
  rowSecurity: boolean;
  partition: string | null;
  columns: Array<{
    name: string;
    type: string;
    nullable: boolean;
    /** pg_attribute.attidentity: "a" always, "d" by default, "" none. */
    identity: string;
    generated: string;
    expr: string | null;
    collation: string | null;
    serial: boolean;
  }>;
  constraints: Array<{ name: string; type: string; def: string }>;
  indexes: string[];
  triggers: string[];
  /** `text` is already a quoted literal; `column` is null for the table's own comment. */
  comments: Array<{ column: string | null; text: string }>;
}

const SERIAL: Record<string, string> = { smallint: "smallserial", integer: "serial", bigint: "bigserial" };

/** CREATE TABLE from the server's own text for each part. Foreign keys come last, so the order of
 *  several scripted tables matters less. */
export function scriptPgTable(t: PgTableDdl): string {
  const q = POSTGRES_DIALECT.escapeIdent;
  const target = POSTGRES_DIALECT.qualified(t.schema, t.name);
  const lines = t.columns.map((c) => {
    const serial = c.serial && c.expr?.startsWith("nextval(") ? SERIAL[c.type] : undefined;
    if (serial) return `${q(c.name)} ${serial}${c.nullable ? "" : " NOT NULL"}`;
    let line = `${q(c.name)} ${c.type}`;
    if (c.collation) line += ` COLLATE ${c.collation}`;
    if (c.generated) line += ` GENERATED ALWAYS AS (${c.expr})${c.generated === "s" ? " STORED" : " VIRTUAL"}`;
    else if (c.identity) line += ` GENERATED ${c.identity === "a" ? "ALWAYS" : "BY DEFAULT"} AS IDENTITY`;
    else if (c.expr != null) line += ` DEFAULT ${c.expr}`;
    return c.nullable ? line : `${line} NOT NULL`;
  });
  for (const k of t.constraints) if (k.type !== "f") lines.push(`CONSTRAINT ${q(k.name)} ${k.def}`);

  const parts = [
    `CREATE ${t.unlogged ? "UNLOGGED " : ""}TABLE ${target} (\n  ${lines.join(",\n  ")}\n)${t.partition ? ` PARTITION BY ${t.partition}` : ""};`,
    ...t.indexes.map((sql) => `${sql};`),
    ...t.constraints.filter((k) => k.type === "f").map((k) => `ALTER TABLE ${target} ADD CONSTRAINT ${q(k.name)} ${k.def};`),
    ...t.triggers.map((sql) => `${sql};`),
    ...t.comments.map((c) => `COMMENT ON ${c.column ? `COLUMN ${target}.${q(c.column)}` : `TABLE ${target}`} IS ${c.text};`),
  ];
  const missing = [
    t.partition ? "partitions" : null,
    t.rowSecurity ? "row security policies" : null,
    t.kind === "f" ? "foreign server options" : null,
  ].filter(Boolean);
  if (missing.length > 0) parts.push(`-- not scripted: ${missing.join(", ")}`);
  return parts.join("\n");
}
