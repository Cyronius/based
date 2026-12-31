// Traces: BASED-TRANSFER-TYPES
// Which type a column gets on another engine, and how one value is written for it.
import type { DialectId } from "@based/sql";
import type { SqlDialect } from "../db/dialect";
import type { WireValue } from "../db/types";
import { sqlLiteral } from "../export/insert";

export type Kind = "bool" | "int16" | "int32" | "int64" | "decimal" | "float32" | "float64" | "text" | "date" | "time" | "timestamp" | "timestamptz" | "uuid" | "binary" | "json" | "vector";

export interface Meaning {
  kind: Kind;
  /** Text: characters. Decimal: digits. Vector: numbers. Null: no limit. */
  size: number | null;
  scale: number;
}

const INTEGERS: Record<string, Kind> = { tinyint: "int16", smallint: "int16", int2: "int16", smallserial: "int16", year: "int16", mediumint: "int32", int: "int32", integer: "int32", int4: "int32", serial: "int32", bigint: "int64", int8: "int64", bigserial: "int64", utinyint: "int16", usmallint: "int32", uinteger: "int64" };

export function meaningOf(type: string, dialect: DialectId): Meaning {
  const text = type.trim().toLowerCase();
  const [, base = "", args = "", rest = ""] = /^([a-z_][a-z_0-9 ]*?)\s*(?:\(([^)]*)\)\s*(.*))?$/.exec(text) ?? [];
  const [first, second] = args.split(",").map((n) => (/^\s*\d+\s*$/.test(n) ? Number(n) : null));
  const unsigned = /\bunsigned\b/.test(text);
  const name = base.replace(/ unsigned| zerofill/g, "");
  const of = (kind: Kind, size: number | null = null, scale = 0): Meaning => ({ kind, size, scale });
  const sqlite = dialect === "sqlite";

  if (text.endsWith("]")) return of("text");
  if (name === "bit" && dialect === "mysql") return of((first ?? 1) === 1 ? "bool" : "int64");
  if (/^bool(ean)?$/.test(name) || (name === "bit" && dialect === "tsql")) return of("bool");
  if (/^(ubigint|uhugeint)$/.test(name) || (name === "bigint" && unsigned)) return of("decimal", 20);
  if (name === "hugeint") return of("decimal", 38);
  if (INTEGERS[name]) return of(sqlite ? "int64" : unsigned && INTEGERS[name] === "int16" ? "int32" : unsigned ? "int64" : INTEGERS[name]!);
  if (name === "money") return of("decimal", 19, 4);
  if (name === "smallmoney") return of("decimal", 10, 4);
  if (/^(number|numeric|decimal|dec|fixed)$/.test(name)) return of("decimal", first ?? null, second ?? 0);
  if (/^(double( precision)?|float8)$/.test(name) || (/^(real|float)$/.test(name) && sqlite)) return of("float64");
  if (/^(real|float4)$/.test(name)) return of("float32");
  if (name === "float") return of((dialect === "tsql" && (first ?? 53) > 24) || dialect === "snowflake" ? "float64" : "float32");
  if (/^date$/.test(name)) return of("date");
  if (/^(timestamptz|datetimeoffset|timestamp_l?tz)$/.test(name) || /^timestamp.*with time zone$/.test(`${name} ${rest}`.trim())) return of("timestamptz");
  if (/^(timestamp|rowversion)$/.test(name) && dialect === "tsql") return of("binary", 8);
  if (/^(datetime2?|smalldatetime|timestamp(_ntz|_s|_ms|_ns)?|timestamp without time zone)$/.test(name)) return of("timestamp");
  if (/^time( without time zone)?$/.test(name) && !/with time zone/.test(rest)) return of("time");
  if (/^(uuid|uniqueidentifier)$/.test(name)) return of("uuid");
  if (/^((var)?binary|bytea|image|(tiny|medium|long)?blob)$/.test(name)) return of("binary", first ?? null);
  if (/^(jsonb?|variant|object|array)$/.test(name)) return of("json");
  if (/^(half)?vec(tor)?$/.test(name)) return of("vector", first ?? null);
  // SQLite does not hold a text to its declared length.
  if (/^(n?(var)?char(acter)?|character varying|national character varying|varchar2|nvarchar2|bpchar|string)$/.test(name) && !sqlite) return of("text", first ?? null);
  return of("text");
}

interface TargetOptions {
  /** A key column cannot have a type without a limit on SQL Server and MySQL. */
  key: boolean;
  vectors: boolean;
}

export function typeFor({ kind, size, scale }: Meaning, dialect: DialectId, { key, vectors }: TargetOptions): string {
  const pick = (tsql: string, postgres: string, mysql: string, sqlite: string) => ({ tsql, postgres, mysql, sqlite })[dialect as "tsql"] ?? "";
  switch (kind) {
    case "bool":
      return pick("bit", "boolean", "tinyint(1)", "BOOLEAN");
    case "int16":
      return pick("smallint", "smallint", "smallint", "INTEGER");
    case "int32":
      return pick("int", "integer", "int", "INTEGER");
    case "int64":
      return pick("bigint", "bigint", "bigint", "INTEGER");
    case "decimal": {
      const most = dialect === "tsql" ? 38 : 65;
      const args = size == null ? "38,10" : `${Math.min(size, most)},${Math.min(scale, 30)}`;
      return pick(`decimal(${args})`, size == null ? "numeric" : `numeric(${size},${scale})`, `decimal(${args})`, "NUMERIC");
    }
    case "float32":
      return pick("real", "real", "float", "REAL");
    case "float64":
      return pick("float", "double precision", "double", "REAL");
    case "date":
      return pick("date", "date", "date", "DATE");
    case "time":
      return pick("time(7)", "time without time zone", "time(6)", "TIME");
    case "timestamp":
      return pick("datetime2(7)", "timestamp without time zone", "datetime(6)", "DATETIME");
    case "timestamptz":
      return pick("datetimeoffset(7)", "timestamp with time zone", "datetime(6)", "TEXT");
    case "uuid":
      return pick("uniqueidentifier", "uuid", "char(36)", "TEXT");
    case "binary":
      return pick(key ? "varbinary(900)" : "varbinary(max)", "bytea", key ? "varbinary(255)" : "longblob", "BLOB");
    case "json":
      return pick("nvarchar(max)", "jsonb", "json", "TEXT");
    case "vector":
      if (dialect === "postgres" && vectors) return size ? `vector(${size})` : "vector";
      return pick("nvarchar(max)", "text", "longtext", "TEXT");
    case "text":
      return pick(
        size && size <= 4000 ? `nvarchar(${size})` : key ? "nvarchar(450)" : "nvarchar(max)",
        size ? `character varying(${size})` : "text",
        size && size <= 1000 ? `varchar(${size})` : key ? "varchar(255)" : "longtext",
        "TEXT",
      );
  }
}

/** What the user should know before a copy to this type. */
export function lossOf(from: Meaning, target: DialectId): string | null {
  if (from.kind === "decimal" && target === "sqlite" && (from.size == null || from.size > 15)) return "SQLite keeps about 15 digits";
  if (from.kind === "decimal" && from.size == null && (target === "tsql" || target === "mysql")) return "rounded to 10 digits after the point";
  if (from.kind === "timestamptz" && target === "mysql") return "converted to UTC";
  return null;
}

const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;
const STAMP = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(\.\d+)?(?: ?(Z|[+-]\d\d(?::?\d\d)?))?$/;

/** "+02" and "Z" become "+02:00" and "+00:00", the only form that SQL Server reads. */
const longZone = (zone: string) => (zone === "Z" ? "+00:00" : `${zone.slice(0, 3)}:${zone.slice(3).replace(":", "") || "00"}`);

function toUtc(day: string, time: string, zone: string): string {
  return new Date(`${day}T${time}${longZone(zone)}`).toISOString().slice(0, 19).replace("T", " ");
}

function moment(v: string, kind: Kind, dialect: DialectId): string {
  const parts = STAMP.exec(v);
  if (!parts) return v;
  const [, day, time, fraction = "", zone] = parts as unknown as [string, string, string, string | undefined, string | undefined];
  // SQL Server alone keeps seven digits; the others round or refuse the last one.
  const digits = dialect === "tsql" || dialect === "sqlite" ? fraction : fraction.slice(0, 7);
  if (kind === "date" && /^00:00:00$/.test(time) && /^(\.0+)?$/.test(fraction)) return day;
  if (kind === "time" && day === "1970-01-01") return `${time}${digits}`;
  if (zone && kind === "timestamp") return `${toUtc(day, time, zone)}${digits}`;
  return `${day} ${time}${digits}${zone ? ` ${longZone(zone)}` : ""}`;
}

/** `type` is the type of the target column. */
export function transferLiteral(v: WireValue, type: string, dialect: SqlDialect): string {
  if (v === null) return "NULL";
  const { kind } = meaningOf(type, dialect.id);
  const text = (s: string) => sqlLiteral(s, dialect.id === "tsql" && /^(small)?datetime$/i.test(type.trim()) ? type.trim() : "", dialect);
  if (typeof v === "object") return v.$ === "bin" && (kind === "text" || kind === "json" || kind === "uuid") ? text(v.preview) : sqlLiteral(v, "", dialect);
  switch (kind) {
    case "bool": {
      const on = typeof v === "string" ? (/^(1|t|true|y|yes)$/i.test(v) ? true : /^(0|f|false|n|no)$/i.test(v) ? false : null) : Boolean(v);
      return on === null ? text(String(v)) : dialect.id === "postgres" ? String(on) : on ? "1" : "0";
    }
    case "int16":
    case "int32":
    case "int64":
    case "decimal":
    case "float32":
    case "float64": {
      const n = typeof v === "boolean" ? (v ? "1" : "0") : String(v);
      if (!NUMBER.test(n)) return text(n);
      // Text keeps every digit: SQL Server gives one type to a whole column of literals.
      return dialect.id === "tsql" && kind === "decimal" && !/e/i.test(n) ? text(n) : n;
    }
    case "date":
    case "time":
    case "timestamp":
    case "timestamptz":
      return text(moment(String(v), kind, dialect.id));
    default:
      return text(String(v));
  }
}
