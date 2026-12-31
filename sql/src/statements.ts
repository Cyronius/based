// Traces: BASED-SQL-LEX, BASED-RUN-SCOPE, BASED-BATCH-GO, BASED-APPROVAL-RISK, BASED-AGENT-RUNQUERY
import { isTrivia, keywordOf, LEX_RULES, lex, nameOf, type DialectId, type Token } from "./lexer";

interface Span {
  /** Where the previous statement's terminator ended. */
  start: number;
  /** Just past a `;`; before a GO line or a custom delimiter. */
  end: number;
  tokens: Token[];
}

const NOT_BLOCK_AFTER_BEGIN = new Set([
  "TRAN", "TRANSACTION", "WORK", "DISTRIBUTED", "DIALOG", "CONVERSATION",
  "DEFERRED", "IMMEDIATE", "EXCLUSIVE", "ISOLATION", "READ", "NAME",
]);

function spansOf(sql: string, dialect: DialectId): Span[] {
  const rules = LEX_RULES[dialect];
  const tokens = lex(sql, dialect);
  const spans: Span[] = [];
  let span: Span = { start: 0, end: 0, tokens: [] };
  let paren = 0;
  let block = 0;
  const close = (end: number, next: number) => {
    span.end = end;
    spans.push(span);
    span = { start: next, end: next, tokens: [] };
    paren = 0;
    block = 0;
  };
  const after = (i: number): Token | undefined => {
    for (let k = i + 1; k < tokens.length; k++) if (!isTrivia(tokens[k]!)) return tokens[k];
    return undefined;
  };
  let previous = "";
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind === "go" || t.kind === "command") {
      close(t.start, t.end);
      continue;
    }
    if (t.kind === "end" && (t.text !== ";" || (paren === 0 && block === 0))) {
      const own = t.text === ";";
      if (own) span.tokens.push(t);
      close(own ? t.end : t.start, t.end);
      continue;
    }
    span.tokens.push(t);
    if (isTrivia(t)) continue;
    if (t.text === "(") paren++;
    else if (t.text === ")") paren = Math.max(0, paren - 1);
    else if (rules.blocks && previous !== ".") {
      const word = keywordOf(t);
      if (word === "CASE" && previous !== "END") block++;
      else if (word === "END") {
        if (!rules.endWords?.includes(keywordOf(after(i)))) block = Math.max(0, block - 1);
      } else if (word === "BEGIN") {
        const next = after(i);
        if (next && next.kind !== "end" && next.kind !== "go" && !NOT_BLOCK_AFTER_BEGIN.has(keywordOf(next))) block++;
      }
    }
    previous = t.kind === "word" ? t.text.toUpperCase() : t.text;
  }
  span.end = sql.length;
  spans.push(span);
  return spans;
}

function isBlank(span: Span): boolean {
  return span.tokens.every((t) => isTrivia(t) || t.kind === "end");
}

/** 1-based line of an offset. Offsets must come in ascending order. */
function lineCounter(sql: string): (offset: number) => number {
  let line = 1;
  let next = sql.indexOf("\n");
  return (offset) => {
    for (; next >= 0 && next < offset; next = sql.indexOf("\n", next + 1)) line++;
    return line;
  };
}

export interface Statement {
  /** The statement with its leading comments, without its terminator. */
  text: string;
  start: number;
  /** 1-based line of the first token that is not a comment. */
  line: number;
  /** Offset just past the terminator before it. */
  offset: number;
}

/** Every statement that holds more than comments, in order. */
export function splitStatements(sql: string, dialect: DialectId): Statement[] {
  const lineAt = lineCounter(sql);
  return spansOf(sql, dialect)
    .filter((s) => !isBlank(s))
    .map((s) => {
      const real = s.tokens.filter((t) => !isTrivia(t) && t.kind !== "end");
      const body = s.tokens.filter((t) => t.kind !== "end" || t.start < real.at(-1)!.start);
      const first = body.find((t) => t.kind !== "space")!;
      return { text: sql.slice(first.start, real.at(-1)!.end), start: first.start, line: lineAt(real[0]!.start), offset: s.start };
    });
}

/** Batches as SQL Server receives them, with the 1-based line where each one starts. */
export function splitBatches(sql: string): Array<{ text: string; startLine: number }> {
  const batches: Array<{ text: string; startLine: number }> = [];
  const lineAt = lineCounter(sql);
  let start = 0;
  const add = (end: number) => {
    const raw = sql.slice(start, end);
    const text = raw.trim();
    if (text) batches.push({ text, startLine: lineAt(start + raw.length - raw.trimStart().length) });
  };
  for (const t of lex(sql, "tsql")) {
    if (t.kind !== "go") continue;
    add(t.start);
    start = t.end;
  }
  add(sql.length);
  return batches;
}

/** The statement the cursor belongs to, without surrounding whitespace, or null when there is none.
 *  A cursor just past a `;` belongs to that statement; one in a blank stretch belongs to the next
 *  statement, or to the previous one at the end of the text. */
export function statementAt(sql: string, offset: number, dialect: DialectId): { start: number; end: number } | null {
  const spans = spansOf(sql, dialect);
  let idx = spans.findIndex((s) => offset >= s.start && offset <= s.end);
  if (idx < 0) idx = spans.length - 1;
  if (idx > 0 && /^[ \t]*$/.test(sql.slice(spans[idx]!.start, offset))) idx--;
  const pick = (k: number) => (k >= 0 && k < spans.length && !isBlank(spans[k]!) ? k : -1);
  let chosen = pick(idx);
  for (let k = idx + 1; chosen < 0 && k < spans.length; k++) chosen = pick(k);
  for (let k = idx - 1; chosen < 0 && k >= 0; k--) chosen = pick(k);
  if (chosen < 0) return null;
  const { start, end } = spans[chosen]!;
  const text = sql.slice(start, end);
  return { start: start + text.length - text.trimStart().length, end: start + text.trimEnd().length };
}

// --- read-only check ---

// `INTO` catches `SELECT … INTO`.
const WRITES = [
  "INSERT", "UPDATE", "DELETE", "MERGE", "UPSERT", "INTO",
  "DROP", "CREATE", "ALTER", "TRUNCATE", "RENAME",
  "EXEC", "EXECUTE",
  "GRANT", "REVOKE", "DENY",
  "BACKUP", "RESTORE", "BULK", "WRITETEXT", "UPDATETEXT",
];
// T-SQL starts a new statement with no `;`, so these count anywhere, not only at a statement's start.
const TSQL_WRITES = ["TRIGGER", "COMMIT", "ROLLBACK", "KILL", "SHUTDOWN", "DBCC", "RECONFIGURE"];
const MUTATING = new Set(WRITES);
const TSQL_MUTATING = new Set([...WRITES, ...TSQL_WRITES]);

/** Text that an engine could read differently than the lexer does. */
function isUnclear(t: Token, next: Token | undefined): boolean {
  if (t.unclosed) return true;
  if (t.kind === "space") return /[^ \t\r\n]|\r(?!\n)/.test(t.text);
  if (t.kind === "comment") return /^\/\*(?:M?!|[\s\S]*\/\*)/.test(t.text) || /[\u0085\u2028\u2029]/.test(t.text);
  if (t.kind === "punct") return /[^\x20-\x7e]/.test(t.text);
  // T-SQL runs `1DELETE` as `1 DELETE`.
  return t.kind === "number" && (next?.kind === "word" || next?.kind === "number" || next?.kind === "string");
}

const QUERY_STARTS = new Set(["SELECT", "WITH"]);
/** More first words that write nothing. SQLite's PRAGMA can write, but the file is open read-only. */
const READ_STARTS: Record<DialectId, string[]> = {
  tsql: ["DECLARE", "SET", "PRINT", "IF", "ELSE", "WHILE", "BEGIN", "END", "RETURN", "BREAK", "CONTINUE", "WAITFOR", "RAISERROR", "THROW", "USE"],
  postgres: ["SHOW", "EXPLAIN", "VALUES", "TABLE"],
  sqlite: ["EXPLAIN", "VALUES", "PRAGMA"],
  mysql: ["SHOW", "EXPLAIN", "DESCRIBE", "DESC", "VALUES", "TABLE"],
  snowflake: ["SHOW", "EXPLAIN", "DESCRIBE", "DESC", "LIST", "LS"],
  duckdb: ["SHOW", "EXPLAIN", "DESCRIBE", "DESC", "SUMMARIZE", "VALUES", "TABLE", "FROM"],
};

export interface FoundWrite {
  /** Empty when the text is not clear enough to judge. */
  word: string;
  line: number;
}

function scanReads(sql: string, dialect: DialectId, starts: Set<string>): { write: FoundWrite | null; count: number } {
  const mutating = dialect === "tsql" ? TSQL_MUTATING : MUTATING;
  const tokens = lex(sql, dialect);
  let first = "";
  let count = 0;
  const found = (t: Token, word: string) => ({ write: { word, line: lineCounter(sql)(t.start) }, count });
  for (const [i, t] of tokens.entries()) {
    if (isUnclear(t, tokens[i + 1])) return found(t, "");
    if (isTrivia(t)) continue;
    if (t.kind === "command") return found(t, t.text.trim().split(/\s/)[0]!);
    // Snowflake's `->>` starts another statement.
    if (t.kind === "end" || t.kind === "go" || (dialect === "snowflake" && t.text === ">" && sql.slice(t.start - 2, t.end) === "->>")) {
      first = "";
      continue;
    }
    const word = keywordOf(t);
    if (!first) {
      if (t.text === "(") continue;
      if (!starts.has(word)) return found(t, word || t.text);
      first = word;
      count++;
    } else if (mutating.has(word) && !(dialect === "mysql" && first === "SHOW")) return found(t, word);
  }
  return { write: null, count };
}

/** True only when every statement leads with SELECT or WITH and writes nothing. Unclear text is
 *  not read-only. A function that writes still passes: only the engine can refuse that. */
export function isReadOnly(sql: string, dialect: DialectId): boolean {
  const { write, count } = scanReads(sql, dialect, QUERY_STARTS);
  return !write && count > 0;
}

/** The first word that writes, for a read-only connection. Wider than `isReadOnly`: a person can
 *  also run SHOW, EXPLAIN, DECLARE, and the like. */
export function findWrite(sql: string, dialect: DialectId): FoundWrite | null {
  return scanReads(sql, dialect, new Set([...QUERY_STARTS, ...READ_STARTS[dialect]])).write;
}

/** The first keyword of the text after comments, `;`, and opening parentheses, in upper case. */
export function firstKeyword(sql: string, dialect: DialectId): string {
  return keywordOf(lex(sql, dialect).find((t) => !isTrivia(t) && t.text !== "(" && t.kind !== "end"));
}

// --- approval risk ---

export type StatementKind = "SELECT" | "INSERT" | "UPDATE" | "DELETE" | "MERGE" | "TRUNCATE" | "DROP" | "ALTER" | "CREATE" | "EXEC" | "OTHER";

export interface StatementInfo {
  kind: StatementKind;
  /** The object after UPDATE, DELETE [FROM], TRUNCATE [TABLE], or DROP <type>, when it parses. */
  table?: string;
  /** An UPDATE or DELETE with no top-level WHERE, TOP, or LIMIT: it changes every row. */
  noWhere: boolean;
}

const VERBS = new Set(["SELECT", "INSERT", "UPDATE", "DELETE", "MERGE", "TRUNCATE", "DROP", "ALTER", "CREATE", "EXEC", "EXECUTE"]);
const SPLIT_VERBS = new Set([...VERBS].filter((v) => v !== "SELECT"));
const CTE_VERBS = new Set(["INSERT", "UPDATE", "DELETE", "MERGE"]);
// MERGE's WHEN clauses and a CREATE or ALTER body hold verbs that are part of the same statement.
const NO_SPLIT_AFTER = new Set(["MERGE", "CREATE", "ALTER"]);

function skipParens(toks: Token[], open: number): number {
  let depth = 0;
  for (let i = open; i < toks.length; i++) {
    if (toks[i]!.text === "(") depth++;
    else if (toks[i]!.text === ")" && --depth === 0) return i + 1;
  }
  return toks.length;
}

function describeSegment(toks: Token[]): StatementInfo {
  let at = 0;
  while (at < toks.length && !VERBS.has(keywordOf(toks[at]))) at = toks[at]!.text === "(" && at > 0 ? skipParens(toks, at) : at + 1;
  if (at >= toks.length) return { kind: "OTHER", noWhere: false };
  const verb = keywordOf(toks[at]);
  const kind = (verb === "EXECUTE" ? "EXEC" : verb) as StatementKind;
  let i = at + 1;
  let limited = false;
  if (keywordOf(toks[i]) === "TOP") {
    limited = true;
    i = toks[i + 1]?.text === "(" ? skipParens(toks, i + 1) : i + 1;
  }
  if (kind === "UPDATE" && keywordOf(toks[i]) === "STATISTICS") return { kind: "OTHER", noWhere: false };
  if (kind === "UPDATE" && keywordOf(toks[i]) === "OR") i += 2;
  if (kind === "DELETE" && keywordOf(toks[i]) === "FROM") i++;
  if ((kind === "UPDATE" || kind === "DELETE") && keywordOf(toks[i]) === "ONLY") i++;
  if (kind === "TRUNCATE" && keywordOf(toks[i]) === "TABLE") i++;
  if (kind === "DROP") {
    i++;
    if (keywordOf(toks[i]) === "IF" && keywordOf(toks[i + 1]) === "EXISTS") i += 2;
  }
  const parts: string[] = [];
  while (toks[i]?.kind === "word" || toks[i]?.kind === "ident") {
    parts.push(nameOf(toks[i]!));
    if (toks[i + 1]?.text !== ".") break;
    i += 2;
  }
  const table = parts.length > 0 && !(parts.length === 1 && VERBS.has(parts[0]!.toUpperCase())) ? parts.join(".") : undefined;
  let noWhere = false;
  if ((kind === "UPDATE" || kind === "DELETE") && !limited) {
    noWhere = true;
    for (let k = at + 1; k < toks.length && noWhere; ) {
      const word = keywordOf(toks[k]);
      if (word === "WHERE" || word === "LIMIT") noWhere = false;
      k = toks[k]!.text === "(" ? skipParens(toks, k) : k + 1;
    }
  }
  return { kind, ...(table ? { table } : {}), noWhere };
}

/** One entry per statement, plus one per writing CTE. T-SQL also splits at a new top-level verb. */
export function describeStatements(sql: string, dialect: DialectId): StatementInfo[] {
  const out: StatementInfo[] = [];
  for (const span of spansOf(sql, dialect)) {
    const toks = span.tokens.filter((t) => !isTrivia(t));
    let seg: Token[] = [];
    let kind = "";
    let depth = 0;
    const flush = () => {
      if (seg.some((t) => t.kind !== "end")) out.push(describeSegment(seg));
      seg = [];
      kind = "";
    };
    for (const [i, t] of toks.entries()) {
      if (t.text === "(") {
        depth++;
        if (CTE_VERBS.has(keywordOf(toks[i + 1])) && toks[i + 2]?.text !== "(") out.push(describeSegment(toks.slice(i + 1, skipParens(toks, i) - 1)));
      } else if (t.text === ")") depth = Math.max(0, depth - 1);
      const w = keywordOf(t);
      if (dialect === "tsql" && depth === 0 && kind && SPLIT_VERBS.has(w) && !NO_SPLIT_AFTER.has(kind) && !(kind === "INSERT" && (w === "EXEC" || w === "EXECUTE"))) flush();
      if (depth === 0 && !kind && VERBS.has(w)) kind = w;
      seg.push(t);
    }
    flush();
  }
  return out;
}

/** Statements that remove data or objects: DROP, TRUNCATE, DELETE, and an UPDATE with no WHERE. */
export function isDestructive(s: StatementInfo): boolean {
  return s.kind === "DROP" || s.kind === "TRUNCATE" || s.kind === "DELETE" || (s.kind === "UPDATE" && s.noWhere);
}

// Traces: BASED-EXPLORER-REFRESH
/** True when the text can add, change, or remove an object that the explorer lists. */
export function changesObjects(sql: string, dialect: DialectId): boolean {
  if (describeStatements(sql, dialect).some((s) => s.kind === "CREATE" || s.kind === "ALTER" || s.kind === "DROP")) return true;
  const words = lex(sql, dialect).filter((t) => !isTrivia(t));
  return words.some((t, i) => {
    const word = nameOf(t).toUpperCase();
    if (word === "SP_RENAME") return dialect === "tsql";
    const first = i === 0 || words[i - 1]!.kind === "end" || words[i - 1]!.kind === "go";
    if (word === "RENAME" || word === "UNDROP") return first;
    // SELECT ... INTO makes a table.
    return word === "INTO" && (dialect === "tsql" || dialect === "postgres") && !["INSERT", "MERGE"].includes(keywordOf(words[i - 1]));
  });
}
