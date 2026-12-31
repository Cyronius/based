// Traces: BASED-LSP-MSSQL-NATIVE, BASED-SQL-LEX
// In-house language server for the catalog-backed SQL engines. Everything is
// sourced from the session's LIVE authenticated adapter (listObjects + a bulk column query), so
// every auth type works — including Entra, which sqls' DSN model never could — with no external
// binary, no download, no password-embedding DSN. Deliberately heuristic (sqls-grade, not a
// parser): context detection and alias resolution are exported pure functions, unit-tested.
// Shape mirrors duckdbLsp.ts: full-document sync, UTF-16 positions, completion + hover, no
// diagnostics v1 (the client degrades gracefully).
import {
  CompletionItemKind,
  isNotification,
  isRequest,
  type CompletionItem,
  type Hover,
  type JsonRpcMessage,
  type JsonRpcRequest,
  type Position,
} from "./protocol";
import { isTrivia, keywordOf, lex, nameOf, type DialectId, type Token } from "@based/sql";
import { offsetAt } from "./duckdbLsp";
import { dotted, typedIdent, type SqlDialect } from "../db/dialect";
import type { DbObject } from "../db/types";

const CATALOG_CACHE_MS = 5_000;

// The keyword lists live in ./keywords, one per dialect, and an engine descriptor names the one it
// wants. Object and column completion — the part that actually needs the live catalog — is
// dialect-neutral, which is why every SQL engine shares this server instead of getting its own.

/** Catalog sources the server needs from the adapter — a structural seam (like the Lance
 *  requireSqlBridge cast) so DatabaseAdapter stays clean of LSP plumbing. */
export interface SqlCatalogSource {
  listObjects(): Promise<DbObject[]>;
  listAllColumns(): Promise<Array<{ schema: string; table: string; column: string; type: string; isPrimaryKey: boolean }>>;
}

interface Catalog {
  objects: DbObject[];
  columns: Array<{ schema: string; table: string; column: string; type: string; isPrimaryKey: boolean }>;
}

// --- pure helpers (exported for unit tests) ---

export type CompletionContext =
  | { kind: "object"; partial?: string }
  | { kind: "procedure"; partial?: string }
  | { kind: "member"; owner: string; partial?: string }
  | { kind: "general"; partial?: string }
  /** Inside a string or a comment. */
  | { kind: "none" };

const OBJECT_LEADERS = new Set(["FROM", "JOIN", "APPLY", "UPDATE", "INTO"]);
const PROC_LEADERS = new Set(["EXEC", "EXECUTE", "CALL"]);

/** Classify the completion position from the text before the cursor. Heuristic by design. */
export function completionContext(prefix: string, dialect: DialectId): CompletionContext {
  const all = lex(prefix, dialect);
  const last = all.at(-1);
  if (last?.kind === "string" && last.unclosed) return { kind: "none" };
  if (last?.kind === "comment" && (last.unclosed || !last.text.startsWith("/*"))) return { kind: "none" };
  const partial = last?.kind === "word" || last?.kind === "number" ? last.text : "";
  const before = all.filter((t) => !isTrivia(t));
  // An unclosed quoted name is the word being typed.
  if (partial || (last?.kind === "ident" && last.unclosed)) before.pop();
  const withPartial = <T extends CompletionContext>(ctx: T): T => (partial ? { ...ctx, partial } : ctx);

  const [owner, lead] = [before.at(-2), before.at(-1)];
  if (lead?.text === "." && (owner?.kind === "word" || owner?.kind === "ident")) return withPartial({ kind: "member", owner: nameOf(owner) });
  const word = keywordOf(lead);
  if (OBJECT_LEADERS.has(word) || (word === "TABLE" && keywordOf(owner) === "TRUNCATE")) return withPartial({ kind: "object" });
  if (PROC_LEADERS.has(word)) return withPartial({ kind: "procedure" });
  return withPartial({ kind: "general" });
}

const KEYWORDS_NOT_ALIASES = new Set([
  "WHERE", "ON", "JOIN", "INNER", "LEFT", "RIGHT", "FULL", "CROSS", "OUTER", "GROUP", "ORDER",
  "HAVING", "UNION", "EXCEPT", "INTERSECT", "AS", "SET", "SELECT", "WITH", "APPLY", "PIVOT",
  "UNPIVOT", "FOR", "OPTION", "AND", "OR", "NOT", "VALUES", "OUTPUT", "WHEN", "THEN", "ELSE",
  "END", "CASE", "ASC", "DESC", "TOP", "DISTINCT", "INTO", "FROM", "UPDATE", "DELETE", "INSERT",
  "LIMIT", "OFFSET", "FETCH", "USING", "NATURAL", "QUALIFY", "WINDOW", "RETURNING", "LATERAL", "GO",
]);
const TABLE_LEADERS = new Set(["FROM", "JOIN", "APPLY", "UPDATE"]);

/** Resolve table aliases (and bare table names) from the whole document: FROM/JOIN/APPLY/UPDATE
 *  targets, `AS` or bare alias form, quoted names included. */
export function resolveAliases(doc: string, dialect: DialectId): Map<string, { schema: string | null; name: string }> {
  const aliases = new Map<string, { schema: string | null; name: string }>();
  const toks = lex(doc, dialect).filter((t) => !isTrivia(t));
  const isName = (t: Token | undefined): t is Token => t?.kind === "word" || t?.kind === "ident";
  for (let i = 0; i < toks.length; i++) {
    if (!TABLE_LEADERS.has(keywordOf(toks[i])) || !isName(toks[i + 1])) continue;
    const parts = [nameOf(toks[++i]!)];
    while (toks[i + 1]?.text === "." && isName(toks[i + 2])) parts.push(nameOf(toks[(i += 2)]!));
    const target = { schema: parts.at(-2) ?? null, name: parts.at(-1)! };
    const at = keywordOf(toks[i + 1]) === "AS" ? i + 2 : i + 1;
    const alias = toks[at];
    if (isName(alias) && !KEYWORDS_NOT_ALIASES.has(keywordOf(alias))) aliases.set(nameOf(alias), target);
    // The bare table name also resolves to itself so `table.` completes without an alias.
    if (!aliases.has(target.name)) aliases.set(target.name, target);
  }
  return aliases;
}

// --- the server ---

export class SqlLspServer {
  private documents = new Map<string, string>();
  private catalog: { at: number; data: Catalog } | null = null;
  private disposed = false;

  constructor(
    private readonly source: SqlCatalogSource,
    private readonly send: (message: JsonRpcMessage) => void,
    private readonly engine: { dialect: SqlDialect; keywords: readonly string[] },
  ) {}

  onClientMessage(text: string): void {
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(text) as JsonRpcMessage;
    } catch {
      return;
    }
    if (isRequest(message)) void this.handleRequest(message);
    else if (isNotification(message)) this.handleNotification(message.method, message.params);
  }

  dispose(): void {
    this.disposed = true;
    this.documents.clear();
  }

  private respond(id: number | string, result: unknown): void {
    if (this.disposed) return;
    this.send({ jsonrpc: "2.0", id, result });
  }

  private async handleRequest(req: JsonRpcRequest): Promise<void> {
    try {
      switch (req.method) {
        case "initialize":
          this.respond(req.id, {
            capabilities: {
              positionEncoding: "utf-16",
              textDocumentSync: { openClose: true, change: 1 /* Full */ },
              completionProvider: { triggerCharacters: [".", "[", " "] },
              hoverProvider: true,
            },
            serverInfo: { name: "based-sql-lsp" },
          });
          return;
        case "shutdown":
          this.respond(req.id, null);
          return;
        case "textDocument/completion":
          this.respond(req.id, await this.completion(req.params as DocPositionParams));
          return;
        case "textDocument/hover":
          this.respond(req.id, await this.hover(req.params as DocPositionParams));
          return;
        default:
          this.send({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: `Unhandled method: ${req.method}` } });
      }
    } catch (err) {
      this.send({
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
      });
    }
  }

  private handleNotification(method: string, params: unknown): void {
    switch (method) {
      case "textDocument/didOpen": {
        const p = params as { textDocument: { uri: string; text: string } };
        this.documents.set(p.textDocument.uri, p.textDocument.text);
        return;
      }
      case "textDocument/didChange": {
        const p = params as { textDocument: { uri: string }; contentChanges: Array<{ text: string }> };
        const last = p.contentChanges.at(-1);
        if (last) this.documents.set(p.textDocument.uri, last.text);
        return;
      }
      case "textDocument/didClose": {
        const p = params as { textDocument: { uri: string } };
        this.documents.delete(p.textDocument.uri);
        return;
      }
      default:
        return;
    }
  }

  // --- completion ---

  private async completion(params: DocPositionParams): Promise<{ isIncomplete: boolean; items: CompletionItem[] }> {
    const doc = this.documents.get(params.textDocument.uri);
    if (doc == null) return { isIncomplete: false, items: [] };
    const prefix = doc.slice(0, offsetAt(doc, params.position));
    const ctx = completionContext(prefix, this.engine.dialect.id);
    if (ctx.kind === "none") return { isIncomplete: false, items: [] };

    const items = new Map<string, CompletionItem>();
    const put = (item: CompletionItem) => {
      if (!items.has(item.label)) items.set(item.label, item);
    };

    // A dead catalog (connection blip) degrades to keywords — never an error to the client.
    const catalog = await this.getCatalog().catch(() => null);
    if (!catalog) {
      for (const k of this.engine.keywords) put({ label: k, kind: CompletionItemKind.Keyword });
      return { isIncomplete: false, items: [...items.values()] };
    }

    const typed = (name: string) => typedIdent(this.engine.dialect, name);
    const putObject = (o: DbObject, sort: string) => {
      const inDefault = o.schema === this.engine.dialect.defaultSchema;
      const label = inDefault ? o.name : `${o.schema}.${o.name}`;
      put({ label, insertText: inDefault ? typed(o.name) : `${typed(o.schema)}.${typed(o.name)}`, kind: CompletionItemKind.Class, detail: `${o.type} — ${dotted(o.schema, o.name)}`, sortText: `${sort}${label}` });
    };

    switch (ctx.kind) {
      case "object": {
        for (const o of catalog.objects.filter((o) => o.type === "table" || o.type === "view")) putObject(o, "0");
        break;
      }
      case "procedure": {
        for (const o of catalog.objects.filter((o) => o.type === "procedure" || o.type === "function")) putObject(o, "0");
        break;
      }
      case "member": {
        // schema.… → that schema's objects; alias./table.… → that object's columns.
        const owner = ctx.owner;
        for (const o of catalog.objects.filter((o) => o.schema === owner)) {
          put({ label: o.name, insertText: typed(o.name), kind: CompletionItemKind.Class, detail: `${o.type} — ${dotted(o.schema, o.name)}` });
        }
        const target = resolveAliases(doc, this.engine.dialect.id).get(owner) ?? { schema: null, name: owner };
        for (const c of catalog.columns.filter(
          (c) => c.table === target.name && (target.schema == null || c.schema === target.schema),
        )) {
          put({
            label: c.column,
            insertText: typed(c.column),
            kind: CompletionItemKind.Field,
            detail: `${c.type}${c.isPrimaryKey ? " ⚿" : ""} — ${dotted(c.schema, c.table)}`,
            sortText: `0${c.column}`,
          });
        }
        break;
      }
      case "general": {
        for (const k of this.engine.keywords) put({ label: k, kind: CompletionItemKind.Keyword, sortText: `2${k}` });
        for (const o of catalog.objects.filter((o) => o.type === "table" || o.type === "view")) putObject(o, "1");
        // Columns of every object the document references — the useful narrow set, not the DB.
        const referenced = resolveAliases(doc, this.engine.dialect.id);
        const wanted = new Set([...referenced.values()].map((t) => t.name));
        for (const c of catalog.columns.filter((c) => wanted.has(c.table))) {
          put({ label: c.column, insertText: typed(c.column), kind: CompletionItemKind.Field, detail: `${c.type} — ${dotted(c.schema, c.table)}`, sortText: `0${c.column}` });
        }
        break;
      }
    }

    return { isIncomplete: false, items: [...items.values()] };
  }

  // --- hover ---

  private async hover(params: DocPositionParams): Promise<Hover | null> {
    const doc = this.documents.get(params.textDocument.uri);
    if (doc == null) return null;
    const word = wordAt(doc, params.position);
    if (!word) return null;
    const catalog = await this.getCatalog().catch(() => null);
    if (!catalog) return null;

    const object = catalog.objects.find((o) => o.name === word);
    if (object && (object.type === "table" || object.type === "view")) {
      const cols = catalog.columns.filter((c) => c.table === object.name && c.schema === object.schema);
      const colLines = cols.map((c) => `- \`${c.column}\` ${c.type}${c.isPrimaryKey ? " ⚿" : ""}`);
      return {
        contents: { kind: "markdown", value: [`**${object.type}** \`${dotted(object.schema, object.name)}\``, "", ...colLines].join("\n") },
      };
    }
    if (object) {
      return { contents: { kind: "markdown", value: `**${object.type}** \`${dotted(object.schema, object.name)}\`` } };
    }
    const column = catalog.columns.find((c) => c.column === word);
    if (column) {
      return {
        contents: {
          kind: "markdown",
          value: `**column** \`${dotted(column.schema, column.table)}.${column.column}\` — \`${column.type}\`${column.isPrimaryKey ? " (primary key)" : ""}`,
        },
      };
    }
    return null;
  }

  private async getCatalog(): Promise<Catalog> {
    if (this.catalog && Date.now() - this.catalog.at < CATALOG_CACHE_MS) return this.catalog.data;
    const [objects, columns] = await Promise.all([this.source.listObjects(), this.source.listAllColumns()]);
    const data: Catalog = { objects, columns };
    this.catalog = { at: Date.now(), data };
    return data;
  }
}

interface DocPositionParams {
  textDocument: { uri: string };
  position: Position;
}

function wordAt(text: string, pos: Position): string | null {
  const offset = offsetAt(text, pos);
  let start = offset;
  while (start > 0 && /[\w$]/.test(text[start - 1]!)) start--;
  let end = offset;
  while (end < text.length && /[\w$]/.test(text[end]!)) end++;
  return end > start ? text.slice(start, end) : null;
}
