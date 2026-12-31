// Traces: BASED-SQL-FORMAT
import { formatDialect, duckdb, mysql, postgresql, snowflake, sqlite, transactsql } from "sql-formatter";
import { isTrivia, keywordOf, lex, type DialectId, type Token } from "./lexer";

export interface FormatEdit {
  start: number;
  end: number;
  text: string;
}

export interface FormatResult {
  edits: FormatEdit[];
  /** 1-based first lines of the queries that stay as they are, because the formatter cannot read them. */
  skipped: number[];
}

const LIBRARY = { tsql: transactsql, postgres: postgresql, sqlite, mysql, snowflake, duckdb };

const QUERY = new Set(["SELECT", "INSERT", "UPDATE", "DELETE", "MERGE", "REPLACE", "WITH"]);
/** A query can start after one of these words. */
const BEFORE_QUERY = new Set(["", "BEGIN", "TRY", "CATCH", "ELSE", "AS", "THEN", "DO", "LOOP", "FOR", "EXPLAIN", "ANALYZE", "PLAN"]);
/** T-SQL needs no `;`, so one of these at the start of a line ends the query before it. */
const TSQL_NEXT = new Set([
  "DECLARE", "EXEC", "EXECUTE", "PRINT", "IF", "WHILE", "BEGIN", "RETURN", "CREATE", "ALTER", "DROP", "TRUNCATE", "COMMIT", "ROLLBACK",
  "THROW", "RAISERROR", "USE", "GOTO", "OPEN", "CLOSE", "DEALLOCATE", "WAITFOR", "BREAK", "CONTINUE", "GRANT", "REVOKE", "DENY", "SAVE", "DBCC",
]);
const SET_OPERATORS = new Set(["UNION", "ALL", "EXCEPT", "INTERSECT"]);
/** Words that keep the space before `(`. After every other word the text stays as the user wrote it. */
const SPACED = new Set([
  "IN", "VALUES", "AS", "ON", "AND", "OR", "NOT", "EXISTS", "OVER", "ANY", "ALL", "SOME", "FROM", "JOIN", "WHERE", "BY", "KEY", "REFERENCES",
  "UNIQUE", "CHECK", "USING", "UNION", "EXCEPT", "INTERSECT", "SELECT", "SET", "WITH", "OPTION", "OUTPUT", "RETURNING", "WHEN", "THEN", "ELSE",
  "HAVING", "LIMIT", "TOP", "DISTINCT", "LIKE", "BETWEEN", "IS", "FILTER", "GROUP", "WITHIN", "APPLY", "LATERAL",
]);
/** The library needs about 1 second for each 150,000 characters, and it blocks the window. */
const MAX_CHARS = 500_000;
const OPERATOR = /^[+\-*/<>=~!@#%^&|`?:.$]$/;

interface Range {
  first: number;
  last: number;
}

/** The queries in the text, as ranges of token numbers. Everything between them stays untouched. */
function queriesOf(sql: string, tokens: Token[], dialect: DialectId): Range[] {
  const out: Range[] = [];
  let open: { first: number; kind: string; verb: string; source: boolean; set: boolean } | null = null;
  let last = -1;
  let paren = 0;
  let cases = 0;
  let previous = "";
  let creates = false;
  const close = () => {
    if (open) out.push({ first: open.first, last });
    open = null;
    paren = cases = 0;
  };
  const next = (i: number) => tokens.slice(i + 1, i + 40).find((t) => !isTrivia(t));

  for (const [i, t] of tokens.entries()) {
    if (isTrivia(t)) continue;
    if (t.kind === "end" || t.kind === "go" || t.kind === "command") {
      close();
      previous = "";
      creates = false;
      continue;
    }
    const word = previous === "." ? "" : keywordOf(t);
    const hint = next(i)?.text === "(";
    if (open && paren === 0 && word) {
      const newLine = /\n[ \t]*$/.test(sql.slice(tokens[last]!.end, t.start));
      const q: NonNullable<typeof open> = open;
      if (word === "CASE") cases++;
      else if (word === "END" && cases > 0) cases--;
      else if (cases === 0 && (word === "END" || word === "ELSE")) close();
      else if (dialect === "tsql" && newLine && cases === 0) {
        const needsVerb = q.kind === "WITH" && !q.verb;
        const inMerge = q.verb === "MERGE" && (previous === "THEN" || previous === "UPDATE");
        if (TSQL_NEXT.has(word)) {
          if (!(q.verb === "INSERT" && !q.source && word.startsWith("EXEC"))) close();
        } else if (word === "SET") {
          if (!inMerge && !(q.verb === "UPDATE" && !q.set)) close();
        } else if (word === "FETCH") {
          if (previous !== "ROW" && previous !== "ROWS") close();
        } else if (word === "SELECT") {
          if (!SET_OPERATORS.has(previous) && !needsVerb && !(q.verb === "INSERT" && !q.source)) close();
        } else if (QUERY.has(word) && word !== "WITH" && word !== "REPLACE" && !needsVerb && !inMerge && previous !== "FOR" && !(word === "MERGE" && keywordOf(next(i)) === "JOIN")) close();
      }
    }
    if (!open && paren === 0) {
      const newLine = last < 0 || /\n[ \t]*$/.test(sql.slice(tokens[last]!.end, t.start));
      const startsHere = BEFORE_QUERY.has(previous) || (dialect === "tsql" && newLine);
      const table = previous === "" && word === "CREATE" && ["TABLE", "TEMP", "TEMPORARY"].includes(keywordOf(next(i)));
      if (table || (startsHere && (QUERY.has(word) || (dialect === "duckdb" && word === "FROM")) && !(hint && word !== "SELECT") && !(creates && previous === "FOR"))) {
        open = { first: i, kind: word, verb: "", source: false, set: false };
      }
      if (word === "CREATE") creates = true;
    }
    if (open && paren === 0) {
      if (!open.verb && QUERY.has(word) && word !== "WITH") open.verb = word;
      else if (word === "SELECT" || word === "VALUES" || word === "DEFAULT" || word.startsWith("EXEC")) open.source = true;
      else if (word === "SET") open.set = true;
    }
    if (t.text === "(") paren++;
    else if (t.text === ")") paren = Math.max(0, paren - 1);
    previous = word || t.text;
    last = i;
  }
  close();
  return out;
}

const words = (text: string) => text.replace(/\s+/g, " ").trim();
const isName = (t: Token) => t.kind !== "punct" && t.kind !== "comment";

/** `a=-1` is an operator and a sign. PostgreSQL and DuckDB can have an operator that ends in a sign. */
function splitsSign(from: Token[], i: number, dialect: DialectId): boolean {
  const [a, b, before] = [from[i - 1]!, from[i]!, from[i - 2]];
  if (b.text !== "-" && b.text !== "+") return false;
  if (dialect !== "postgres" && dialect !== "duckdb") return "=<>*/%".includes(a.text);
  return a.text === "=" && !(before && before.end === a.start && OPERATOR.test(before.text));
}

/** The original tokens with the library's line breaks. Null when the library changed more than space. */
function rewrite(sql: string, before: Token[], after: Token[], output: string, dialect: DialectId, indent: string): string | null {
  const from = before.filter((t) => t.kind !== "space");
  const to = after.filter((t) => t.kind !== "space");
  if (from.length !== to.length || from.some((t, i) => t.kind !== to[i]!.kind || words(t.text) !== words(to[i]!.text))) return null;
  let text = from[0]!.text;
  for (let i = 1; i < from.length; i++) {
    const [a, b] = [from[i - 1]!, from[i]!];
    const was = sql.slice(a.end, b.start);
    let gap = output.slice(to[i - 1]!.end, to[i]!.start);
    const keepsGlue =
      (OPERATOR.test(a.text) && OPERATOR.test(b.text) && !splitsSign(from, i, dialect)) ||
      (/^[@:$#.]$/.test(a.text) && isName(b)) ||
      ((/^[$#.]$/.test(b.text) || (dialect === "snowflake" && b.text === ":")) && isName(a)) ||
      (isName(a) && isName(b));
    if (keepsGlue && !was !== !gap) gap = was && " ";
    else if (b.text === "(" && isName(a) && !SPACED.has(keywordOf(a))) {
      // MySQL reads `count (*)` and `count(*)` in different ways.
      if (!was) gap = "";
      else if (dialect === "mysql" && !gap) gap = " ";
    } else if (b.text === "(" && dialect === "tsql" && ["WITH", "OPTION"].includes(keywordOf(a))) gap = " ";
    else if (dialect === "tsql" && keywordOf(b) === "WITH" && from[i + 1]?.text === "(") gap = " ";
    // PostgreSQL joins two strings only across a line break.
    if (a.kind === "string" && b.kind === "string" && was.includes("\n") && !gap.includes("\n")) gap = "\n";
    if (a.kind === "comment" && !a.text.startsWith("/*") && !gap.includes("\n")) gap = "\n";
    text += gap.replace(/\n/g, `\n${indent}`).replace(/[ \t]+(?=\n)/g, "") + b.text;
  }
  return text;
}

/** Edits that lay out each query of `range`, or of the whole text. Only space between tokens changes. */
export function formatSql(sql: string, dialect: DialectId, opts: { tabSize?: number; range?: { start: number; end: number } } = {}): FormatResult {
  const eol = sql.includes("\r\n") ? "\r\n" : "\n";
  const tokens = lex(sql, dialect);
  const result: FormatResult = { edits: [], skipped: [] };
  const tab = " ".repeat(opts.tabSize ?? 4);
  let indent = "";
  let budget = MAX_CHARS;
  for (const { first, last } of queriesOf(sql, tokens, dialect)) {
    const start = tokens[first]!.start;
    const end = tokens[last]!.end;
    if (opts.range && (end < opts.range.start || start > opts.range.end)) continue;
    const query = sql.slice(start, end);
    let k = first - 1;
    while (k >= 0 && isTrivia(tokens[k]!)) k--;
    const before = tokens[k];
    const line = sql.lastIndexOf("\n", start - 1) + 1;
    // Another statement or a BEGIN on the same line: this query gets its own line.
    const shares = !!before && before.end > line;
    if (!shares) indent = /^[ \t]*/.exec(sql.slice(line, start))![0];
    else if (before.kind !== "end") indent = /^[ \t]*/.exec(sql.slice(line))![0] + tab;
    let text: string | null = null;
    budget -= query.length;
    if (budget >= 0) try {
      const output = formatDialect(query, { dialect: LIBRARY[dialect], tabWidth: opts.tabSize ?? 4, expressionWidth: 80 });
      text = rewrite(sql, tokens.slice(first, last + 1), lex(output, dialect), output, dialect, indent);
    } catch {
      // The library cannot read this query.
    }
    if (text === null) result.skipped.push(sql.slice(0, start).split("\n").length);
    else {
      if (eol === "\r\n") text = text.replace(/\r?\n/g, eol);
      const from = shares && !sql.slice(before.end, start).trim() ? before.end : start;
      if (from !== start) text = eol + indent + text;
      if (text !== sql.slice(from, end)) result.edits.push({ start: from, end, text });
      const closing = /^\s*;?([ \t]*)END\b/i.exec(sql.slice(end, end + 200));
      if (closing && !sql.slice(end, end + closing[0].length).includes("\n")) {
        const at = end + closing[0].length - 3;
        indent = indent.slice(0, Math.max(0, indent.length - tab.length));
        result.edits.push({ start: at - closing[1]!.length, end: at, text: eol + indent });
      }
    }
  }
  return result;
}

export function applyEdits(sql: string, edits: FormatEdit[]): string {
  let out = "";
  let at = 0;
  for (const e of edits) {
    out += sql.slice(at, e.start) + e.text;
    at = e.end;
  }
  return out + sql.slice(at);
}

/** Where a cursor at `offset` belongs after a change of whitespace. */
export function moveOffset(before: string, after: string, offset: number): number {
  let left = before.slice(0, offset).replace(/\s/g, "").length;
  let at = 0;
  while (left > 0 && at < after.length) if (/\S/.test(after[at++]!)) left--;
  return at;
}
