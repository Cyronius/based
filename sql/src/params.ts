// Traces: BASED-QUERY-PARAMS
import { isTrivia, keywordOf, lex, type DialectId, type Token } from "./lexer";
import { splitBatches, splitStatements } from "./statements";

export type ParamValue = string | number | null;
export type ParamValues = Record<string, ParamValue>;

interface ParamRef {
  /** Without its marker, or null for a bare `?`. */
  name: string | null;
  start: number;
  end: number;
}

/** Markers that the engine itself knows. `:name` works in every dialect. */
const MARKERS: Record<DialectId, string> = { tsql: "", postgres: "$", sqlite: "$@?", mysql: "?", snowflake: "?", duckdb: "$?" };

/** Placeholders in these belong to the object or the prepared statement, not to this run. */
const NO_PARAMS = new Set(["CREATE", "ALTER", "PREPARE", "DO"]);
const SNOWFLAKE_BLOCKS = new Set(["BEGIN", "DECLARE", "EXECUTE"]);
const ROUTINES = new Set(["PROC", "PROCEDURE", "FUNCTION", "TRIGGER", "VIEW"]);
const TSQL_VERBS = new Set(["SELECT", "SET", "INSERT", "UPDATE", "DELETE", "MERGE", "WITH", "IF", "WHILE", "BEGIN", "PRINT", "RETURN", "DECLARE", "EXEC", "EXECUTE"]);

/** `@name` in T-SQL: not a declared variable, and not the argument name in `EXEC p @name = 1`. */
function tsqlRefs(tokens: Token[]): Token[] {
  const real = tokens.filter((t) => !isTrivia(t));
  const declared = new Set<string>();
  const used: Token[] = [];
  let state = "";
  let depth = 0;
  for (const [i, t] of real.entries()) {
    const word = keywordOf(t);
    if (t.kind === "end") state = "";
    else if (depth === 0 && TSQL_VERBS.has(word)) state = word === "EXECUTE" ? "EXEC" : word;
    if ((word === "CREATE" || word === "ALTER") && real.slice(i + 1, i + 4).some((n) => ROUTINES.has(keywordOf(n)))) return [];
    if (t.text === "(") depth++;
    else if (t.text === ")") depth = Math.max(0, depth - 1);
    if (t.kind !== "word" || !t.text.startsWith("@") || t.text.startsWith("@@")) continue;
    const previous = real[i - 1];
    if (state === "DECLARE" && depth === 0 && (previous?.text === "," || keywordOf(previous) === "DECLARE")) declared.add(t.text.toLowerCase());
    else if (!(state === "EXEC" && depth === 0 && real[i + 1]?.text === "=")) used.push(t);
  }
  return used.filter((t) => !declared.has(t.text.toLowerCase()));
}

/** The placeholders of one statement, or of one batch in T-SQL. */
function refsOf(sql: string, dialect: DialectId): ParamRef[] {
  const tokens = lex(sql, dialect);
  if (dialect !== "tsql") {
    const first = keywordOf(tokens.find((t) => !isTrivia(t)));
    if (NO_PARAMS.has(first) || (dialect === "snowflake" && SNOWFLAKE_BLOCKS.has(first))) return [];
  }
  const refs: ParamRef[] = [];
  for (const [i, t] of tokens.entries()) {
    if (t.kind !== "punct") continue;
    const before = tokens[i - 1];
    const next = tokens[i + 1];
    const named = next && next.start === t.end && (next.kind === "word" || (next.kind === "number" && /^\d+$/.test(next.text))) ? next : null;
    if (t.text === ":") {
      // `a::int`, `a[1:n]`, `col:path`, and `{'a':b}` have something before the colon.
      const free = !before || isTrivia(before) || before.kind === "end" || (before.kind === "punct" && !":[]){}".includes(before.text));
      if (free && named?.kind === "word") refs.push({ name: named.text, start: t.start, end: named.end });
    } else if (MARKERS[dialect].includes(t.text)) {
      if (named && (t.text !== "?" || (dialect === "sqlite" && named.kind === "number"))) refs.push({ name: named.text, start: t.start, end: named.end });
      else if (t.text === "?") refs.push({ name: null, start: t.start, end: t.end });
    }
  }
  if (dialect === "tsql") {
    for (const t of tsqlRefs(tokens)) refs.push({ name: t.text.slice(1), start: t.start, end: t.end });
    refs.sort((a, b) => a.start - b.start);
  }
  return refs;
}

/** Bare `?` marks count through the whole run, so their names do too. */
function namer(): (ref: ParamRef) => string {
  let marks = 0;
  return (ref) => ref.name ?? `?${++marks}`;
}

/** The values that a run needs, in order. Names that differ only in case are one name. */
export function paramNames(sql: string, dialect: DialectId): string[] {
  const nameFor = namer();
  const names = new Map<string, string>();
  const parts = dialect === "tsql" ? splitBatches(sql) : splitStatements(sql, dialect);
  for (const part of parts) {
    for (const ref of refsOf(part.text, dialect)) {
      const name = nameFor(ref);
      if (!names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
    }
  }
  return [...names.values()];
}

export interface BoundSql {
  text: string;
  /** In the order of the engine's placeholders. */
  values: Array<{ name: string; value: ParamValue }>;
}

const PLACEHOLDERS: Record<DialectId, (name: string, index: number) => string> = {
  tsql: (name) => `@${name}`,
  postgres: (_name, index) => `$${index}`,
  duckdb: (_name, index) => `$${index}`,
  sqlite: (_name, index) => `?${index}`,
  mysql: () => "?",
  snowflake: () => "?",
};

/** Puts the engine's own placeholders in each statement (T-SQL: batch) of a run, in the order they
 *  run. `write` gives literal text instead. A shorter placeholder gets spaces, so error positions stay right. */
export function createBinder(dialect: DialectId, params: ParamValues | undefined, write?: (value: ParamValue) => string): (sql: string) => BoundSql {
  if (!params) return (text) => ({ text, values: [] });
  const known = new Map(Object.entries(params).map(([name, value]) => [name.toLowerCase(), value]));
  const nameFor = namer();
  const repeats = dialect === "snowflake" || dialect === "mysql";
  return (sql) => {
    const values: BoundSql["values"] = [];
    let text = "";
    let at = 0;
    for (const ref of refsOf(sql, dialect)) {
      const name = nameFor(ref).toLowerCase();
      if (!known.has(name)) continue;
      const value = known.get(name)!;
      let index = values.findIndex((v) => v.name === name);
      if (index < 0 || repeats) index = values.push({ name, value }) - 1;
      const mark = write ? write(value) : PLACEHOLDERS[dialect](name, index + 1);
      text += sql.slice(at, ref.start) + mark.padEnd(ref.end - ref.start);
      at = ref.end;
    }
    return { text: text + sql.slice(at), values };
  };
}

/** A typed value: a plain number is a number, everything else is text. `007` and long digits stay text. */
export function guessValue(text: string): ParamValue {
  return /^-?(0|[1-9]\d*)(\.\d+)?$/.test(text) && text.replace(/\D/g, "").length <= 15 ? Number(text) : text;
}
