// Traces: BASED-UI-READONLY-MIRROR, BASED-TAB-AUTONAME-DERIVE, BASED-RUN-SCOPE
// SQL text helpers for the webview. The stripper and isReadOnly mirror core/src/db/classify.ts
// (the webview never imports Bun-flavored core modules — see ui/src/api/types.ts).

// One pass, so a `--` inside a string or a quote inside a comment cannot hide the SQL after it.
export function stripCommentsAndStrings(sql: string): string {
  return sql.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|\[(?:[^\]]|\]\])*\]|\/\*[\s\S]*?\*\/|--[^\n\r]*/g, (m) =>
    m[0] === "'" ? "''" : m[0] === '"' ? '""' : m[0] === "[" ? m : " ",
  );
}

export type Tok = { ident: boolean; v: string };

/** Words, [bracketed] identifiers, and the punctuation the walker cares about; everything
 *  else (operators, numbers, leftover quote pairs) is irrelevant to naming and dropped. */
export function tokenize(sql: string): Tok[] {
  const toks: Tok[] = [];
  const re = /\[[^\]]*\]|[A-Za-z_@#$][A-Za-z0-9_@#$]*|[(),;.=]/g;
  for (const m of sql.matchAll(re)) {
    const v = m[0]!;
    toks.push(v.startsWith("[") ? { ident: true, v: v.slice(1, -1) } : { ident: false, v });
  }
  return toks;
}

// `INTO` catches `SELECT … INTO`; COMMIT and ROLLBACK could end the user's own transaction.
const MUTATING = new Set([
  "INSERT", "UPDATE", "DELETE", "MERGE", "UPSERT", "INTO",
  "DROP", "CREATE", "ALTER", "TRUNCATE", "RENAME", "TRIGGER",
  "EXEC", "EXECUTE",
  "GRANT", "REVOKE", "DENY",
  "BACKUP", "RESTORE", "BULK", "WRITETEXT", "UPDATETEXT",
  "COMMIT", "ROLLBACK", "KILL", "SHUTDOWN", "DBCC", "RECONFIGURE",
]);

const LINE_END = String.raw`\r\n\u0085\u2028\u2029`;
const DOUBLE_QUOTED = String.raw`"[^"]*(?:""[^"]*)*"`;
const PLAIN_STRING = String.raw`'[^']*(?:''[^']*)*'`;
const ESCAPED_STRING = String.raw`'(?:[^'\\]|\\[\s\S]|'')*'`;
const DOLLAR_TAG = String.raw`\$(?:[A-Za-z_\u0080-\u{10ffff}][\w\u0080-\u{10ffff}]*)?\$`;

// Fails closed on unclosed or nested literals, and on a word glued to a number (T-SQL runs `1DELETE`).
function reading(o: { line: string; literals: string[]; unclosed: string; nameChars: string }): RegExp {
  const name = String.raw`\p{L}\p{M}\p{N}_$` + o.nameChars;
  return new RegExp(
    [
      String.raw`(?<skip>[ \t\n]+|\r\n|(?:${o.line})[^${LINE_END}]*|\/\*(?:(?!\/\*|\*\/)[\s\S])*\*\/)`,
      `(?<literal>${o.literals.join("|")})`,
      String.raw`(?<refuse>${o.unclosed}|["']|\/\*)`,
      String.raw`(?<word>[\p{L}_${o.nameChars}][${name}]*)`,
      String.raw`(?<number>(?:0[xX][0-9a-fA-F]*|[\d_]+(?:\.[\d_]*)?(?:[eE](?:\d+|[+\-]\d+))?)(?![${name}.]))`,
      String.raw`(?<glued>\d|[^\x20-\x7e])`,
      String.raw`(?<other>[\s\S])`,
    ].join("|"),
    "gu",
  );
}

const TSQL = reading({ line: "--", literals: [PLAIN_STRING, DOUBLE_QUOTED, String.raw`\[[^\]]*(?:\]\][^\]]*)*\]`], unclosed: String.raw`\[`, nameChars: "@#" });
const SNOWFLAKE = reading({ line: String.raw`--|\/\/`, literals: [ESCAPED_STRING, DOUBLE_QUOTED, String.raw`\$\$[\s\S]*?\$\$`], unclosed: String.raw`\$\$`, nameChars: "" });
// An E'' string can continue as a second quoted part, which keeps the escapes; that form is refused.
const DUCKDB = reading({
  line: "--",
  literals: [
    String.raw`[eE]${ESCAPED_STRING}(?!(?:\s|--[^\n]*(?:\n|$)|\/\*(?:(?!\*\/)[\s\S])*\*\/)*')`,
    PLAIN_STRING,
    DOUBLE_QUOTED,
    String.raw`(?<tag>${DOLLAR_TAG})[\s\S]*?\k<tag>`,
  ],
  unclosed: String.raw`[eE]'|${DOLLAR_TAG}`,
  nameChars: "",
});

// The number of statements when each one is a pure read; -1 otherwise.
function countReads(sql: string, engine: RegExp): number {
  let count = 0;
  let atStart = true;
  for (const { groups, 0: text } of sql.matchAll(engine)) {
    const g = groups!;
    if (g.skip !== undefined) continue;
    if (g.refuse !== undefined || g.glued !== undefined) return -1;
    if (text === ";") {
      atStart = true;
      continue;
    }
    const word = g.word?.toUpperCase();
    if (atStart) {
      if (text === "(") continue;
      if (word !== "SELECT" && word !== "WITH") return -1;
      atStart = false;
      count++;
    } else if (word !== undefined && MUTATING.has(word)) return -1;
  }
  return count;
}

// Mirrors core/src/db/batch.ts, which decides what SQL Server receives.
function splitBatches(sql: string): string[] {
  const batches: string[][] = [[]];
  for (const line of sql.split(/\r?\n/)) {
    if (/^\s*go\s*(?:--.*)?$/i.test(line)) batches.push([]);
    else batches.at(-1)!.push(line);
  }
  return batches.map((lines) => lines.join("\n"));
}

// The engine is not known here, so the text must be a pure read under every engine's quoting rules.
export function isReadOnly(sql: string): boolean {
  if (countReads(sql, SNOWFLAKE) < 1 || countReads(sql, DUCKDB) < 1) return false;
  // SQL Server receives each GO batch on its own, even when the GO line is inside a string.
  return splitBatches(sql).every((batch) => countReads(batch, TSQL) >= 0);
}

const GO_LINE = /^[ \t]*go[ \t]*(?:--[^\n\r]*)?$/i;
const NOT_BLOCK_AFTER_BEGIN = new Set(["TRAN", "TRANSACTION", "DISTRIBUTED", "DIALOG", "CONVERSATION"]);

/** BASED-RUN-SCOPE: character spans of each statement, split at depth-0 `;` and at GO
 *  lines. Strings, [identifiers], and comments are skipped; BEGIN/CASE…END count as depth so a
 *  `;` inside a procedure body does not split it. Each span ends just past its `;`. */
function statementSpans(sql: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  let start = 0;
  let paren = 0;
  let block = 0;
  let i = 0;
  let lineStart = true;
  const n = sql.length;
  while (i < n) {
    if (lineStart) {
      const eol = sql.slice(i).search(/\r?\n|$/);
      const line = sql.slice(i, i + eol);
      if (GO_LINE.test(line)) {
        spans.push({ start, end: i });
        i += eol;
        start = i;
        paren = 0;
        block = 0;
        continue;
      }
      lineStart = false;
    }
    const c = sql[i]!;
    const next = sql[i + 1];
    if (c === "\n") {
      lineStart = true;
      i++;
    } else if (c === "-" && next === "-") {
      while (i < n && sql[i] !== "\n") i++;
    } else if (c === "/" && next === "*") {
      const close = sql.indexOf("*/", i + 2);
      i = close < 0 ? n : close + 2;
    } else if (c === "'" || c === '"' || c === "[") {
      const closeCh = c === "[" ? "]" : c;
      i++;
      while (i < n) {
        if (sql[i] === closeCh) {
          if (sql[i + 1] === closeCh) i += 2;
          else break;
        } else i++;
      }
      i++;
    } else if (c === "(") {
      paren++;
      i++;
    } else if (c === ")") {
      paren = Math.max(0, paren - 1);
      i++;
    } else if (c === ";") {
      i++;
      if (paren === 0 && block === 0) {
        spans.push({ start, end: i });
        start = i;
      }
    } else if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_@#$]*/.exec(sql.slice(i, i + 128))!;
      const word = m[0].toUpperCase();
      i += m[0].length;
      if (word === "CASE") block++;
      else if (word === "END") block = Math.max(0, block - 1);
      else if (word === "BEGIN") {
        const after = /^\s*([A-Za-z_]+)/.exec(sql.slice(i, i + 64))?.[1]?.toUpperCase() ?? "";
        if (!NOT_BLOCK_AFTER_BEGIN.has(after)) block++;
      }
    } else i++;
  }
  spans.push({ start, end: n });
  return spans;
}

function isBlank(text: string): boolean {
  return stripCommentsAndStrings(text).trim() === "";
}

/** The statement the cursor at `offset` belongs to, trimmed of surrounding whitespace, or null when
 *  the text has no statement. A cursor just past a `;` belongs to that statement; a cursor in a
 *  blank stretch belongs to the next statement, or to the previous one at the end of the text. */
export function statementAt(sql: string, offset: number): { start: number; end: number } | null {
  const spans = statementSpans(sql);
  let idx = spans.findIndex((s) => offset >= s.start && offset <= s.end);
  if (idx < 0) idx = spans.length - 1;
  // Trailing spaces after a `;` on the same line still belong to that statement.
  if (idx > 0 && /^[ \t]*$/.test(sql.slice(spans[idx]!.start, offset))) idx--;
  const pick = (k: number) => (k >= 0 && k < spans.length && !isBlank(sql.slice(spans[k]!.start, spans[k]!.end)) ? k : -1);
  let chosen = pick(idx);
  for (let k = idx + 1; chosen < 0 && k < spans.length; k++) chosen = pick(k);
  for (let k = idx - 1; chosen < 0 && k >= 0; k--) chosen = pick(k);
  if (chosen < 0) return null;
  const span = spans[chosen]!;
  const text = sql.slice(span.start, span.end);
  const lead = text.length - text.trimStart().length;
  const trail = text.length - text.trimEnd().length;
  return { start: span.start + lead, end: span.end - trail };
}

export type StatementKind = "SELECT" | "INSERT" | "UPDATE" | "DELETE" | "MERGE" | "TRUNCATE" | "DROP" | "ALTER" | "CREATE" | "EXEC" | "OTHER";

export interface StatementInfo {
  kind: StatementKind;
  /** Target object after UPDATE / DELETE [FROM] / TRUNCATE TABLE / DROP <type>, when it parses. */
  table?: string;
  /** UPDATE or DELETE with no top-level WHERE (and no TOP): it changes every row. */
  noWhere: boolean;
}

const VERBS = new Set(["SELECT", "INSERT", "UPDATE", "DELETE", "MERGE", "TRUNCATE", "DROP", "ALTER", "CREATE", "EXEC", "EXECUTE"]);
const SPLIT_VERBS = new Set(["INSERT", "UPDATE", "DELETE", "MERGE", "TRUNCATE", "DROP", "ALTER", "CREATE", "EXEC", "EXECUTE"]);
// MERGE's WHEN clauses and a CREATE/ALTER body hold verbs that are part of the same statement.
const NO_SPLIT_AFTER = new Set(["MERGE", "CREATE", "ALTER"]);

const word = (t: Tok | undefined) => (t && !t.ident ? t.v.toUpperCase() : "");

function describeSegment(toks: Tok[]): StatementInfo {
  let depth = 0;
  let at = -1;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.v === "(" && !t.ident) depth++;
    else if (t.v === ")" && !t.ident) depth = Math.max(0, depth - 1);
    else if (depth === 0 && VERBS.has(word(t))) {
      at = i;
      break;
    }
  }
  if (at < 0) return { kind: "OTHER", noWhere: false };
  const verb = word(toks[at]);
  const kind = (verb === "EXECUTE" ? "EXEC" : verb) as StatementKind;
  let i = at + 1;
  let top = false;
  if (word(toks[i]) === "TOP") {
    top = true;
    i++;
    if (toks[i]?.v === "(") {
      let d = 0;
      for (; i < toks.length; i++) {
        if (toks[i]!.v === "(") d++;
        else if (toks[i]!.v === ")" && --d === 0) break;
      }
      i++;
    }
  }
  if (kind === "UPDATE" && word(toks[i]) === "STATISTICS") return { kind: "OTHER", noWhere: false };
  if (kind === "DELETE" && word(toks[i]) === "FROM") i++;
  if (kind === "TRUNCATE" && word(toks[i]) === "TABLE") i++;
  if (kind === "DROP") {
    i++;
    if (word(toks[i]) === "IF" && word(toks[i + 1]) === "EXISTS") i += 2;
  }
  const parts: string[] = [];
  while (toks[i] && toks[i]!.v !== "(" && toks[i]!.v !== ")" && toks[i]!.v !== "," && toks[i]!.v !== ";" && toks[i]!.v !== "=") {
    parts.push(toks[i]!.v);
    if (toks[i + 1]?.v !== ".") break;
    parts.push(".");
    i += 2;
  }
  const table = parts.length > 0 && !(parts.length === 1 && VERBS.has(parts[0]!.toUpperCase())) ? parts.join("") : undefined;
  let noWhere = false;
  if ((kind === "UPDATE" || kind === "DELETE") && !top) {
    depth = 0;
    noWhere = true;
    for (let k = at + 1; k < toks.length; k++) {
      const t = toks[k]!;
      if (t.v === "(" && !t.ident) depth++;
      else if (t.v === ")" && !t.ident) depth = Math.max(0, depth - 1);
      else if (depth === 0 && word(t) === "WHERE") {
        noWhere = false;
        break;
      }
    }
  }
  return { kind, ...(table ? { table } : {}), noWhere };
}

/** BASED-APPROVAL-RISK: one entry per statement in a batch. Statements split at `;`, GO lines, and
 *  at a new top-level verb (T-SQL needs no separator). Strings and comments are ignored. */
export function describeStatements(sql: string): StatementInfo[] {
  const out: StatementInfo[] = [];
  for (const span of statementSpans(sql)) {
    const text = sql.slice(span.start, span.end);
    if (isBlank(text)) continue;
    let seg: Tok[] = [];
    let kind = "";
    let depth = 0;
    const flush = () => {
      if (seg.some((t) => t.v !== ";")) out.push(describeSegment(seg));
      seg = [];
      kind = "";
    };
    for (const t of tokenize(stripCommentsAndStrings(text))) {
      if (t.v === "(" && !t.ident) depth++;
      else if (t.v === ")" && !t.ident) depth = Math.max(0, depth - 1);
      const w = word(t);
      if (depth === 0 && kind && SPLIT_VERBS.has(w) && !NO_SPLIT_AFTER.has(kind) && !(kind === "INSERT" && (w === "EXEC" || w === "EXECUTE"))) flush();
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
