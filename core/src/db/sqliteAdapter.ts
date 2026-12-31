// Traces: BASED-SQLITE-ENGINE
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { keywordOf, lex } from "@based/sql";
import { settingBool, settingStr } from "./connectionSettings";
import { isReadOnlyConnection } from "./readOnlyGuard";
import { SQLITE_DIALECT, type SqlDialect } from "./dialect";
import { DEFAULT_ROW_CAP } from "./rowcap";
import type { ScriptAction, ScriptInput } from "./scripter";
import { executeOnce } from "./serverSession";
import type { QueryResult } from "./sqliteChild";
import { SqliteProcess, SqliteSession, type SqliteTarget } from "./sqliteSession";
import { readPlainIndex } from "./createTable";
import { sqliteDesign } from "./tableDesign";
import type {
  CommandResult,
  ConnectionConfig,
  ConnectionStatus,
  DatabaseAdapter,
  DbCommand,
  CatalogKind,
  CatalogObject,
  DbObject,
  TableDesign,
  EngineCapabilities,
  ExecuteOptions,
  QueryChunk,
  QueryExecution,
  QuerySession,
  RelationsGraph,
  ScriptTableColumn,
  TableColumn,
  TableDetails,
  TableFilter,
  TableForeignKey,
  TableIndex,
  TablePage,
  TableSort,
  TestResult,
  WireValue,
} from "./types";

type Row = Record<string, WireValue>;

/** Tables and views the user made: no sqlite_* tables, and no storage tables behind FTS or R-Tree. */
const OBJECTS = `SELECT name, type, wr FROM pragma_table_list
  WHERE schema = 'main' AND type IN ('table', 'view', 'virtual') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'`;

const FILTER_OPS: Record<string, string> = { eq: "=", ne: "<>", gt: ">", ge: ">=", lt: "<", le: "<=", like: "LIKE" };

/** "VARCHAR(50)" → name and length; "DECIMAL(10,2)" → precision and scale. SQLite enforces neither. */
export function parseDeclaredType(declared: string): Pick<TableColumn, "type" | "maxLength" | "precision" | "scale"> {
  const m = /^(.*?)\s*\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\)\s*$/.exec(declared);
  const type = (m?.[1] ?? declared).toLowerCase();
  const numeric = /dec|num/.test(type);
  return {
    type,
    maxLength: m && !numeric ? Number(m[2]) : null,
    precision: m && numeric ? Number(m[2]) : null,
    scale: m?.[3] != null ? Number(m[3]) : null,
  };
}

/** The parts of a CREATE TRIGGER or partial CREATE INDEX that no pragma reports. */
export function describeTriggerSql(sql: string): { isInsteadOf: boolean; events: string[] } {
  const words = lex(sql, "sqlite").map((t) => keywordOf(t)).filter((w): w is string => !!w);
  const on = words.indexOf("ON");
  const head = words.slice(0, on < 0 ? undefined : on);
  return { isInsteadOf: head.includes("INSTEAD"), events: ["INSERT", "UPDATE", "DELETE"].filter((e) => head.includes(e)) };
}

export function partialIndexFilter(sql: string): string | null {
  const where = lex(sql, "sqlite").find((t) => keywordOf(t) === "WHERE");
  return where ? sql.slice(where.end).trim() : null;
}

export class SqliteAdapter implements DatabaseAdapter {
  readonly capabilities: EngineCapabilities = {
    sql: true,
    search: false,
    write: true,
    createTable: false,
    orderedBrowse: true,
    script: true,
    relations: true,
    engine: "sqlite",
    variant: "sqlite",
    containers: null,
    wherePredicate: false,
    structuredFilters: true,
    countRows: true,
    takeByKey: false,
    transactions: true,
    indexIntrospect: true,
    tableDesign: true,
    catalog: ["index", "trigger"],
  };
  readonly dialect: SqlDialect = SQLITE_DIALECT;
  readonly database: string;
  private readonly target: SqliteTarget;
  private main: Promise<{ process: SqliteProcess; version: string }> | null = null;
  private live: SqliteProcess | null = null;
  private readonly rowCap: number;

  constructor(cfg: ConnectionConfig, opts?: { rowCap?: number }) {
    this.target = {
      path: settingStr(cfg, "path") ?? "",
      create: settingBool(cfg, "create", false) && !isReadOnlyConnection(cfg),
      foreignKeys: settingBool(cfg, "foreignKeys", true),
    };
    this.database = basename(this.target.path) || "sqlite";
    this.rowCap = opts?.rowCap ?? DEFAULT_ROW_CAP;
  }

  onStatus(_cb: (status: ConnectionStatus, detail?: string) => void): void {}

  /** The process behind the explorer, the grid, and the editor's completion. Assigned before any
   *  await, so concurrent first calls share one process. */
  private open(): Promise<{ process: SqliteProcess; version: string }> {
    if (this.main && !this.live?.dead) return this.main;
    const { path, create } = this.target;
    if (!path) return Promise.reject(new Error("Choose a database file."));
    if (!create && !existsSync(path)) return Promise.reject(new Error(`File not found: ${path}`));
    this.live = null;
    const main = SqliteProcess.open(this.target, false);
    this.main = main;
    main.then(
      ({ process }) => (this.live = process),
      () => {
        if (this.main === main) this.main = null;
      },
    );
    return main;
  }

  private async values(sql: string, params: Array<string | number | null> = [], full = false): Promise<QueryResult> {
    return (await (await this.open()).process.request({ op: "query", sql, params, full })) as QueryResult;
  }

  private async query(sql: string, params: Array<string | number | null> = []): Promise<Row[]> {
    const { names, rows } = await this.values(sql, params);
    return rows.map((r) => Object.fromEntries(names.map((n, i) => [n, r[i]!])));
  }

  async connect(): Promise<void> {
    await this.open();
  }

  async disconnect(): Promise<void> {
    const main = await this.main?.catch(() => null);
    this.main = null;
    await main?.process.close();
  }

  async probe(): Promise<TestResult> {
    const { version } = await this.open();
    return { ok: true, serverVersion: `SQLite ${version}`, identity: this.target.path };
  }

  async listDatabases(): Promise<string[]> {
    return [this.database];
  }

  async listSchemas(): Promise<string[]> {
    return [];
  }

  async listObjects(): Promise<DbObject[]> {
    const rows = await this.query(`${OBJECTS} ORDER BY name COLLATE NOCASE`);
    return rows.map((r) => ({ schema: "", name: String(r.name), type: r.type === "view" ? "view" : "table" }));
  }

  // Traces: BASED-EXPLORER-CATALOG
  async listCatalog(kind: CatalogKind): Promise<CatalogObject[]> {
    const rows = await this.query(`SELECT name, tbl_name, sql FROM sqlite_master WHERE type = ? AND sql IS NOT NULL ORDER BY name COLLATE NOCASE`, [kind]);
    return rows.map((r) => ({
      type: kind,
      schema: "",
      name: String(r.name),
      table: String(r.tbl_name),
      detail: kind === "index" && /^\s*create\s+unique/i.test(String(r.sql)) ? "unique" : null,
    }));
  }

  async catalogDdl(o: CatalogObject): Promise<{ create: string; drop: string }> {
    const [row] = await this.query(`SELECT sql FROM sqlite_master WHERE type = ? AND name = ? AND sql IS NOT NULL`, [o.type, o.name]);
    if (!row) throw new Error(`No ${o.type} ${o.name} in this database.`);
    return { create: `${String(row.sql)};`, drop: `DROP ${o.type.toUpperCase()} IF EXISTS ${this.dialect.escapeIdent(o.name)};` };
  }

  private async foreignKeys(table: string): Promise<TableForeignKey[]> {
    // "to" is NULL when the key points at the parent's primary key without naming it.
    const rows = await this.query(
      `SELECT f.id, f."from", f."table", f.on_update, f.on_delete,
              coalesce(f."to", (SELECT name FROM pragma_table_info(f."table") WHERE pk = f.seq + 1)) AS ref
       FROM pragma_foreign_key_list(?) f ORDER BY f.id, f.seq`,
      [table],
    );
    const byId = new Map<number, TableForeignKey>();
    for (const r of rows) {
      const id = Number(r.id);
      let fk = byId.get(id);
      if (!fk) {
        fk = {
          name: `fk_${table}_${id}`,
          columns: [],
          refSchema: "",
          refTable: String(r.table),
          refColumns: [],
          onDelete: String(r.on_delete).replace(/ /g, "_"),
          onUpdate: String(r.on_update).replace(/ /g, "_"),
          isDisabled: !this.target.foreignKeys,
        };
        byId.set(id, fk);
      }
      fk.columns.push(String(r.from));
      fk.refColumns.push(String(r.ref ?? ""));
    }
    return [...byId.values()];
  }

  private async columns(table: string): Promise<ScriptTableColumn[]> {
    const [rows, fks] = await Promise.all([
      // hidden: 1 = internal to a virtual table, 2 and 3 = generated columns.
      this.query(`SELECT name, type, "notnull" AS required, pk, hidden FROM pragma_table_xinfo(?) WHERE hidden <> 1 ORDER BY cid`, [table]),
      this.foreignKeys(table),
    ]);
    const soleKey = rows.filter((r) => Number(r.pk) > 0).length === 1;
    return rows.map((r) => {
      const name = String(r.name);
      const fk = fks.find((f) => f.columns.includes(name));
      const isPrimaryKey = Number(r.pk) > 0;
      const rowidAlias = isPrimaryKey && soleKey && String(r.type).toUpperCase() === "INTEGER";
      return {
        name,
        ...parseDeclaredType(String(r.type)),
        nullable: !Number(r.required) && !rowidAlias,
        isPrimaryKey,
        isForeignKey: !!fk,
        fkTarget: fk ? `${fk.refTable}.${fk.refColumns[fk.columns.indexOf(name)]}` : null,
        collation: null,
        isIdentity: rowidAlias,
        identitySeed: null,
        identityIncrement: null,
        computedDefinition: Number(r.hidden) >= 2 ? "generated" : null,
        computedPersisted: Number(r.hidden) === 3,
      };
    });
  }

  async getTableColumns(_schema: string, table: string): Promise<TableColumn[]> {
    return (await this.columns(table)).map(
      ({ name, type, maxLength, precision, scale, nullable, isPrimaryKey, isForeignKey, fkTarget }) => ({
        name, type, maxLength, precision, scale, nullable, isPrimaryKey, isForeignKey, fkTarget,
      }),
    );
  }

  /** Browse columns: a table with no primary key gets its rowid as the key, so its rows can be edited. */
  private async browseColumns(table: string): Promise<TableColumn[]> {
    const [columns, [object]] = await Promise.all([this.getTableColumns("", table), this.query(`${OBJECTS} AND name = ? COLLATE NOCASE`, [table])]);
    if (columns.length === 0 || !object) throw new Error(`No such table or view: ${table}`);
    const hasRowid = object.type === "table" && !Number(object.wr) && !columns.some((c) => c.name.toLowerCase() === "rowid");
    if (!hasRowid || columns.some((c) => c.isPrimaryKey)) return columns;
    const rowid: TableColumn = {
      name: "rowid", type: "integer", maxLength: null, precision: null, scale: null,
      nullable: false, isPrimaryKey: true, isForeignKey: false, fkTarget: null,
    };
    return [rowid, ...columns];
  }

  private where(filters: TableFilter[] | undefined, columns: TableColumn[]): { sql: string; params: Array<string | number> } {
    const params: Array<string | number> = [];
    const parts = (filters ?? []).map((f) => {
      const ident = this.dialect.escapeIdent(this.requireColumn(columns, f.column));
      if (f.op === "is-null") return `${ident} IS NULL`;
      if (f.op === "not-null") return `${ident} IS NOT NULL`;
      const op = FILTER_OPS[f.op];
      if (!op) throw new Error(`Unknown filter op "${f.op}"`);
      params.push(f.value ?? "");
      return `${ident} ${op} ?`;
    });
    return { sql: parts.length > 0 ? ` WHERE ${parts.join(" AND ")}` : "", params };
  }

  private requireColumn(columns: TableColumn[], name: string): string {
    const col = columns.find((c) => c.name.toLowerCase() === name.toLowerCase());
    if (!col) throw new Error(`Unknown column "${name}"`);
    return col.name;
  }

  async countRows(_schema: string, table: string, opts?: { filters?: TableFilter[] }): Promise<number> {
    const where = this.where(opts?.filters, await this.browseColumns(table));
    const { rows } = await this.values(`SELECT count(*) FROM ${this.dialect.escapeIdent(table)}${where.sql}`, where.params);
    return Number(rows[0]![0]);
  }

  async readTablePage(
    _schema: string,
    table: string,
    opts: { offset: number; limit: number; orderBy?: TableSort[]; filters?: TableFilter[]; fullValues?: boolean },
  ): Promise<TablePage> {
    const columns = await this.browseColumns(table);
    const q = (name: string) => this.dialect.escapeIdent(name);
    const pk = columns.filter((c) => c.isPrimaryKey);
    const stable = (pk.length > 0 ? pk : [columns[0]!]).map((c) => c.name);
    const sort = (opts.orderBy ?? []).map((s) => ({ name: this.requireColumn(columns, s.column), dir: s.dir === "desc" ? "DESC" : "ASC" }));
    const order = [...sort.map((s) => `${q(s.name)} ${s.dir}`), ...stable.filter((c) => !sort.some((s) => s.name === c)).map(q)];
    const where = this.where(opts.filters, columns);
    const limit = Math.min(Math.max(1, Math.floor(opts.limit)), this.rowCap);
    const { rows } = await this.values(
      `SELECT ${columns.map((c) => q(c.name)).join(", ")} FROM ${q(table)}${where.sql} ORDER BY ${order.join(", ")} ` +
        this.dialect.page(Math.max(0, Math.floor(opts.offset)), limit),
      where.params,
      opts.fullValues,
    );
    return { columns, rows, orderBy: stable };
  }

  async getIndexes(_schema: string, table: string): Promise<TableIndex[]> {
    const rows = await this.query(
      `SELECT l.name, l."unique" AS uniq, l.origin, l.partial, m.sql, x.name AS col, x."desc" AS descending
       FROM pragma_index_list(?) l JOIN pragma_index_xinfo(l.name) x LEFT JOIN sqlite_master m ON m.type = 'index' AND m.name = l.name
       WHERE x.key = 1 ORDER BY l.seq, x.seqno`,
      [table],
    );
    const byName = new Map<string, TableIndex>();
    for (const r of rows) {
      const name = String(r.name);
      let idx = byName.get(name);
      if (!idx) {
        idx = {
          name,
          typeDesc: "BTREE",
          isUnique: !!Number(r.uniq),
          isPrimaryKey: r.origin === "pk",
          isUniqueConstraint: r.origin === "u",
          filterDefinition: Number(r.partial) && r.sql ? partialIndexFilter(String(r.sql)) : null,
          keyColumns: [],
          includedColumns: [],
        };
        byName.set(name, idx);
      }
      idx.keyColumns.push({ name: r.col == null ? "(expression)" : String(r.col), descending: !!Number(r.descending) });
    }
    return [...byName.values()];
  }

  // Traces: BASED-TABLE-DESIGN
  async getTableDesign(_schema: string, name: string): Promise<TableDesign> {
    const rows = await this.query(`SELECT type, name, sql FROM sqlite_master WHERE tbl_name = ? COLLATE NOCASE AND sql IS NOT NULL ORDER BY type`, [name]);
    const table = rows.find((r) => r.type === "table");
    if (!table) throw new Error(`No such table: ${name}`);
    const others = rows.filter((r) => r !== table).map((r) => ({ type: String(r.type), name: String(r.name), sql: String(r.sql) }));
    return sqliteDesign(
      String(table.name),
      { table: String(table.sql), others: others.map(({ name: n, sql }) => ({ name: n, sql })), foreignKeys: this.target.foreignKeys },
      others
        .filter((o) => o.type === "index")
        .map((o) => {
          const plain = readPlainIndex(o.sql, "sqlite");
          return { id: `i:${o.name}`, was: o.name, name: o.name, columns: (plain ?? []).map((c) => ({ column: `c:${c.name}`, descending: c.descending })), unique: /^\s*create\s+unique/i.test(o.sql), locked: plain ? null : o.sql };
        }),
    );
  }

  async getObjectDefinition(_schema: string, name: string): Promise<string | null> {
    const [row] = await this.query(`SELECT sql FROM sqlite_master WHERE name = ? COLLATE NOCASE AND type <> 'index'`, [name]);
    return row?.sql == null ? null : `${String(row.sql)};`;
  }

  async getTableDetails(_schema: string, name: string): Promise<TableDetails> {
    const [columns, indexes, foreignKeys, defaults, triggers] = await Promise.all([
      this.columns(name),
      this.getIndexes("", name),
      this.foreignKeys(name),
      this.query(`SELECT name, dflt_value FROM pragma_table_info(?) WHERE dflt_value IS NOT NULL`, [name]),
      this.query(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? COLLATE NOCASE ORDER BY name`, [name]),
    ]);
    if (columns.length === 0) throw new Error(`No such table or view: ${name}`);
    return {
      schema: "",
      name,
      columns,
      indexes,
      foreignKeys,
      checkConstraints: [],
      defaultConstraints: defaults.map((d) => ({ name: `df_${name}_${d.name}`, column: String(d.name), definition: String(d.dflt_value) })),
      triggers: triggers.map((t) => ({ name: String(t.name), isDisabled: false, ...describeTriggerSql(String(t.sql)) })),
    };
  }

  // Traces: BASED-SQLITE-SCRIPT — SQLite keeps the exact CREATE text, so nothing is rebuilt.
  async scriptObject(input: ScriptInput, action: ScriptAction): Promise<string> {
    const name = input.kind === "table" ? input.details.name : input.name;
    const target = this.dialect.escapeIdent(name);
    const kind = input.kind === "table" ? "TABLE" : input.type.toUpperCase();
    const drop = `DROP ${kind} IF EXISTS ${target};`;
    const create = async () => {
      const rows = await this.query(
        `SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND (name = ?1 COLLATE NOCASE OR (tbl_name = ?1 COLLATE NOCASE AND type IN ('index', 'trigger')))
         ORDER BY CASE type WHEN 'index' THEN 1 WHEN 'trigger' THEN 2 ELSE 0 END, name`,
        [name],
      );
      if (rows.length === 0) throw new Error(`No CREATE text for ${name}`);
      return rows.map((r) => `${String(r.sql)};`).join("\n\n");
    };
    switch (action) {
      case "create":
        return create();
      case "drop":
        return drop;
      case "drop-create":
        return `${drop}\n\n${await create()}`;
      case "alter":
        if (input.kind === "table") throw new Error("SQLite cannot script a table as ALTER. Script it as CREATE.");
        return `${drop}\n\n${await create()}`;
      case "select": {
        const cols = input.kind === "table" ? input.details.columns.map((c) => `  ${this.dialect.escapeIdent(c.name)}`).join(",\n") : "  *";
        return `SELECT\n${cols}\nFROM ${target}\nLIMIT 1000;`;
      }
      case "insert": {
        if (input.kind !== "table") throw new Error("INSERT can be scripted only for a table.");
        const cols = input.details.columns.filter((c) => !c.isIdentity && c.computedDefinition == null);
        return `INSERT INTO ${target} (${cols.map((c) => this.dialect.escapeIdent(c.name)).join(", ")})\nVALUES (${cols
          .map((c) => `/* ${c.name}${c.type ? ` (${c.type})` : ""} */`)
          .join(", ")});`;
      }
    }
  }

  async getRelations(): Promise<RelationsGraph> {
    const tables = (await this.listObjects()).filter((o) => o.type === "table");
    const loaded = await Promise.all(tables.map(async (t) => ({ name: t.name, columns: await this.columns(t.name), fks: await this.foreignKeys(t.name) })));
    return {
      tables: loaded.map((t) => ({
        schema: "",
        name: t.name,
        columns: t.columns.map(({ name, type, isPrimaryKey, isForeignKey, nullable }) => ({ name, type, isPrimaryKey, isForeignKey, nullable })),
      })),
      foreignKeys: loaded.flatMap((t) =>
        t.fks.map((fk) => ({
          name: fk.name, schema: "", table: t.name, columns: fk.columns, refSchema: "",
          // The parent may be written in another case than its own CREATE text.
          refTable: tables.find((o) => o.name.toLowerCase() === fk.refTable.toLowerCase())?.name ?? fk.refTable,
          refColumns: fk.refColumns,
        })),
      ),
    };
  }

  /** All columns, for the editor's completion. */
  async listAllColumns(): Promise<Array<{ schema: string; table: string; column: string; type: string; isPrimaryKey: boolean }>> {
    const rows = await this.query(
      `SELECT o.name AS tbl, x.name AS col, x.type, x.pk FROM (${OBJECTS}) o JOIN pragma_table_xinfo(o.name) x WHERE x.hidden <> 1 ORDER BY o.name, x.cid`,
    );
    return rows.map((r) => ({
      schema: "", table: String(r.tbl), column: String(r.col), type: String(r.type).toLowerCase(), isPrimaryKey: Number(r.pk) > 0,
    }));
  }

  async runCommands(commands: DbCommand[]): Promise<CommandResult> {
    try {
      const { process: main } = await this.open();
      return { rowsAffected: (await main.request({ op: "commands", commands })) as number[], error: null };
    } catch (err) {
      return { rowsAffected: [], error: err instanceof Error ? err.message : String(err) };
    }
  }

  private session(readOnly: boolean): SqliteSession {
    // A tab must not create a file that the user deleted after they connected.
    return new SqliteSession({ ...this.target, create: false }, this.rowCap, readOnly, () => this.values("SELECT count(*) FROM sqlite_master"));
  }

  execute(sql: string, onChunk: (chunk: QueryChunk) => void, opts: ExecuteOptions = {}): QueryExecution {
    return executeOnce(this.session(!!opts.readOnly), sql, onChunk, opts);
  }

  openSession(): QuerySession {
    return this.session(false);
  }
}
