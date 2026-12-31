// Traces: BASED-MYSQL-ENGINE, BASED-MYSQL-SCRIPT
import { readFileSync } from "node:fs";
import mysql from "mysql2";
import { settingStr } from "./connectionSettings";
import { MYSQL_DIALECT, type SqlDialect } from "./dialect";
import type { SecretProvider } from "./entra";
import { MysqlConnection, mysqlMessage, mysqlValue, RAW_CAST, type MysqlField } from "./mysqlConnection";
import { DEFAULT_ROW_CAP } from "./rowcap";
import type { ScriptAction, ScriptInput } from "./scripter";
import { mysqlActivity, mysqlLocks, mysqlStop } from "./serverActivity";
import { executeOnce, ServerSession } from "./serverSession";
import { mysqlDesign } from "./tableDesign";
import type { Tunnel } from "./tunnel";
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
  ServerActivity,
  ServerLock,
  StopSession,
  EngineCapabilities,
  ExecuteOptions,
  QueryChunk,
  QueryExecution,
  QuerySession,
  RelationsForeignKey,
  RelationsGraph,
  RoutineParameter,
  ScriptTableColumn,
  TableCheckConstraint,
  TableColumn,
  TableDetails,
  TableFilter,
  TableForeignKey,
  TableIndex,
  TablePage,
  TableSort,
  TestResult,
} from "./types";

interface ColumnRow {
  tab: string;
  name: string;
  data_type: string;
  full_type: string;
  len: number | null;
  prec: number | null;
  scale: number | null;
  nullable: string;
  col_key: string;
  extra: string;
  def: string | null;
  expr: string | null;
  collation: string | null;
}

interface ForeignKeyRow {
  name: string;
  tab: string;
  col: string;
  ref_schema: string;
  ref_table: string;
  ref_col: string;
  on_delete: string;
  on_update: string;
}

type RoutineType = "PROCEDURE" | "FUNCTION";

const LENGTH_TYPES = /^(var)?(char|binary)$/;
const FILTER_OPS: Record<string, string> = { eq: "=", ne: "<>", gt: ">", ge: ">=", lt: "<", le: "<=" };
const SYSTEM_DATABASES = "'information_schema', 'performance_schema', 'mysql', 'sys'";

/** `other_db.` stays in front of a foreign key's target only when the target is in another database. */
const refName = (r: ForeignKeyRow) => `${r.ref_schema ? `${r.ref_schema}.` : ""}${r.ref_table}.${r.ref_col}`;

function toColumn(r: ColumnRow, fk: ForeignKeyRow | undefined): TableColumn {
  const typeName = r.data_type === "enum" || r.data_type === "set" ? r.full_type : r.data_type;
  return {
    name: r.name,
    type: /\bunsigned\b/.test(r.full_type) ? `${typeName} unsigned` : typeName,
    maxLength: LENGTH_TYPES.test(r.data_type) ? r.len : null,
    precision: r.data_type === "decimal" ? r.prec : null,
    scale: r.data_type === "decimal" ? r.scale : null,
    nullable: r.nullable === "YES",
    isPrimaryKey: r.col_key === "PRI",
    isForeignKey: fk != null,
    fkTarget: fk ? refName(fk) : null,
  };
}

const edgeOf = ({ name, table, columns, refSchema, refTable, refColumns }: TableForeignKey & { table: string }): RelationsForeignKey => ({ name, schema: "", table, columns, refSchema, refTable, refColumns });

export class MysqlAdapter implements DatabaseAdapter {
  capabilities: EngineCapabilities = {
    sql: true,
    search: false,
    write: true,
    createTable: false,
    orderedBrowse: true,
    script: true,
    relations: true,
    engine: "mysql",
    variant: "mysql",
    containers: null,
    wherePredicate: false,
    structuredFilters: true,
    countRows: true,
    takeByKey: false,
    transactions: true,
    indexIntrospect: true,
    tableDesign: true,
    catalog: ["index", "trigger"],
    stopSession: ["cancel", "end"],
  };
  readonly dialect: SqlDialect = MYSQL_DIALECT;
  readonly database: string;
  private readonly rowCap: number;
  private readonly tunnel: Tunnel | null;
  private pool: mysql.Pool | null = null;
  private isMariaDb: Promise<boolean> | null = null;
  private readonly listeners: Array<(status: ConnectionStatus, detail?: string) => void> = [];

  constructor(
    private readonly cfg: ConnectionConfig,
    private readonly getSecret: SecretProvider,
    opts?: { database?: string; rowCap?: number; tunnel?: Tunnel | null },
  ) {
    this.tunnel = opts?.tunnel ?? null;
    this.database = opts?.database || cfg.database;
    this.rowCap = opts?.rowCap ?? DEFAULT_ROW_CAP;
  }

  onStatus(cb: (status: ConnectionStatus, detail?: string) => void): void {
    this.listeners.push(cb);
  }

  private emit(status: ConnectionStatus): void {
    for (const cb of this.listeners) cb(status);
  }

  private config(): mysql.ConnectionOptions {
    const tls = settingStr(this.cfg, "tls") ?? "verify";
    const ca = settingStr(this.cfg, "caFile");
    const host = settingStr(this.cfg, "host") ?? "localhost";
    const port = Number(settingStr(this.cfg, "port") ?? 3306);
    return {
      host,
      port,
      user: settingStr(this.cfg, "username"),
      password: this.getSecret(this.cfg.id) ?? "",
      database: this.database || undefined,
      charset: "utf8mb4_unicode_ci",
      connectTimeout: 15_000,
      supportBigNumbers: true,
      // A server must not be able to ask for a file from this computer.
      flags: ["-LOCAL_FILES"],
      ...(tls === "off" ? {} : { ssl: { rejectUnauthorized: tls === "verify", verifyIdentity: tls === "verify", ...(ca ? { ca: readFileSync(ca, "utf8") } : {}) } }),
      ...(this.tunnel ? { stream: () => this.tunnel!.socket().connect(port, host) } : {}),
    } as mysql.ConnectionOptions;
  }

  private openPool(): mysql.Pool {
    this.pool ??= mysql.createPool({ ...this.config(), connectionLimit: 4, maxIdle: 4, idleTimeout: 5 * 60_000 });
    return this.pool;
  }

  private query<T>(sql: string, values: unknown[] = []): Promise<T[]> {
    return new Promise((resolve, reject) => {
      const done = (err: unknown, rows: unknown) => (err ? reject(new Error(mysqlMessage(err))) : resolve(rows as T[]));
      if (values.length > 0) this.openPool().execute(sql, values as never, done);
      else this.openPool().query(sql, done);
    });
  }

  async connect(): Promise<void> {
    this.emit("connecting");
    if (await this.mariaDb()) this.capabilities = { ...this.capabilities, catalog: ["index", "trigger", "sequence"] };
    this.emit("connected");
  }

  async disconnect(): Promise<void> {
    const pool = this.pool;
    this.pool = null;
    if (pool) await new Promise<void>((resolve) => pool.end(() => resolve()));
    this.tunnel?.close();
    this.emit("disconnected");
  }

  async probe(): Promise<TestResult> {
    try {
      const [row] = await this.query<{ version: string; comment: string; who: string }>("SELECT VERSION() AS version, @@version_comment AS comment, CURRENT_USER() AS who");
      return { ok: true, serverVersion: `${/mariadb/i.test(row!.version) ? "" : "MySQL "}${row!.version} (${row!.comment})`, identity: row!.who };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      await this.disconnect();
    }
  }

  private mariaDb(): Promise<boolean> {
    this.isMariaDb ??= this.query<{ v: string }>("SELECT VERSION() AS v").then(
      ([r]) => /mariadb/i.test(r!.v),
      (err) => {
        this.isMariaDb = null;
        throw err;
      },
    );
    return this.isMariaDb;
  }

  async listDatabases(): Promise<string[]> {
    const rows = await this.query<{ name: string }>(
      `SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA WHERE SCHEMA_NAME NOT IN (${SYSTEM_DATABASES}) OR SCHEMA_NAME = DATABASE() ORDER BY SCHEMA_NAME`,
    );
    return rows.map((r) => r.name);
  }

  /** A MySQL schema is a database, so the database picker already covers it. */
  async listSchemas(): Promise<string[]> {
    return [];
  }

  async listObjects(): Promise<DbObject[]> {
    const rows = await this.query<{ name: string; type: DbObject["type"] }>(
      `SELECT TABLE_NAME AS name, IF(TABLE_TYPE LIKE '%VIEW', 'view', 'table') AS type FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE <> 'SEQUENCE'
       UNION ALL
       SELECT ROUTINE_NAME, LOWER(ROUTINE_TYPE) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = DATABASE() AND ROUTINE_TYPE IN ('PROCEDURE', 'FUNCTION')
       ORDER BY 1`,
    );
    return rows.map((r) => ({ schema: "", name: r.name, type: r.type }));
  }

  // Traces: BASED-EXPLORER-CATALOG
  listCatalog(kind: CatalogKind): Promise<CatalogObject[]> {
    const lists: Partial<Record<CatalogKind, string>> = {
      index: `SELECT INDEX_NAME AS name, TABLE_NAME AS \`table\`, LOWER(CONCAT(IF(MIN(NON_UNIQUE) = 0, 'unique ', ''), MIN(INDEX_TYPE))) AS detail
        FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND INDEX_NAME <> 'PRIMARY' GROUP BY INDEX_NAME, TABLE_NAME`,
      trigger: "SELECT TRIGGER_NAME AS name, EVENT_OBJECT_TABLE AS `table`, NULL AS detail FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE()",
      sequence: "SELECT TABLE_NAME AS name, NULL AS `table`, NULL AS detail FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'SEQUENCE'",
    };
    return lists[kind] ? this.query<CatalogObject>(`SELECT '${kind}' AS type, '' AS \`schema\`, o.* FROM (${lists[kind]}) o ORDER BY o.name, o.\`table\``) : Promise.resolve([]);
  }

  async catalogDdl(o: CatalogObject): Promise<{ create: string; drop: string }> {
    const name = this.dialect.escapeIdent(o.name);
    if (o.type === "trigger") return { create: withDelimiter([await this.showCreate("TRIGGER", o.name)]), drop: `DROP TRIGGER IF EXISTS ${name};` };
    if (o.type === "sequence") return { create: `${await this.showCreate("SEQUENCE", o.name)};`, drop: `DROP SEQUENCE IF EXISTS ${name};` };
    if (o.type !== "index" || !o.table) throw new Error(`No ${o.type} ${o.name} in this database.`);
    // The server's own key line keeps prefix lengths, expressions, and options that the catalog tables spread out.
    const table = this.dialect.escapeIdent(o.table);
    const lines = (await this.showCreate("TABLE", o.table)).split("\n");
    for (const line of lines) {
      const [, kind = "", rest] = /^\s*(UNIQUE |FULLTEXT |SPATIAL |VECTOR )?KEY (.*?),?\s*$/.exec(line) ?? [];
      if (rest?.startsWith(`${name} `)) return { create: `CREATE ${kind}INDEX ${name} ON ${table} ${rest.slice(name.length + 1)};`, drop: `DROP INDEX ${name} ON ${table};` };
    }
    throw new Error(`No index ${o.name} on ${o.table}.`);
  }

  private readonly run = <T>(text: string, values?: unknown[]) => this.query<T>(text, values);
  async listSessions(): Promise<ServerActivity> {
    return mysqlActivity(this.run, await this.mariaDb());
  }
  async listLocks(sessionId: string): Promise<ServerLock[]> {
    return mysqlLocks(this.run, await this.mariaDb(), sessionId);
  }
  stopSession(target: StopSession): Promise<void> {
    return mysqlStop(this.run, target);
  }

  private columnRows(table?: string): Promise<ColumnRow[]> {
    return this.query<ColumnRow>(
      `SELECT TABLE_NAME AS tab, COLUMN_NAME AS name, DATA_TYPE AS data_type, COLUMN_TYPE AS full_type, CHARACTER_MAXIMUM_LENGTH AS len,
              NUMERIC_PRECISION AS prec, NUMERIC_SCALE AS scale, IS_NULLABLE AS nullable, COLUMN_KEY AS col_key, EXTRA AS extra,
              COLUMN_DEFAULT AS def, GENERATION_EXPRESSION AS expr, COLLATION_NAME AS collation
         FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()${table === undefined ? "" : " AND TABLE_NAME = ?"}
        ORDER BY TABLE_NAME, ORDINAL_POSITION`,
      table === undefined ? [] : [table],
    );
  }

  private foreignKeyRows(table?: string): Promise<ForeignKeyRow[]> {
    return this.query<ForeignKeyRow>(
      `SELECT k.CONSTRAINT_NAME AS name, k.TABLE_NAME AS tab, k.COLUMN_NAME AS col, IF(k.REFERENCED_TABLE_SCHEMA = DATABASE(), '', k.REFERENCED_TABLE_SCHEMA) AS ref_schema,
              k.REFERENCED_TABLE_NAME AS ref_table, k.REFERENCED_COLUMN_NAME AS ref_col, r.DELETE_RULE AS on_delete, r.UPDATE_RULE AS on_update
         FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r
           ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND r.TABLE_NAME = k.TABLE_NAME
        WHERE k.TABLE_SCHEMA = DATABASE() AND k.REFERENCED_TABLE_NAME IS NOT NULL${table === undefined ? "" : " AND k.TABLE_NAME = ?"}
        ORDER BY k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
      table === undefined ? [] : [table],
    );
  }

  async getTableColumns(_schema: string, table: string): Promise<TableColumn[]> {
    const [columns, keys] = await Promise.all([this.columnRows(table), this.foreignKeyRows(table)]);
    return columns.map((c) => toColumn(c, keys.find((k) => k.col === c.name)));
  }

  async listAllColumns(): Promise<Array<{ schema: string; table: string; column: string; type: string; isPrimaryKey: boolean }>> {
    return (await this.columnRows()).map((r) => ({ schema: "", table: r.tab, column: r.name, type: r.full_type, isPrimaryKey: r.col_key === "PRI" }));
  }

  private where(filters: TableFilter[] | undefined, columns: TableColumn[]): { sql: string; params: Array<string | number> } {
    const params: Array<string | number> = [];
    const parts = (filters ?? []).map((f) => {
      const ident = this.dialect.escapeIdent(this.requireColumn(columns, f.column).name);
      if (f.op === "is-null") return `${ident} IS NULL`;
      if (f.op === "not-null") return `${ident} IS NOT NULL`;
      params.push(String(f.value ?? ""));
      if (f.op === "like") return `CAST(${ident} AS CHAR) LIKE ?`;
      const op = FILTER_OPS[f.op];
      if (!op) throw new Error(`Unknown filter op "${f.op}"`);
      return `${ident} ${op} ?`;
    });
    return { sql: parts.length > 0 ? ` WHERE ${parts.join(" AND ")}` : "", params };
  }

  private requireColumn(columns: TableColumn[], name: string): TableColumn {
    const col = columns.find((c) => c.name.toLowerCase() === name.toLowerCase());
    if (!col) throw new Error(`Unknown column "${name}"`);
    return col;
  }

  private async requireColumns(table: string): Promise<TableColumn[]> {
    const columns = await this.getTableColumns("", table);
    if (columns.length === 0) throw new Error(`No such table or view: ${table}`);
    return columns;
  }

  async countRows(_schema: string, table: string, opts?: { filters?: TableFilter[] }): Promise<number> {
    const where = this.where(opts?.filters, await this.requireColumns(table));
    const [row] = await this.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${this.dialect.escapeIdent(table)}${where.sql}`, where.params);
    return Number(row!.n);
  }

  async readTablePage(
    _schema: string,
    table: string,
    opts: { offset: number; limit: number; orderBy?: TableSort[]; filters?: TableFilter[]; fullValues?: boolean },
  ): Promise<TablePage> {
    const columns = await this.requireColumns(table);
    const q = (name: string) => this.dialect.escapeIdent(name);
    const sort = (opts.orderBy ?? []).map((s) => ({ name: this.requireColumn(columns, s.column).name, dir: s.dir === "desc" ? "DESC" : "ASC" }));
    const pk = columns.filter((c) => c.isPrimaryKey).map((c) => c.name);
    const order = [...sort.map((s) => `${q(s.name)} ${s.dir}`), ...pk.filter((c) => !sort.some((s) => s.name === c)).map(q)];
    const where = this.where(opts.filters, columns);
    const limit = Math.min(Math.max(1, Math.floor(opts.limit)), this.rowCap);
    const sql =
      `SELECT ${columns.map((c) => q(c.name)).join(", ")} FROM ${q(table)}${where.sql}` +
      `${order.length > 0 ? ` ORDER BY ${order.join(", ")}` : ""} ${this.dialect.page(Math.max(0, Math.floor(opts.offset)), limit)}`;
    return new Promise((resolve, reject) => {
      // The text protocol keeps each value in the same form as a query tab shows it.
      this.openPool().query({ sql, values: where.params, rowsAsArray: true, typeCast: RAW_CAST } as mysql.QueryOptions, (err, rows, fields) => {
        if (err) return reject(new Error(mysqlMessage(err)));
        const meta = fields as unknown as MysqlField[];
        resolve({ columns, rows: (rows as unknown as Array<Array<Buffer | null>>).map((row) => row.map((v, i) => mysqlValue(meta[i]!, v, opts.fullValues))), orderBy: pk });
      });
    });
  }

  async getIndexes(_schema: string, table: string): Promise<TableIndex[]> {
    const rows = await this.query<{ name: string; type: string; non_unique: number; col: string | null; dir: string | null; sub: number | null }>(
      `SELECT INDEX_NAME AS name, INDEX_TYPE AS type, NON_UNIQUE AS non_unique, COLUMN_NAME AS col, COLLATION AS dir, SUB_PART AS sub
         FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY INDEX_NAME <> 'PRIMARY', INDEX_NAME, SEQ_IN_INDEX`,
      [table],
    );
    const byName = new Map<string, TableIndex>();
    for (const r of rows) {
      let index = byName.get(r.name);
      if (!index) {
        const unique = Number(r.non_unique) === 0;
        index = { name: r.name, typeDesc: r.type, isUnique: unique, isPrimaryKey: r.name === "PRIMARY", isUniqueConstraint: unique && r.name !== "PRIMARY", filterDefinition: null, keyColumns: [], includedColumns: [] };
        byName.set(r.name, index);
      }
      index.keyColumns.push({ name: `${r.col ?? "(expression)"}${r.sub ? `(${r.sub})` : ""}`, descending: r.dir === "D" });
    }
    return [...byName.values()];
  }

  private groupKeys(rows: ForeignKeyRow[]): Array<TableForeignKey & { table: string }> {
    const keys = new Map<string, TableForeignKey & { table: string }>();
    for (const r of rows) {
      const id = JSON.stringify([r.tab, r.name]);
      let key = keys.get(id);
      if (!key) {
        const rule = (s: string) => s.replace(" ", "_");
        key = { name: r.name, table: r.tab, columns: [], refSchema: r.ref_schema, refTable: r.ref_table, refColumns: [], onDelete: rule(r.on_delete), onUpdate: rule(r.on_update), isDisabled: false };
        keys.set(id, key);
      }
      key.columns.push(r.col);
      key.refColumns.push(r.ref_col);
    }
    return [...keys.values()];
  }

  private async checks(table: string): Promise<TableCheckConstraint[]> {
    // MariaDB can use one constraint name in several tables. MySQL before 8.0.16 has no such view.
    const sameTable = (await this.mariaDb()) ? " AND c.TABLE_NAME = t.TABLE_NAME" : "";
    const rows = await this.query<{ name: string; def: string }>(
      `SELECT c.CONSTRAINT_NAME AS name, c.CHECK_CLAUSE AS def FROM information_schema.TABLE_CONSTRAINTS t JOIN information_schema.CHECK_CONSTRAINTS c
           ON c.CONSTRAINT_SCHEMA = t.CONSTRAINT_SCHEMA AND c.CONSTRAINT_NAME = t.CONSTRAINT_NAME${sameTable}
        WHERE t.CONSTRAINT_TYPE = 'CHECK' AND t.TABLE_SCHEMA = DATABASE() AND t.TABLE_NAME = ? ORDER BY 1`,
      [table],
    ).catch(() => []);
    return rows.map((r) => ({ name: r.name, definition: r.def, column: null, isDisabled: false }));
  }

  async getTableDetails(_schema: string, name: string): Promise<TableDetails> {
    const [rows, keys, indexes, checkConstraints, triggers, maria] = await Promise.all([
      this.columnRows(name),
      this.foreignKeyRows(name),
      this.getIndexes("", name),
      this.checks(name),
      this.query<{ name: string; event: string }>(
        "SELECT TRIGGER_NAME AS name, EVENT_MANIPULATION AS event FROM information_schema.TRIGGERS WHERE EVENT_OBJECT_SCHEMA = DATABASE() AND EVENT_OBJECT_TABLE = ? ORDER BY ACTION_TIMING DESC, EVENT_MANIPULATION, ACTION_ORDER",
        [name],
      ),
      this.mariaDb(),
    ]);
    if (rows.length === 0) throw new Error(`No such table or view: ${name}`);
    // MariaDB gives an expression. MySQL gives a bare value, and marks an expression in `extra`.
    const defaultOf = (r: ColumnRow) =>
      maria || /DEFAULT_GENERATED/.test(r.extra) || /^CURRENT_TIMESTAMP/i.test(r.def!) || (r.prec != null && r.data_type !== "bit") ? r.def! : `'${r.def!.replace(/'/g, "''")}'`;
    return {
      schema: "",
      name,
      columns: rows.map(
        (r): ScriptTableColumn => ({
          ...toColumn(r, keys.find((k) => k.col === r.name)),
          collation: r.collation,
          isIdentity: /auto_increment/i.test(r.extra),
          identitySeed: null,
          identityIncrement: null,
          computedDefinition: r.expr || null,
          computedPersisted: /STORED|PERSISTENT/i.test(r.extra),
        }),
      ),
      indexes,
      foreignKeys: this.groupKeys(keys).map(({ table: _t, ...fk }) => fk),
      checkConstraints,
      defaultConstraints: rows.filter((r) => r.def != null && !(maria && r.def === "NULL")).map((r) => ({ name: "", column: r.name, definition: defaultOf(r) })),
      triggers: triggers.map((t) => ({ name: t.name, isInsteadOf: false, isDisabled: false, events: [t.event] })),
    };
  }

  /** The server's own CREATE text: the one column of SHOW CREATE whose name starts so. */
  private async showCreate(kind: "TABLE" | "VIEW" | "TRIGGER" | "SEQUENCE" | RoutineType, name: string): Promise<string> {
    const [row] = await this.query<Record<string, string | null>>(`SHOW CREATE ${kind} ${this.dialect.escapeIdent(name)}`);
    const text = Object.entries(row ?? {}).find(([key]) => /^(Create |SQL Original)/i.test(key))?.[1];
    if (!text) throw new Error(`This account has no permission to read the text of ${name}.`);
    return text;
  }

  // Traces: BASED-TABLE-DESIGN
  async getTableDesign(_schema: string, name: string): Promise<TableDesign> {
    const [text, details] = await Promise.all([this.showCreate("TABLE", name), this.getTableDetails("", name)]);
    return mysqlDesign(name, text, details.foreignKeys);
  }

  private routineTypes(name: string): Promise<RoutineType[]> {
    return this.query<{ type: RoutineType }>("SELECT ROUTINE_TYPE AS type FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = DATABASE() AND ROUTINE_NAME = ? ORDER BY 1", [name]).then((rows) => rows.map((r) => r.type));
  }

  private async isView(name: string): Promise<boolean> {
    return (await this.query("SELECT 1 FROM information_schema.VIEWS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?", [name])).length > 0;
  }

  async getObjectDefinition(_schema: string, name: string): Promise<string | null> {
    if (await this.isView(name)) return `${(await this.showCreate("VIEW", name)).replace(/^CREATE (?!OR REPLACE)/, "CREATE OR REPLACE ")};`;
    const texts = await Promise.all((await this.routineTypes(name)).map((type) => this.showCreate(type, name)));
    return texts.length === 0 ? null : withDelimiter(texts);
  }

  async getRoutineParameters(_schema: string, name: string): Promise<RoutineParameter[]> {
    const [type] = await this.routineTypes(name);
    const rows = await this.query<{ name: string | null; type: string; mode: string | null }>(
      `SELECT PARAMETER_NAME AS name, DTD_IDENTIFIER AS type, PARAMETER_MODE AS mode FROM information_schema.PARAMETERS
        WHERE SPECIFIC_SCHEMA = DATABASE() AND SPECIFIC_NAME = ? AND ROUTINE_TYPE = ? AND ORDINAL_POSITION > 0 ORDER BY ORDINAL_POSITION`,
      [name, type ?? "PROCEDURE"],
    );
    return rows.map((r, i) => ({ name: r.name ?? "", type: r.type, mode: (r.mode?.toLowerCase() ?? "in") as RoutineParameter["mode"], ordinal: i + 1 }));
  }

  async scriptObject(input: ScriptInput, action: ScriptAction): Promise<string> {
    const { name } = input.kind === "table" ? input.details : input;
    const target = this.dialect.escapeIdent(name);
    const create = async () => {
      if (input.kind !== "table") {
        const definition = await this.getObjectDefinition("", name);
        if (!definition) throw new Error(`No definition found for ${name}`);
        return definition;
      }
      // The next AUTO_INCREMENT value is data, not design.
      const table = (await this.showCreate("TABLE", name)).replace(/^(\).*?) AUTO_INCREMENT=\d+/m, "$1");
      const triggers = await Promise.all(input.details.triggers.map((t) => this.showCreate("TRIGGER", t.name)));
      return `${table};${triggers.length > 0 ? `\n\n${withDelimiter(triggers)}` : ""}`;
    };
    const drop = async () => {
      if (input.kind === "table") return `DROP TABLE IF EXISTS ${target};`;
      if (await this.isView(name)) return `DROP VIEW IF EXISTS ${target};`;
      return (await this.routineTypes(name)).map((type) => `DROP ${type} IF EXISTS ${target};`).join("\n");
    };
    switch (action) {
      case "create":
        return create();
      case "drop":
        return drop();
      case "drop-create":
        return `${await drop()}\n\n${await create()}`;
      case "alter":
        if (input.kind === "table") throw new Error("A table cannot be scripted as ALTER. Script it as CREATE.");
        // MySQL has no CREATE OR REPLACE for a routine.
        return (await this.isView(name)) ? create() : `${await drop()}\n\n${await create()}`;
      case "select": {
        const cols = input.kind === "table" ? input.details.columns.map((c) => `  ${this.dialect.escapeIdent(c.name)}`).join(",\n") : "  *";
        return `SELECT\n${cols}\nFROM ${target}\nLIMIT 1000;`;
      }
      case "insert": {
        if (input.kind !== "table") throw new Error("INSERT can be scripted only for a table.");
        const cols = input.details.columns.filter((c) => !c.isIdentity && c.computedDefinition == null);
        return `INSERT INTO ${target} (${cols.map((c) => this.dialect.escapeIdent(c.name)).join(", ")})\nVALUES (${cols.map((c) => `/* ${c.name} (${c.type}) */`).join(", ")});`;
      }
    }
  }

  async getTableRelations(_schema: string, table: string): Promise<RelationsForeignKey[]> {
    const keys = await this.foreignKeyRows();
    return this.groupKeys(keys.filter((k) => k.tab === table || (k.ref_schema === "" && k.ref_table === table))).map(edgeOf);
  }

  async getRelations(): Promise<RelationsGraph> {
    const [columns, keys, objects] = await Promise.all([this.columnRows(), this.foreignKeyRows(), this.listObjects()]);
    const isTable = new Set(objects.filter((o) => o.type === "table").map((o) => o.name));
    const linked = new Set(keys.map((k) => JSON.stringify([k.tab, k.col])));
    const tables = new Map<string, RelationsGraph["tables"][number]>();
    for (const r of columns) {
      if (!isTable.has(r.tab)) continue;
      if (!tables.has(r.tab)) tables.set(r.tab, { schema: "", name: r.tab, columns: [] });
      tables.get(r.tab)!.columns.push({ name: r.name, type: r.data_type, isPrimaryKey: r.col_key === "PRI", isForeignKey: linked.has(JSON.stringify([r.tab, r.name])), nullable: r.nullable === "YES" });
    }
    return {
      tables: [...tables.values()],
      foreignKeys: this.groupKeys(keys).map(edgeOf),
    };
  }

  async runCommands(commands: DbCommand[]): Promise<CommandResult> {
    let conn: mysql.PoolConnection | null = null;
    const send = (sql: string, values: unknown[] = []) =>
      new Promise<mysql.ResultSetHeader>((resolve, reject) => {
        const done = (err: unknown, result: unknown) => (err ? reject(err) : resolve(result as mysql.ResultSetHeader));
        if (values.length > 0) conn!.execute(sql, values as never, done);
        else conn!.query(sql, done);
      });
    try {
      conn = await new Promise<mysql.PoolConnection>((resolve, reject) => this.openPool().getConnection((err, c) => (err ? reject(err) : resolve(c))));
      await send("START TRANSACTION");
      const rowsAffected: number[] = [];
      for (const cmd of commands) {
        const values = (cmd.params ?? []).map((p) => {
          if (p.value !== null && typeof p.value === "object") throw new Error(`Cannot bind binary/complex value for parameter ${p.name}`);
          return typeof p.value === "boolean" ? Number(p.value) : p.value;
        });
        const { affectedRows } = await send(cmd.sql, values);
        if (affectedRows === 0 && /^(UPDATE|DELETE)/.test(cmd.sql)) {
          throw new Error("A row to change was not found, so nothing was saved. Refresh the table and try again.");
        }
        rowsAffected.push(affectedRows);
      }
      await send("COMMIT");
      conn.release();
      return { rowsAffected, error: null };
    } catch (err) {
      const clean = conn ? await send("ROLLBACK").then(() => true, () => false) : false;
      if (clean) conn!.release();
      else conn?.destroy();
      return { rowsAffected: [], error: mysqlMessage(err) };
    }
  }

  openSession(): QuerySession {
    return new ServerSession(
      () => MysqlConnection.open(this.config(), { cancelQuery: async (id) => void (await this.query(`KILL QUERY ${Number(id)}`)) }),
      this.rowCap,
    );
  }

  execute(sql: string, onChunk: (chunk: QueryChunk) => void, opts: ExecuteOptions = {}): QueryExecution {
    return executeOnce(this.openSession(), sql, onChunk, opts);
  }
}

/** A body holds `;`, so another delimiter has to end each statement. */
function withDelimiter(texts: string[]): string {
  let mark = "$$";
  while (texts.some((t) => t.includes(mark))) mark += "$";
  return `DELIMITER ${mark}\n${texts.map((t) => `${t}${mark}`).join("\n\n")}\nDELIMITER ;`;
}
