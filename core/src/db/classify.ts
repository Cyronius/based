// Traces: BASED-AGENT-RUNQUERY
// Pure SQL classifier used to keep the agent's run_query tool read-only. Conservative by design:
// a false "not read-only" only costs the model a rejected tool call; a false "read-only" would let
// the agent mutate the database without the approval gate, so we err toward refusing.

import { splitBatches } from "./batch";

// One pass, so a `--` inside a string or a quote inside a comment cannot hide the SQL after it.
export function stripCommentsAndStrings(sql: string): string {
  return sql.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|\[(?:[^\]]|\]\])*\]|\/\*[\s\S]*?\*\/|--[^\n\r]*/g, (m) =>
    m[0] === "'" ? "''" : m[0] === '"' ? '""' : m[0] === "[" ? m : " ",
  );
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

/** First bare keyword of the statement, uppercased (after comments/strings/leading parens removed). */
export function firstKeyword(sql: string): string {
  const cleaned = stripCommentsAndStrings(sql).replace(/^[\s(;]+/, "");
  const m = cleaned.match(/^([A-Za-z_][A-Za-z0-9_]*)/);
  return m ? m[1]!.toUpperCase() : "";
}

// The engine is not known here, so the text must be a pure read under every engine's quoting rules.
export function isReadOnly(sql: string): boolean {
  if (countReads(sql, SNOWFLAKE) < 1 || countReads(sql, DUCKDB) < 1) return false;
  // SQL Server receives each GO batch on its own, even when the GO line is inside a string.
  return splitBatches(sql).every((batch) => countReads(batch, TSQL) >= 0);
}
