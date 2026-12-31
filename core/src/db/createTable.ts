// Traces: BASED-TABLE-DESIGN
// Reads CREATE TABLE text into its parts, so that a change of one part leaves the others as they were written.
import { isTrivia, keywordOf, lex, nameOf, type DialectId, type Token } from "@based/sql";

export type PartKind = "notnull" | "null" | "default" | "primary" | "unique" | "check" | "references" | "generated" | "autoinc" | "charset" | "collate" | "comment" | "other";
export interface ColumnPart {
  kind: PartKind;
  text: string;
}
export interface ColumnText {
  name: string;
  type: string;
  parts: ColumnPart[];
}
export interface TableItem {
  kind: "column" | "primary" | "unique" | "foreign" | "check" | "key";
  text: string;
  column: ColumnText | null;
}
export interface TableText {
  items: TableItem[];
  /** What follows the closing bracket, such as WITHOUT ROWID. */
  tail: string;
}

const PART: Record<string, PartKind> = {
  NOT: "notnull", NULL: "null", DEFAULT: "default", PRIMARY: "primary", UNIQUE: "unique", CHECK: "check", REFERENCES: "references", COLLATE: "collate",
  GENERATED: "generated", AS: "generated", AUTO_INCREMENT: "autoinc", CHARSET: "charset", CHARACTER: "charset", COMMENT: "other", ON: "other",
  INVISIBLE: "other", VISIBLE: "other", SRID: "other", COLUMN_FORMAT: "other", STORAGE: "other", COMPRESSED: "other",
};

const textOf = (tokens: Token[]) => tokens.map((t) => t.text).join("").trim();

function depthOf(token: Token): number {
  return token.kind !== "punct" ? 0 : token.text === "(" ? 1 : token.text === ")" ? -1 : 0;
}

export function readCreateTable(sql: string, dialect: DialectId): TableText {
  const tokens = lex(sql, dialect);
  const words = tokens.filter((t) => t.kind === "word").map(keywordOf);
  if (words[0] !== "CREATE" || !words.slice(1, 4).includes("TABLE") || words[1] === "VIRTUAL") throw new Error("based cannot read the text of this table.");
  const open = tokens.findIndex((t) => t.text === "(");
  const items: TableItem[] = [];
  let depth = 0;
  let from = open + 1;
  let i = open;
  for (; i >= 0 && i < tokens.length; i++) {
    depth += depthOf(tokens[i]!);
    if ((depth === 1 && tokens[i]!.text === ",") || depth === 0) {
      items.push(readItem(tokens.slice(from, i), dialect));
      from = i + 1;
      if (depth === 0) break;
    }
  }
  if (open < 0 || depth !== 0) throw new Error("based cannot read the text of this table.");
  return { items, tail: textOf(tokens.slice(i + 1)).replace(/;$/, "") };
}

function readItem(tokens: Token[], dialect: DialectId): TableItem {
  const code = tokens.filter((t) => !isTrivia(t));
  const first = keywordOf(code[0]) === "CONSTRAINT" ? keywordOf(code[2]) : keywordOf(code[0]);
  const text = textOf(tokens);
  if (first === "PRIMARY") return { kind: "primary", text, column: null };
  if (first === "UNIQUE") return { kind: "unique", text, column: null };
  if (first === "FOREIGN") return { kind: "foreign", text, column: null };
  if (first === "CHECK") return { kind: "check", text, column: null };
  // SQLite allows a column with the bare name "key" or "index".
  if (dialect === "mysql" && /^(KEY|INDEX|FULLTEXT|SPATIAL|VECTOR|PERIOD)$/.test(first)) return { kind: "key", text, column: null };
  return { kind: "column", text, column: readColumn(tokens) };
}

function readColumn(tokens: Token[]): ColumnText {
  const start = tokens.findIndex((t) => !isTrivia(t));
  const rest = tokens.slice(start + 1);
  const groups: Array<{ kind: PartKind | "type" | "constraint"; tokens: Token[] }> = [{ kind: "type", tokens: [] }];
  const comments = tokens.slice(0, start).filter((t) => t.kind === "comment");
  let depth = 0;
  let previous = "";
  const next = (at: number) => keywordOf(rest.slice(at + 1).find((t) => !isTrivia(t)));
  rest.forEach((token, at) => {
    const current = groups.at(-1)!;
    if (token.kind === "comment" && depth === 0) {
      comments.push(token);
      return;
    }
    const word = depth === 0 ? keywordOf(token) : "";
    const continues =
      previous === "DEFAULT" ||
      (word === "NULL" && previous === "NOT") ||
      (word === "AS" && previous === "ALWAYS") ||
      (word === "ON" && next(at) === "CONFLICT") ||
      (word === "CHARACTER" && next(at) !== "SET") ||
      (current.kind === "references" && (word === "ON" || previous === "SET" || (word === "NOT" && next(at) === "DEFERRABLE")));
    const kind = word === "CONSTRAINT" ? "constraint" : continues ? undefined : PART[word];
    if (kind && current.kind === "constraint" && kind !== "constraint") current.kind = kind;
    else if (kind) groups.push({ kind, tokens: [] });
    groups.at(-1)!.tokens.push(token);
    depth += depthOf(token);
    if (!isTrivia(token)) previous = depth === 0 ? keywordOf(token) : "";
  });
  const [type, ...parts] = groups;
  return { name: nameOf(tokens[start]!), type: textOf(type!.tokens), parts: [...parts, ...comments.map((c) => ({ kind: "comment", tokens: [c] }))].map((p) => ({ kind: p.kind as PartKind, text: textOf(p.tokens) })) };
}

/** Joins pieces so that a "--" comment never swallows what follows it. */
export function joinText(pieces: string[], separator: string): string {
  return pieces.filter(Boolean).reduce((all, piece) => (all ? `${all}${/--[^\n]*$/.test(all) ? "\n" : ""}${separator}${piece}` : piece), "");
}

export interface ForeignKeyText {
  name: string;
  columns: string[];
  refTable: string;
  /** Empty: the primary key of the other table. */
  refColumns: string[];
  onDelete: string;
  onUpdate: string;
}

/** A FOREIGN KEY clause, or a column's REFERENCES part. */
export function readForeignKey(text: string, dialect: DialectId, column?: string): ForeignKeyText {
  const code = lex(text, dialect).filter((t) => !isTrivia(t));
  const names = (from: number): string[] => {
    if (code[from]?.text !== "(") return [];
    const end = code.findIndex((t, i) => i > from && t.text === ")");
    return code.slice(from + 1, end).filter((t) => t.text !== ",").map(nameOf);
  };
  const at = (word: string) => code.findIndex((t) => keywordOf(t) === word);
  const ref = at("REFERENCES");
  const action = (event: string) => {
    const on = code.findIndex((t, i) => i > ref && keywordOf(t) === "ON" && keywordOf(code[i + 1]) === event);
    if (on < 0) return "NO_ACTION";
    const word = keywordOf(code[on + 2]);
    return word === "SET" || word === "NO" ? `${word}_${keywordOf(code[on + 3])}` : word;
  };
  return {
    name: keywordOf(code[0]) === "CONSTRAINT" ? nameOf(code[1]!) : "",
    columns: column != null ? [column] : names(at("KEY") + 1),
    refTable: nameOf(code[ref + 1]!),
    refColumns: names(ref + 2),
    onDelete: action("DELETE"),
    onUpdate: action("UPDATE"),
  };
}

/** The columns of an index that has only plain columns, or null when it has more than the form can show. */
export function readPlainIndex(sql: string, dialect: DialectId): Array<{ name: string; descending: boolean }> | null {
  const code = lex(sql, dialect).filter((t) => !isTrivia(t) && t.kind !== "end");
  const open = code.findIndex((t) => t.text === "(");
  const using = code.findIndex((t) => keywordOf(t) === "USING");
  if (open < 0 || code.at(-1)?.text !== ")" || (using > 0 && using < open && keywordOf(code[using + 1]) !== "BTREE")) return null;
  const columns: Array<{ name: string; descending: boolean }> = [];
  let fresh = true;
  for (const t of code.slice(open + 1, -1)) {
    if (t.text === ",") fresh = true;
    else if (fresh && (t.kind === "ident" || t.kind === "word")) {
      columns.push({ name: nameOf(t), descending: false });
      fresh = false;
    } else if (!fresh && /^(ASC|DESC)$/.test(keywordOf(t))) columns.at(-1)!.descending = keywordOf(t) === "DESC";
    else return null;
  }
  return columns;
}

/** Does the text use this column? */
export function mentions(text: string, column: string, dialect: DialectId): boolean {
  return lex(text, dialect).some((t) => (t.kind === "word" || t.kind === "ident") && nameOf(t).toLowerCase() === column.toLowerCase());
}
