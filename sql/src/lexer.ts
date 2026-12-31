// Traces: BASED-SQL-LEX
export type DialectId = "tsql" | "postgres" | "sqlite" | "mysql" | "snowflake" | "duckdb";

export interface LexRules {
  /** Quoted-name marks. A doubled close mark is a literal one. */
  identQuotes: ReadonlyArray<readonly [open: string, close: string]>;
  /** `"…"` is a string, not a name. */
  doubleQuotedStrings?: boolean;
  lineComments: readonly string[];
  /** `--` starts a comment only before whitespace or the end of the text. */
  dashNeedsSpace?: boolean;
  nestedComments?: boolean;
  /** Backslash escapes in every string, or only in E'…' strings. */
  backslash?: "always" | "e-prefix";
  /** `$$…$$`, or also `$tag$…$tag$`. */
  dollarQuotes?: "plain" | "tagged";
  /** Name characters beyond letters, digits, and `_`. */
  nameStart: string;
  namePart: string;
  /** GO on its own line ends a batch. */
  goLines?: boolean;
  /** The mysql client's DELIMITER command. */
  delimiterCommand?: boolean;
  /** BEGIN…END bodies hold `;` that do not end the statement. */
  blocks?: boolean;
  /** Words after END that close something other than BEGIN or CASE. */
  endWords?: readonly string[];
}

const PROCEDURAL_END = ["IF", "LOOP", "WHILE", "REPEAT", "FOR"] as const;

export const LEX_RULES: Record<DialectId, LexRules> = {
  tsql: {
    identQuotes: [["[", "]"], ['"', '"']],
    lineComments: ["--"],
    nestedComments: true,
    nameStart: "@#",
    namePart: "@#$",
    goLines: true,
    blocks: true,
    endWords: ["CONVERSATION"],
  },
  postgres: {
    identQuotes: [['"', '"']],
    lineComments: ["--"],
    nestedComments: true,
    backslash: "e-prefix",
    dollarQuotes: "tagged",
    nameStart: "",
    namePart: "$",
    blocks: true,
  },
  sqlite: {
    identQuotes: [['"', '"'], ["[", "]"], ["`", "`"]],
    lineComments: ["--"],
    nameStart: "",
    namePart: "$",
    blocks: true,
  },
  mysql: {
    identQuotes: [["`", "`"]],
    doubleQuotedStrings: true,
    lineComments: ["--", "#"],
    dashNeedsSpace: true,
    backslash: "always",
    nameStart: "$",
    namePart: "$",
    delimiterCommand: true,
    blocks: true,
    endWords: PROCEDURAL_END,
  },
  snowflake: {
    identQuotes: [['"', '"']],
    lineComments: ["--", "//"],
    backslash: "always",
    dollarQuotes: "plain",
    nameStart: "",
    namePart: "$",
    blocks: true,
    endWords: PROCEDURAL_END,
  },
  duckdb: {
    identQuotes: [['"', '"']],
    lineComments: ["--"],
    nestedComments: true,
    backslash: "e-prefix",
    dollarQuotes: "tagged",
    nameStart: "",
    namePart: "$",
  },
};

export type TokenKind =
  | "space"
  | "comment"
  | "string"
  | "ident"
  | "word"
  | "number"
  | "punct"
  /** `;`, or the active DELIMITER. */
  | "end"
  | "go"
  /** A whole DELIMITER line. */
  | "command";

export interface Token {
  kind: TokenKind;
  start: number;
  end: number;
  /** The text as written. */
  text: string;
  /** Set when a quote or comment never closes. */
  unclosed?: true;
}

const SPACE = /\s+/y;
const NUMBER = /0[xX][0-9a-fA-F]*|\d[\d_]*(?:\.\d*)?(?:[eE][+-]?\d+)?/y;
const GO_LINE = /[^\S\r\n]*go[^\S\r\n]*(?:--[^\r\n]*)?(?=[\r\n]|$)/iy;
const DELIMITER_LINE = /delimiter[ \t]+(\S+)[^\r\n]*/iy;
const LINE_REST = /[^\r\n]*/y;
const DOLLAR_PLAIN = /\$\$/y;
const DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-\u{10ffff}][\w\u0080-\u{10ffff}]*)?\$/uy;
/** Postgres joins 'a' and 'b' when a newline sits between them, and the second keeps E'' escapes. */
const STRING_CONTINUES = /(?:[ \t\f\v]|--[^\r\n]*(?=[\r\n]))*[\r\n](?:\s|--[^\r\n]*(?=[\r\n]))*'/y;

const WORDS = new Map<DialectId, RegExp>();
function wordPattern(dialect: DialectId): RegExp {
  let re = WORDS.get(dialect);
  if (!re) {
    const { nameStart, namePart } = LEX_RULES[dialect];
    re = new RegExp(`[\\p{L}_${nameStart}][\\p{L}\\p{M}\\p{N}_${namePart}]*`, "uy");
    WORDS.set(dialect, re);
  }
  return re;
}

function matchAt(re: RegExp, sql: string, at: number): RegExpExecArray | null {
  re.lastIndex = at;
  return re.exec(sql);
}

/** The index just past the closing quote, or -1. `from` is just past the opening one. */
function closeQuote(sql: string, from: number, close: string, backslash: boolean): number {
  for (let i = from; i < sql.length; i++) {
    const c = sql[i];
    if (backslash && c === "\\") i++;
    else if (c === close) {
      if (sql[i + 1] !== close) return i + 1;
      i++;
    }
  }
  return -1;
}

function closeComment(sql: string, from: number, nested: boolean): number {
  let depth = 1;
  for (let i = from; i < sql.length - 1; i++) {
    if (sql[i] === "*" && sql[i + 1] === "/") {
      if (--depth === 0) return i + 2;
      i++;
    } else if (nested && sql[i] === "/" && sql[i + 1] === "*") {
      depth++;
      i++;
    }
  }
  return -1;
}

/** Every character of `sql` lands in exactly one token, in order. Never throws. */
export function lex(sql: string, dialect: DialectId): Token[] {
  const rules = LEX_RULES[dialect];
  const wordRe = wordPattern(dialect);
  const tokens: Token[] = [];
  let delimiter = ";";
  let i = 0;
  let lineStart = true;
  let statementStart = true;

  const push = (kind: TokenKind, end: number) => {
    const unclosed = end < 0;
    const stop = unclosed ? sql.length : end;
    tokens.push({ kind, start: i, end: stop, text: sql.slice(i, stop), ...(unclosed ? { unclosed: true as const } : {}) });
    i = stop;
    if (kind === "space") {
      if (/[\r\n]/.test(tokens.at(-1)!.text)) lineStart = true;
      return;
    }
    lineStart = false;
    if (kind !== "comment") statementStart = kind === "end" || kind === "go" || kind === "command";
  };

  while (i < sql.length) {
    if (rules.goLines && lineStart) {
      const go = matchAt(GO_LINE, sql, i);
      if (go) {
        push("go", i + go[0].length);
        continue;
      }
    }
    const space = matchAt(SPACE, sql, i);
    if (space) {
      // GO_LINE needs to see the indent of its own line, so a space token stops at the last newline.
      const lastBreak = rules.goLines ? Math.max(space[0].lastIndexOf("\n"), space[0].lastIndexOf("\r")) : -1;
      push("space", i + (lastBreak >= 0 ? lastBreak + 1 : space[0].length));
      continue;
    }
    if (sql.startsWith(delimiter, i)) {
      push("end", i + delimiter.length);
      continue;
    }
    if (rules.delimiterCommand && statementStart) {
      const cmd = matchAt(DELIMITER_LINE, sql, i);
      if (cmd) {
        delimiter = cmd[1]!;
        push("command", i + cmd[0].length);
        continue;
      }
    }

    const c = sql[i]!;
    const next = sql[i + 1];
    if (rules.lineComments.some((mark) => sql.startsWith(mark, i) && !(mark === "--" && rules.dashNeedsSpace && next !== undefined && !/^(?:\s|$)/.test(sql.slice(i + 2, i + 3))))) {
      push("comment", i + matchAt(LINE_REST, sql, i)![0].length);
      continue;
    }
    if (c === "/" && next === "*") {
      push("comment", closeComment(sql, i + 2, rules.nestedComments ?? false));
      continue;
    }
    if (c === "'" || (c === '"' && rules.doubleQuotedStrings)) {
      push("string", closeQuote(sql, i + 1, c, rules.backslash === "always"));
      continue;
    }
    if (rules.backslash === "e-prefix" && (c === "E" || c === "e") && next === "'") {
      let end = closeQuote(sql, i + 2, "'", true);
      while (end > 0) {
        const more = matchAt(STRING_CONTINUES, sql, end);
        if (!more) break;
        end = closeQuote(sql, end + more[0].length, "'", true);
      }
      push("string", end);
      continue;
    }
    const quote = rules.identQuotes.find(([open]) => open === c);
    if (quote) {
      push("ident", closeQuote(sql, i + 1, quote[1], false));
      continue;
    }
    if (c === "$" && rules.dollarQuotes) {
      const tag = matchAt(rules.dollarQuotes === "plain" ? DOLLAR_PLAIN : DOLLAR_TAG, sql, i)?.[0];
      if (tag) {
        const close = sql.indexOf(tag, i + tag.length);
        push("string", close < 0 ? -1 : close + tag.length);
        continue;
      }
    }
    const word = matchAt(wordRe, sql, i)?.[0];
    if (word) {
      const cut = delimiter === ";" ? -1 : word.indexOf(delimiter);
      push("word", i + (cut > 0 ? cut : word.length));
      continue;
    }
    const number = matchAt(NUMBER, sql, i)?.[0];
    push(number ? "number" : "punct", i + (number?.length ?? (sql.codePointAt(i)! > 0xffff ? 2 : 1)));
  }
  return tokens;
}

/** The name a word or quoted identifier stands for, without its quotes. */
export function nameOf(token: Token): string {
  if (token.kind !== "ident") return token.text;
  const close = token.text.at(-1)!;
  return token.text.slice(1, token.unclosed ? undefined : -1).replaceAll(close + close, close);
}

/** The upper-case keyword, or "" for a quoted name or anything else. */
export function keywordOf(token: Token | undefined): string {
  return token?.kind === "word" ? token.text.toUpperCase() : "";
}

export function isTrivia(token: Token): boolean {
  return token.kind === "space" || token.kind === "comment";
}
