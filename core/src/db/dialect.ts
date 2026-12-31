// Traces: BASED-TABLE-DML, BASED-SCRIPT-TSQL
// The per-engine SQL spelling rules, as data. Every place that used to ask "is this mssql?" to
// decide how to quote an identifier, name a bind, or page a result asks a SqlDialect instead — so
// adding an engine adds a dialect object, not another ternary. Pure: no DB access, no engine
// imports, fully unit-testable.
//
// This is deliberately the *spelling* layer only. What an engine can DO lives in EngineCapabilities;
// what its namespaces are CALLED will live in the engine descriptor. Keep those apart — conflating
// them is what produced the mssql-vs-everything-else branches this replaces.

import type { DialectId } from "@based/sql";

export interface SqlDialect {
  /** Also picks the lexing rules in @based/sql. */
  id: DialectId;
  /** Agent-facing name of the dialect, e.g. "T-SQL". Used verbatim in tool descriptions. */
  name: string;
  /** Strict-guarded quoting for the write path. Throws on anything outside the safe charset —
   *  this is an injection guard, not a formatter (see tableEdit.ts). */
  quoteIdent(name: string): string;
  /** Permissive quoting for the read/scripting path: escapes rather than rejects, so any legal
   *  object name round-trips. Never use this on a string that reaches a write command. */
  escapeIdent(name: string): string;
  qualified(schema: string, name: string): string;
  /** Placeholder for the i-th bound parameter of a command. Named on engines that support it
   *  (`@p0`), positional on engines that don't (`?`) — in which case binds ride in emission order. */
  param(i: number, name: string): string;
  /** True when `param()` is positional, so the adapter binds an ordered array rather than a map. */
  positionalParams: boolean;
  /** The tail of a paged SELECT, after ORDER BY. */
  page(offset: number, limit: number): string;
  /** What an unquoted identifier becomes in the catalog. Snowflake upper-cases; SQL Server keeps
   *  the declared case. Consumers must match the stored form rather than normalizing defensively. */
  identifierCase: "preserve" | "upper" | "lower";
  /** Namespace used when the caller names none. */
  defaultSchema: string;
  /** What follows `INSERT INTO t` for a row of defaults, or null where no such form exists (Snowflake). */
  defaultRow: string | null;
}

/** Column/table names containing only letters, digits, spaces, underscores — rejects `;`, brackets,
 *  quotes. Shared by every dialect's strict `quoteIdent`: the guard is about what we refuse to
 *  emit, which is engine-independent, not about how the survivor is spelled. */
const SAFE_IDENT = /^[A-Za-z0-9_ ]+$/;

function guard(name: string): string {
  if (!SAFE_IDENT.test(name)) throw new Error(`Invalid identifier: ${JSON.stringify(name)}`);
  return name;
}

export const TSQL_DIALECT: SqlDialect = {
  id: "tsql",
  name: "T-SQL",
  quoteIdent: (name) => `[${guard(name)}]`,
  escapeIdent: (name) => `[${name.replace(/]/g, "]]")}]`,
  qualified(schema, name) {
    return `${this.escapeIdent(schema)}.${this.escapeIdent(name)}`;
  },
  param: (_i, name) => `@${name}`,
  positionalParams: false,
  page: (offset, limit) => `OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY`,
  identifierCase: "preserve",
  defaultSchema: "dbo",
  defaultRow: "DEFAULT VALUES",
};

export const SNOWFLAKE_DIALECT: SqlDialect = {
  id: "snowflake",
  name: "Snowflake SQL",
  quoteIdent: (name) => `"${guard(name)}"`,
  escapeIdent: (name) => `"${name.replace(/"/g, '""')}"`,
  qualified(schema, name) {
    return `${this.escapeIdent(schema)}.${this.escapeIdent(name)}`;
  },
  // snowflake-sdk binds positionally: `binds: [...]` matched to `?` in emission order.
  param: () => `?`,
  positionalParams: true,
  page: (offset, limit) => `LIMIT ${limit} OFFSET ${offset}`,
  identifierCase: "upper",
  defaultSchema: "PUBLIC",
  defaultRow: null,
};

/** A name for people to read. An engine without schemas shows no leading dot. */
export function dotted(schema: string, name: string): string {
  return schema ? `${schema}.${name}` : name;
}

const RESERVED = new Set(
  ("ALL AND AS ASC BETWEEN BY CASE CHECK COLUMN CREATE DEFAULT DELETE DESC DISTINCT DROP ELSE END EXISTS FOR FOREIGN FROM GRANT GROUP " +
    "HAVING IN INSERT INTO IS JOIN KEY LEFT LIKE LIMIT NOT NULL OFFSET ON OR ORDER PRIMARY REFERENCES RIGHT SELECT SESSION_USER SET TABLE " +
    "THEN TO UNION UNIQUE UPDATE USER USING VALUES WHEN WHERE WINDOW WITH").split(" "),
);
const BARE = { preserve: /^[A-Za-z_][A-Za-z0-9_$]*$/, upper: /^[A-Z_][A-Z0-9_$]*$/, lower: /^[a-z_][a-z0-9_$]*$/ };

/** The name as a person types it: quoted only when the bare form would not find the object. */
export function typedIdent(dialect: SqlDialect, name: string): string {
  return BARE[dialect.identifierCase].test(name) && !RESERVED.has(name.toUpperCase()) ? name : dialect.escapeIdent(name);
}

export const POSTGRES_DIALECT: SqlDialect = {
  id: "postgres",
  name: "PostgreSQL",
  quoteIdent(name) {
    if (!name || name.includes("\0")) throw new Error(`Invalid identifier: ${JSON.stringify(name)}`);
    return this.escapeIdent(name);
  },
  escapeIdent: (name) => `"${name.replace(/"/g, '""')}"`,
  qualified(schema, name) {
    return schema ? `${this.escapeIdent(schema)}.${this.escapeIdent(name)}` : this.escapeIdent(name);
  },
  param: (i) => `$${i + 1}`,
  positionalParams: true,
  page: (offset, limit) => `LIMIT ${limit} OFFSET ${offset}`,
  identifierCase: "lower",
  defaultSchema: "public",
  defaultRow: "DEFAULT VALUES",
};

export const MYSQL_DIALECT: SqlDialect = {
  id: "mysql",
  name: "MySQL",
  quoteIdent(name) {
    if (!name || name.includes("\0")) throw new Error(`Invalid identifier: ${JSON.stringify(name)}`);
    return this.escapeIdent(name);
  },
  escapeIdent: (name) => `\`${name.replace(/`/g, "``")}\``,
  qualified(schema, name) {
    return schema ? `${this.escapeIdent(schema)}.${this.escapeIdent(name)}` : this.escapeIdent(name);
  },
  param: () => `?`,
  positionalParams: true,
  page: (offset, limit) => `LIMIT ${limit} OFFSET ${offset}`,
  identifierCase: "preserve",
  defaultSchema: "",
  defaultRow: "() VALUES ()",
};

export const SQLITE_DIALECT: SqlDialect = {
  id: "sqlite",
  name: "SQLite SQL",
  // Doubled quotes make every name safe, and SQLite files often hold names like "order-items".
  quoteIdent(name) {
    if (!name || name.includes("\0")) throw new Error(`Invalid identifier: ${JSON.stringify(name)}`);
    return this.escapeIdent(name);
  },
  escapeIdent: (name) => `"${name.replace(/"/g, '""')}"`,
  qualified(schema, name) {
    return schema ? `${this.escapeIdent(schema)}.${this.escapeIdent(name)}` : this.escapeIdent(name);
  },
  param: () => `?`,
  positionalParams: true,
  page: (offset, limit) => `LIMIT ${limit} OFFSET ${offset}`,
  identifierCase: "preserve",
  defaultSchema: "",
  defaultRow: "DEFAULT VALUES",
};

/** DuckDB (the LanceDB SQL bridge). Present so no consumer has to special-case a missing dialect;
 *  LanceDB has `write: false`, so the write-path members are never exercised. */
export const DUCKDB_DIALECT: SqlDialect = {
  id: "duckdb",
  name: "DuckDB SQL",
  quoteIdent: (name) => `"${guard(name)}"`,
  escapeIdent: (name) => `"${name.replace(/"/g, '""')}"`,
  qualified(schema, name) {
    return `${this.escapeIdent(schema)}.${this.escapeIdent(name)}`;
  },
  param: () => `?`,
  positionalParams: true,
  page: (offset, limit) => `LIMIT ${limit} OFFSET ${offset}`,
  identifierCase: "preserve",
  defaultSchema: "main",
  defaultRow: null,
};
