// Traces: BASED-EXPORT-SQL
import type { ColumnInfo, DatabaseAdapter, WireValue } from "../db/types";
import { typedIdent, type SqlDialect } from "../db/dialect";

const ROWS_PER_INSERT = 100;
/** Under MySQL's smallest default packet size. */
const INSERT_CHARS = 1_000_000;
const INSERTS_PER_BATCH = 10;

const NUMERIC_TYPE = /^(tiny|small|medium|big)?int(eger)?\d?\b|^(number|numeric|decimal|dec|money|smallmoney|float\d?|real|double|fixed|serial|bigserial|hugeint)\b/i;
const NUMBER = /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/;

function binary(hex: string, dialect: SqlDialect): string {
  switch (dialect.id) {
    case "tsql":
      return `0x${hex}`;
    case "postgres":
      return `'\\x${hex}'`;
    case "duckdb":
      return `from_hex('${hex}')`;
    default:
      return `X'${hex}'`;
  }
}

export function sqlLiteral(v: WireValue, type: string, dialect: SqlDialect): string {
  if (v === null) return "NULL";
  if (typeof v === "number") return String(v);
  if (typeof v === "boolean") return dialect.id === "tsql" || dialect.id === "sqlite" ? (v ? "1" : "0") : v ? "TRUE" : "FALSE";
  if (typeof v === "object") return v.$ === "bin" ? binary(v.preview.slice(2), dialect) : `'[${v.preview.join(",")}]'`;
  if (NUMERIC_TYPE.test(type) && NUMBER.test(v)) return v;
  let text = v.replaceAll("'", "''");
  if (dialect.id === "mysql" || dialect.id === "snowflake") text = text.replaceAll("\\", "\\\\");
  // SQL Server reads "2026-02-03 …" as day-month in some languages; the T form has one meaning.
  if (dialect.id === "tsql" && /^(small)?datetime$/i.test(type)) text = text.replace(" ", "T");
  return dialect.id === "tsql" ? `N'${text}'` : `'${text}'`;
}

export interface InsertTarget {
  /** The table as it appears in the script. */
  table: string;
  /** Columns that the server fills by itself and that refuse a value. */
  skip: Set<string>;
  identity: boolean;
}

export async function insertTarget(adapter: DatabaseAdapter, schema: string, table: string): Promise<InsertTarget> {
  const { dialect } = adapter;
  const name = [schema, table].filter(Boolean).map((n) => typedIdent(dialect, n)).join(".");
  const columns = (await adapter.getTableDetails?.(schema, table).catch(() => null))?.columns ?? [];
  const skip = columns.filter((c) => c.computedDefinition != null || /^(timestamp|rowversion)$/i.test(dialect.id === "tsql" ? c.type : ""));
  return { table: name, skip: new Set(skip.map((c) => c.name)), identity: columns.some((c) => c.isIdentity) };
}

/** Turns rows into INSERT statements, 100 rows in each. */
export class InsertScript {
  private kept: number[] = [];
  private types: string[] = [];
  private head = "";
  private pending: string[] = [];
  private chars = 0;
  private statements = 0;

  constructor(
    private readonly target: InsertTarget,
    private readonly dialect: SqlDialect,
    private readonly literal: (v: WireValue, type: string, dialect: SqlDialect) => string = sqlLiteral,
  ) {}

  private get identityInsert(): boolean {
    return this.dialect.id === "tsql" && this.target.identity;
  }

  start(columns: ColumnInfo[]): string {
    this.kept = columns.flatMap((c, i) => (this.target.skip.has(c.name) ? [] : [i]));
    const names = this.kept.map((i) => typedIdent(this.dialect, columns[i]!.name)).join(", ");
    const overriding = this.dialect.id === "postgres" && this.target.identity ? " OVERRIDING SYSTEM VALUE" : "";
    this.head = `INSERT INTO ${this.target.table} (${names})${overriding} VALUES\n`;
    this.types = columns.map((c) => c.type);
    return this.identityInsert ? `SET IDENTITY_INSERT ${this.target.table} ON;\nGO\n` : "";
  }

  row(row: WireValue[]): string {
    const values = `(${this.kept.map((i) => this.literal(row[i]!, this.types[i]!, this.dialect)).join(", ")})`;
    const full = this.pending.length === ROWS_PER_INSERT || (this.pending.length > 0 && this.chars + values.length > INSERT_CHARS);
    const out = full ? this.flush() : "";
    this.pending.push(values);
    this.chars += values.length;
    return out;
  }

  end(): string {
    return this.flush() + (this.identityInsert ? `GO\nSET IDENTITY_INSERT ${this.target.table} OFF;\n` : "");
  }

  private flush(): string {
    if (this.pending.length === 0) return "";
    const sql = `${this.head}${this.pending.join(",\n")};\n`;
    this.pending = [];
    this.chars = 0;
    return ++this.statements % INSERTS_PER_BATCH === 0 && this.dialect.id === "tsql" ? `${sql}GO\n` : sql;
  }
}
