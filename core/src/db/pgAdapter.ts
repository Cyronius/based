// Traces: BASED-PG-ENGINE
import { readFileSync } from "node:fs";
import pg from "pg";
import { settingStr } from "./connectionSettings";
import { POSTGRES_DIALECT, type SqlDialect } from "./dialect";
import { listPgCatalog, PG_CATALOG, pgCatalogDdl } from "./pgCatalog";
import { PgConnection, pgMessage, pgValue, RAW_TYPES, type PgHooks } from "./pgConnection";
import type { SecretProvider } from "./entra";
import { scriptPgTable, type PgTableDdl } from "./pgScript";
import { anyWord, decodeVector, fuse, opclassMetric, parsePreview, previewSql, textQuery, textSource, vectorQuery, type PgSearchQuery, type PgSearchTable } from "./pgVector";
import { DEFAULT_ROW_CAP } from "./rowcap";
import type { ScriptAction, ScriptInput } from "./scripter";
import { runSearch, type SearchRecord } from "./searchPipeline";
import { readPlainIndex } from "./createTable";
import { pgActivity, pgLocks, pgStop } from "./serverActivity";
import { designFromDetails } from "./tableDesign";
import { executeOnce, ServerSession } from "./serverSession";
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
  SearchParams,
  SearchRows,
  TableColumn,
  TableDetails,
  TableFilter,
  TableForeignKey,
  TableIndex,
  TablePage,
  TableSort,
  TestResult,
  VectorSampleResult,
  WireValue,
} from "./types";
import type { Tunnel } from "./tunnel";

const USER_SCHEMA = `n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'`;
/** Functions that an extension brought are not the user's objects, and there can be hundreds. */
const NOT_FROM_EXTENSION = `NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.classid = 'pg_proc'::regclass AND d.deptype = 'e')`;

const RELATION = `(SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p', 'f', 'v', 'm'))`;

/** One row for each column, for one relation or for all of them. */
const columnsSql = (where: string) => `
  SELECT n.nspname AS schema, c.relname AS table, a.attname AS name, a.attnum::int AS num,
         format_type(a.atttypid, NULL) AS type, format_type(a.atttypid, a.atttypmod) AS full_type, a.atttypmod AS typmod,
         t.typname AS base_type,
         NOT a.attnotnull AS nullable, a.attidentity AS identity, a.attgenerated AS generated,
         pg_get_expr(ad.adbin, ad.adrelid) AS expr,
         CASE WHEN a.attcollation <> t.typcollation THEN quote_ident(co.collname) END AS collation,
         pg_get_serial_sequence(quote_ident(n.nspname) || '.' || quote_ident(c.relname), a.attname) AS sequence,
         EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY (i.indkey)) AS pk,
         (SELECT fn.nspname || '.' || fc.relname || '.' || fa.attname
            FROM pg_constraint k JOIN pg_class fc ON fc.oid = k.confrelid JOIN pg_namespace fn ON fn.oid = fc.relnamespace
            JOIN pg_attribute fa ON fa.attrelid = k.confrelid AND fa.attnum = k.confkey[array_position(k.conkey, a.attnum)]
           WHERE k.conrelid = c.oid AND k.contype = 'f' AND a.attnum = ANY (k.conkey) ORDER BY k.conname LIMIT 1) AS fk
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_type t ON t.oid = a.atttypid LEFT JOIN pg_collation co ON co.oid = a.attcollation
    LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
   WHERE a.attnum > 0 AND NOT a.attisdropped AND ${where}
   ORDER BY n.nspname, c.relname, a.attnum`;

interface ColumnRow {
  schema: string;
  table: string;
  name: string;
  type: string;
  full_type: string;
  typmod: number;
  base_type: string;
  nullable: boolean;
  identity: string;
  generated: string;
  expr: string | null;
  collation: string | null;
  sequence: string | null;
  pk: boolean;
  fk: string | null;
}

function toColumn(r: ColumnRow): TableColumn {
  const numeric = r.type === "numeric" && r.typmod > 4;
  const text = (r.type === "character varying" || r.type === "character") && r.typmod > 4;
  return {
    name: r.name,
    type: r.type,
    maxLength: text ? r.typmod - 4 : null,
    precision: numeric ? ((r.typmod - 4) >> 16) & 0xffff : null,
    scale: numeric ? (r.typmod - 4) & 0x7ff : null,
    nullable: r.nullable,
    isPrimaryKey: r.pk,
    isForeignKey: r.fk != null,
    fkTarget: r.fk,
    ...(r.base_type === "vector" || r.base_type === "halfvec"
      ? { type: r.base_type, isVector: true, vectorDimension: r.typmod > 0 ? r.typmod : null, elementType: r.base_type === "vector" ? "float32" : "float16" }
      : {}),
  };
}

const TEXT_COLUMN = /^(text|character varying|character|citext)$/;
const SEARCH_TIMEOUT_S = 60;
/** The most bytes of vectors that one map sample may hold. */
const SAMPLE_BYTES = 128 * 1024 * 1024;

const FK_ACTIONS: Record<string, string> = { a: "NO_ACTION", r: "RESTRICT", c: "CASCADE", n: "SET_NULL", d: "SET_DEFAULT" };
const FILTER_OPS: Record<string, string> = { eq: "=", ne: "<>", gt: ">", ge: ">=", lt: "<", le: "<=" };
const PARAM_MODES: Record<string, RoutineParameter["mode"]> = { i: "in", o: "out", b: "inout", v: "in", t: "out" };

const edgeOf = ({ name, schema, table, columns, refSchema, refTable, refColumns }: RelationsForeignKey): RelationsForeignKey => ({ name, schema, table, columns, refSchema, refTable, refColumns });

export class PgAdapter implements DatabaseAdapter {
  capabilities: EngineCapabilities = {
    sql: true,
    search: false,
    write: true,
    createTable: false,
    orderedBrowse: true,
    script: true,
    relations: true,
    engine: "postgres",
    variant: "postgres",
    containers: null,
    wherePredicate: false,
    structuredFilters: true,
    countRows: true,
    takeByKey: false,
    transactions: true,
    indexIntrospect: true,
    tableDesign: true,
    catalog: PG_CATALOG,
    stopSession: ["cancel", "end"],
  };
  readonly dialect: SqlDialect = POSTGRES_DIALECT;
  readonly database: string;
  private readonly rowCap: number;
  private readonly tunnel: Tunnel | null;
  private pool: Promise<pg.Pool> | null = null;
  private config: Promise<pg.ClientConfig> | null = null;
  private vectorExtension: Promise<{ schema: string; version: string } | null> | null = null;
  private readonly types = new Map<number, string>();
  private readonly listeners: Array<(status: ConnectionStatus, detail?: string) => void> = [];
  private readonly hooks: PgHooks = {
    typeNames: (oids) => this.typeNames(oids),
    cancelBackend: async (pid) => void (await this.query("SELECT pg_cancel_backend($1)", [pid])),
  };

  constructor(
    private readonly cfg: ConnectionConfig,
    private readonly getSecret: SecretProvider,
    opts?: { database?: string; rowCap?: number; tunnel?: Tunnel | null },
  ) {
    this.tunnel = opts?.tunnel ?? null;
    this.database = opts?.database || cfg.database || "postgres";
    this.rowCap = opts?.rowCap ?? DEFAULT_ROW_CAP;
  }

  onStatus(cb: (status: ConnectionStatus, detail?: string) => void): void {
    this.listeners.push(cb);
  }

  private emit(status: ConnectionStatus): void {
    for (const cb of this.listeners) cb(status);
  }

  private clientConfig(): Promise<pg.ClientConfig> {
    this.config ??= (async () => {
      const tls = settingStr(this.cfg, "tls") ?? "verify";
      const ca = settingStr(this.cfg, "caFile");
      return {
        host: settingStr(this.cfg, "host") ?? "localhost",
        port: Number(settingStr(this.cfg, "port") ?? 5432),
        user: settingStr(this.cfg, "username"),
        password: this.getSecret(this.cfg.id) ?? "",
        database: this.database,
        ssl: tls === "off" ? false : { rejectUnauthorized: tls === "verify", ...(ca ? { ca: readFileSync(ca, "utf8") } : {}) },
        application_name: "based",
        connectionTimeoutMillis: 15_000,
        keepAlive: true,
        ...(this.tunnel ? { stream: () => this.tunnel!.socket() } : {}),
      };
    })();
    return this.config;
  }

  private openPool(): Promise<pg.Pool> {
    this.pool ??= this.clientConfig().then((config) => {
      const pool = new pg.Pool({ ...config, max: 4, idleTimeoutMillis: 5 * 60_000 });
      // An idle connection that the server closes raises this; the next query opens another one.
      pool.on("error", () => {});
      return pool;
    });
    return this.pool;
  }

  private async query<T extends object>(text: string, values: unknown[] = []): Promise<T[]> {
    const pool = await this.openPool();
    try {
      return (await pool.query(text, values)).rows as T[];
    } catch (err) {
      throw new Error(pgMessage(err));
    }
  }

  async connect(): Promise<void> {
    this.emit("connecting");
    this.capabilities = { ...this.capabilities, search: (await this.extension()) != null };
    this.emit("connected");
  }

  /** The pgvector extension of this database, or null. */
  private extension(): Promise<{ schema: string; version: string } | null> {
    this.vectorExtension ??= this.query<{ schema: string; version: string }>(
      "SELECT n.nspname AS schema, e.extversion AS version FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'vector'",
    ).then(
      (rows) => rows[0] ?? null,
      (err) => {
        this.vectorExtension = null;
        throw err;
      },
    );
    return this.vectorExtension;
  }

  async disconnect(): Promise<void> {
    const pool = await this.pool?.catch(() => null);
    this.pool = null;
    this.config = null;
    this.vectorExtension = null;
    await pool?.end().catch(() => {});
    this.tunnel?.close();
    this.emit("disconnected");
  }

  async probe(): Promise<TestResult> {
    try {
      const [row] = await this.query<{ version: string; who: string }>("SELECT version() AS version, current_user AS who");
      return { ok: true, serverVersion: row!.version, identity: row!.who };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      await this.disconnect();
    }
  }

  private async typeNames(oids: number[]): Promise<Map<number, string>> {
    const missing = oids.filter((oid) => !this.types.has(oid));
    if (missing.length > 0) {
      const rows = await this.query<{ oid: number; name: string }>("SELECT oid::int8::text::bigint AS oid, format_type(oid, NULL) AS name FROM pg_type WHERE oid = ANY ($1::oid[])", [missing]);
      for (const r of rows) this.types.set(Number(r.oid), r.name);
    }
    return this.types;
  }

  async listDatabases(): Promise<string[]> {
    const rows = await this.query<{ name: string }>(
      "SELECT datname AS name FROM pg_database WHERE datallowconn AND NOT datistemplate AND has_database_privilege(oid, 'CONNECT') ORDER BY datname",
    );
    return rows.map((r) => r.name);
  }

  async listSchemas(): Promise<string[]> {
    return (await this.query<{ name: string }>(`SELECT n.nspname AS name FROM pg_namespace n WHERE ${USER_SCHEMA} ORDER BY n.nspname`)).map((r) => r.name);
  }

  async listObjects(): Promise<DbObject[]> {
    return this.query<DbObject>(
      `SELECT n.nspname AS schema, c.relname AS name, CASE WHEN c.relkind IN ('v', 'm') THEN 'view' ELSE 'table' END AS type
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p', 'f', 'v', 'm') AND NOT c.relispartition AND ${USER_SCHEMA}
       UNION
       SELECT n.nspname, p.proname, CASE p.prokind WHEN 'p' THEN 'procedure' ELSE 'function' END
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.prokind IN ('f', 'p') AND ${USER_SCHEMA} AND ${NOT_FROM_EXTENSION}
       ORDER BY 1, 2`,
    );
  }

  private readonly run = <T extends object>(text: string, values?: unknown[]) => this.query<T>(text, values);
  listCatalog(kind: CatalogKind): Promise<CatalogObject[]> {
    return listPgCatalog(this.run, kind);
  }
  catalogDdl(object: CatalogObject): Promise<{ create: string; drop: string }> {
    return pgCatalogDdl(this.run, object);
  }

  listSessions(): Promise<ServerActivity> {
    return pgActivity(this.run);
  }
  listLocks(sessionId: string): Promise<ServerLock[]> {
    return pgLocks(this.run, sessionId);
  }
  stopSession(target: StopSession): Promise<void> {
    return pgStop(this.run, target);
  }

  private columnRows(schema: string, table: string): Promise<ColumnRow[]> {
    return this.query<ColumnRow>(columnsSql(`c.oid = ${RELATION}`), [schema, table]);
  }

  async getTableColumns(schema: string, table: string): Promise<TableColumn[]> {
    const columns = (await this.columnRows(schema, table)).map(toColumn);
    if (!columns.some((c) => c.isVector)) return columns;
    const indexes = await this.getIndexes(schema, table);
    const metric = (name: string) => indexes.find((i) => i.distanceType && i.keyColumns[0]?.name === name)?.distanceType ?? null;
    return columns.map((c) => (c.isVector ? { ...c, vectorMetric: metric(c.name) } : c));
  }

  async listAllColumns(): Promise<Array<{ schema: string; table: string; column: string; type: string; isPrimaryKey: boolean }>> {
    const rows = await this.query<{ schema: string; table: string; column: string; type: string; pk: boolean }>(
      `SELECT n.nspname AS schema, c.relname AS table, a.attname AS column, format_type(a.atttypid, a.atttypmod) AS type,
              coalesce(a.attnum = ANY (i.indkey), false) AS pk
         FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
         LEFT JOIN pg_index i ON i.indrelid = c.oid AND i.indisprimary
        WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r', 'p', 'f', 'v', 'm') AND NOT c.relispartition AND ${USER_SCHEMA}
        ORDER BY 1, 2, a.attnum`,
    );
    return rows.map(({ pk, ...r }) => ({ ...r, isPrimaryKey: pk }));
  }

  private where(filters: TableFilter[] | undefined, columns: TableColumn[]): { sql: string; params: Array<string | number> } {
    const params: Array<string | number> = [];
    const parts = (filters ?? []).map((f) => {
      const ident = this.dialect.escapeIdent(this.requireColumn(columns, f.column).name);
      if (f.op === "is-null") return `${ident} IS NULL`;
      if (f.op === "not-null") return `${ident} IS NOT NULL`;
      params.push(f.value ?? "");
      if (f.op === "like") return `${ident}::text LIKE $${params.length}`;
      const op = FILTER_OPS[f.op];
      if (!op) throw new Error(`Unknown filter op "${f.op}"`);
      return `${ident} ${op} $${params.length}`;
    });
    return { sql: parts.length > 0 ? ` WHERE ${parts.join(" AND ")}` : "", params };
  }

  private requireColumn(columns: TableColumn[], name: string): TableColumn {
    const col = columns.find((c) => c.name === name) ?? columns.find((c) => c.name.toLowerCase() === name.toLowerCase());
    if (!col) throw new Error(`Unknown column "${name}"`);
    return col;
  }

  private async requireColumns(schema: string, table: string): Promise<TableColumn[]> {
    const columns = await this.getTableColumns(schema, table);
    if (columns.length === 0) throw new Error(`No such table or view: ${schema}.${table}`);
    return columns;
  }

  async countRows(schema: string, table: string, opts?: { filters?: TableFilter[] }): Promise<number> {
    const where = this.where(opts?.filters, await this.requireColumns(schema, table));
    const [row] = await this.query<{ n: string }>(`SELECT count(*) AS n FROM ${this.dialect.qualified(schema, table)}${where.sql}`, where.params);
    return Number(row!.n);
  }

  async readTablePage(
    schema: string,
    table: string,
    opts: { offset: number; limit: number; orderBy?: TableSort[]; filters?: TableFilter[]; fullValues?: boolean },
  ): Promise<TablePage> {
    const columns = await this.requireColumns(schema, table);
    const q = (name: string) => this.dialect.escapeIdent(name);
    const sort = (opts.orderBy ?? []).map((s) => ({ name: this.requireColumn(columns, s.column).name, dir: s.dir === "desc" ? "DESC" : "ASC" }));
    const pk = columns.filter((c) => c.isPrimaryKey).map((c) => c.name);
    const order = [...sort.map((s) => `${q(s.name)} ${s.dir}`), ...pk.filter((c) => !sort.some((s) => s.name === c)).map(q)];
    if (pk.length === 0) {
      // Without a key, only the row's physical place gives every page the same order.
      const [{ kind } = { kind: "" }] = await this.query<{ kind: string }>(`SELECT relkind AS kind FROM pg_class WHERE oid = ${RELATION}`, [schema, table]);
      if (kind === "r" || kind === "m") order.push("ctid");
      if (kind === "p") order.push("tableoid", "ctid");
    }
    const where = this.where(opts.filters, columns);
    const limit = Math.min(Math.max(1, Math.floor(opts.limit)), this.rowCap);
    const extension = opts.fullValues ? null : await this.extension();
    const short = new Set(extension ? columns.filter((c) => c.isVector).map((c) => c.name) : []);
    const text =
      `SELECT ${columns.map((c) => (short.has(c.name) ? previewSql(this.dialect, extension!.schema, c.name) : q(c.name))).join(", ")} FROM ${this.dialect.qualified(schema, table)}${where.sql}` +
      `${order.length > 0 ? ` ORDER BY ${order.join(", ")}` : ""} ${this.dialect.page(Math.max(0, Math.floor(opts.offset)), limit)}`;
    const pool = await this.openPool();
    const result = await pool
      .query({ text, values: where.params, rowMode: "array", types: RAW_TYPES })
      .catch((err: unknown) => Promise.reject(new Error(pgMessage(err))));
    const rows = (result.rows as unknown as Array<Array<string | null>>).map((row) => row.map((v, i) => (short.has(columns[i]!.name) ? parsePreview(v) : pgValue(result.fields[i]!.dataTypeID, v, opts.fullValues))));
    return { columns, rows, orderBy: pk };
  }

  async getIndexes(schema: string, table: string): Promise<TableIndex[]> {
    const rows = await this.query<{
      name: string; method: string; uniq: boolean; pk: boolean; con: boolean; filter: string | null;
      keys: Array<{ name: string; descending: boolean }>; included: string[]; opclass: string;
    }>(
      `SELECT c.relname AS name, am.amname AS method, i.indisunique AS uniq, i.indisprimary AS pk,
              (SELECT opcname FROM pg_opclass o WHERE o.oid = i.indclass[0]) AS opclass,
              EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.indexrelid AND k.contype = 'u') AS con,
              pg_get_expr(i.indpred, i.indrelid) AS filter,
              (SELECT json_agg(json_build_object('name', coalesce(a.attname, pg_get_indexdef(i.indexrelid, k, true)), 'descending', i.indoption[k - 1] & 1 = 1) ORDER BY k)
                 FROM generate_series(1, i.indnkeyatts) k LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[k - 1] AND a.attnum > 0) AS keys,
              (SELECT coalesce(json_agg(a.attname ORDER BY k), '[]') FROM generate_series(i.indnkeyatts + 1, i.indnatts) k
                 JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[k - 1]) AS included
         FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_am am ON am.oid = c.relam
        WHERE i.indrelid = ${RELATION} ORDER BY i.indisprimary DESC, c.relname`,
      [schema, table],
    );
    return rows.map((r) => ({
      name: r.name,
      typeDesc: r.method.toUpperCase(),
      isUnique: r.uniq,
      isPrimaryKey: r.pk,
      isUniqueConstraint: r.con,
      filterDefinition: r.filter,
      keyColumns: r.keys,
      includedColumns: r.included,
      ...(r.method === "hnsw" || r.method === "ivfflat" ? { distanceType: opclassMetric(r.opclass) } : {}),
    }));
  }

  // Traces: BASED-PGVECTOR-SEARCH
  async search(params: SearchParams): Promise<SearchRows> {
    const schema = params.schema || "public";
    const extension = await this.extension();
    if (!extension) throw new Error('This database does not have the pgvector extension. Run "CREATE EXTENSION vector", then connect again.');
    const rows = await this.columnRows(schema, params.table);
    if (rows.length === 0) throw new Error(`No such table or view: ${schema}.${params.table}`);
    const columns = rows.map(toColumn);
    for (const name of params.columns ?? []) this.requireColumn(columns, name);
    const shown = params.columns?.length ? columns.filter((c) => params.columns!.includes(c.name)) : columns;
    const select = shown.map((c) => (c.isVector ? previewSql(this.dialect, extension.schema, c.name) : this.dialect.escapeIdent(c.name)));
    const names = shown.map((c) => c.name);
    const isVector = new Set(shown.filter((c) => c.isVector).map((c) => c.name));

    return runSearch(params, {
      columns,
      rowCap: this.rowCap,
      toWire: (value) => (value === undefined ? null : (value as WireValue)),
      fetch: async ({ mode, query, vector, limit }) => {
        const table = await this.searchTable(schema, params.table, rows, extension);
        const rowId = mode === "hybrid" && table.hasRowId;
        const client = await (await this.openPool()).connect();
        let clean = false;
        const read = async (q: PgSearchQuery): Promise<SearchRecord[]> => {
          for (const [name, value] of Object.entries(q.settings)) await client.query("SELECT set_config($1, $2, true)", [name, value]);
          const result = await client.query({ text: q.sql, values: q.values, rowMode: "array", types: RAW_TYPES });
          const all = [...names, ...(rowId ? ["_row_id"] : []), ...result.fields.slice(names.length + (rowId ? 1 : 0)).map((f) => f.name)];
          return (result.rows as unknown as Array<Array<string | null>>).map((row) => {
            return Object.fromEntries(row.map((v, i) => [all[i]!, isVector.has(all[i]!) ? parsePreview(v) : pgValue(result.fields[i]!.dataTypeID, v)]));
          });
        };
        const readText = async (): Promise<SearchRecord[]> => {
          const { config } = textSource(table, this.dialect);
          const parsed = await client.query<{ q: string }>("SELECT websearch_to_tsquery($1::regconfig, $2)::text AS q", [config, query]);
          const tsquery = parsed.rows[0]!.q;
          if (!tsquery && mode === "text") throw new Error("The query has no word that can be searched. Words such as \"the\" do not count.");
          return tsquery ? read(textQuery(table, params, mode === "hybrid" ? anyWord(tsquery) : tsquery, limit, select, rowId, this.dialect)) : [];
        };
        const readVectors = () => read(vectorQuery(table, params, vector, limit, select, rowId, this.dialect));
        try {
          // The user's filter is SQL text, so the server itself must refuse a write in it.
          await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
          await client.query(`SET LOCAL statement_timeout = '${SEARCH_TIMEOUT_S}s'`);
          if (mode === "text") return await readText();
          if (mode === "vector") return await readVectors();
          const fused = fuse([await readVectors(), await readText()], limit);
          return fused.map(({ _row_id, ...row }) => row);
        } catch (err) {
          if ((err as { code?: string }).code !== "57014") throw new Error(pgMessage(err));
          throw new Error(`The search stopped after ${SEARCH_TIMEOUT_S} seconds. An HNSW index on the vector column, or a GIN index on the words, makes it fast.`);
        } finally {
          clean = await client.query("ROLLBACK").then(() => true, () => false);
          client.release(!clean);
        }
      },
    });
  }

  private async searchTable(schema: string, table: string, rows: ColumnRow[], extension: { schema: string; version: string }): Promise<PgSearchTable> {
    const [indexes, [info]] = await Promise.all([
      this.getIndexes(schema, table),
      this.query<{ kind: string; config: string }>(`SELECT relkind AS kind, current_setting('default_text_search_config') AS config FROM pg_class WHERE oid = ${RELATION}`, [schema, table]),
    ]);
    const columns = rows.map(toColumn);
    return {
      target: this.dialect.qualified(schema, table),
      vectors: columns.filter((c) => c.isVector).map((c) => ({ name: c.name, type: c.type, dimension: c.vectorDimension ?? null })),
      text: {
        tsvectors: rows.filter((r) => r.base_type === "tsvector").map((r) => ({ name: r.name, config: r.expr })),
        columns: columns.filter((c) => TEXT_COLUMN.test(c.type)).map((c) => c.name),
      },
      indexes,
      hasRowId: ["r", "p", "m"].includes(info!.kind),
      extension,
      defaultConfig: info!.config,
    };
  }

  // Traces: BASED-EMBED-VECTORS
  async readVectorSample(schema: string, table: string, opts: { column: string; limit: number; textCap?: number }): Promise<VectorSampleResult> {
    const extension = await this.extension();
    const columns = await this.requireColumns(schema, table);
    const column = columns.find((c) => c.name === opts.column);
    if (!extension || !column?.isVector) throw new Error(`"${opts.column}" is not a vector column of ${table}`);
    const ext = this.dialect.escapeIdent(extension.schema);
    const quoted = this.dialect.escapeIdent(column.name);
    const target = this.dialect.qualified(schema, table);
    const [[info], [first]] = await Promise.all([
      this.query<{ kind: string; total: string }>(`SELECT relkind AS kind, (SELECT count(*) FROM ${target}) AS total FROM pg_class WHERE oid = ${RELATION}`, [schema, table]),
      column.vectorDimension
        ? Promise.resolve([{ dim: column.vectorDimension }])
        : this.query<{ dim: number }>(`SELECT ${ext}.vector_dims(${quoted}) AS dim FROM ${target} WHERE ${quoted} IS NOT NULL LIMIT 1`),
    ]);
    const others = columns.filter((c) => !c.isVector);
    const totalRows = Number(info!.total);
    const dim = first?.dim ?? 0;
    const limit = Math.max(1, Math.min(Math.floor(opts.limit) || 1, this.rowCap, Math.floor(SAMPLE_BYTES / (Math.max(1, dim) * 4))));
    // A little more than needed, because the server picks each row by chance.
    const percent = Math.min(100, (limit / Math.max(1, totalRows)) * 110);
    const sampled = percent < 100;
    const canSample = ["r", "p", "m"].includes(info!.kind);
    const textCap = opts.textCap ?? 2000;
    const select = others.map((c) => (TEXT_COLUMN.test(c.type) ? `left(${this.dialect.escapeIdent(c.name)}, ${textCap})` : this.dialect.escapeIdent(c.name)));
    const sql =
      `SELECT encode(${ext}.vector_send(${quoted}::${ext}.vector), 'base64')${select.map((c) => `, ${c}`).join("")} FROM ${target}` +
      `${sampled && canSample ? ` TABLESAMPLE BERNOULLI (${percent}) REPEATABLE (1)` : ""}` +
      ` WHERE ${quoted} IS NOT NULL${sampled && !canSample ? ` AND random() < ${percent / 100}` : ""} LIMIT ${limit}`;
    const result = await (await this.openPool())
      .query({ text: sql, rowMode: "array", types: RAW_TYPES })
      .catch((err: unknown) => Promise.reject(new Error(pgMessage(err))));

    const vectors = new Float32Array(result.rows.length * dim);
    const cells: unknown[][] = [];
    for (const [encoded, ...rest] of result.rows as unknown as Array<Array<string | null>>) {
      const vector = decodeVector(encoded!, dim);
      if (!vector) continue;
      vectors.set(vector, cells.length * dim);
      cells.push(
        rest.map((v, i) => {
          const value = pgValue(result.fields[i + 1]!.dataTypeID, v);
          return typeof value === "string" ? value.slice(0, textCap) : value;
        }),
      );
    }
    return {
      dim,
      count: cells.length,
      totalRows,
      sampled: cells.length < totalRows,
      columns: others.map((c) => ({ name: c.name, type: c.type })),
      rows: cells,
      vectors: vectors.slice(0, cells.length * dim),
    };
  }

  private foreignKeys(where: string, params: unknown[]): Promise<Array<TableForeignKey & { schema: string; table: string }>> {
    return this.query<{ on_delete: string; on_update: string } & TableForeignKey & { schema: string; table: string }>(
      `SELECT k.conname AS name, n.nspname AS schema, c.relname AS "table", fn.nspname AS "refSchema", fc.relname AS "refTable",
              (SELECT json_agg(a.attname ORDER BY o) FROM unnest(k.conkey) WITH ORDINALITY u(num, o) JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.num) AS columns,
              (SELECT json_agg(a.attname ORDER BY o) FROM unnest(k.confkey) WITH ORDINALITY u(num, o) JOIN pg_attribute a ON a.attrelid = k.confrelid AND a.attnum = u.num) AS "refColumns",
              k.confdeltype AS on_delete, k.confupdtype AS on_update
         FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_class fc ON fc.oid = k.confrelid JOIN pg_namespace fn ON fn.oid = fc.relnamespace
        WHERE k.contype = 'f' AND ${where} ORDER BY n.nspname, c.relname, k.conname`,
      params,
    ).then((rows) =>
      rows.map(({ on_delete, on_update, ...r }) => ({ ...r, onDelete: FK_ACTIONS[on_delete] ?? "NO_ACTION", onUpdate: FK_ACTIONS[on_update] ?? "NO_ACTION", isDisabled: false })),
    );
  }

  async getTableDetails(schema: string, name: string): Promise<TableDetails> {
    const [rows, indexes, fks, checks, triggers] = await Promise.all([
      this.columnRows(schema, name),
      this.getIndexes(schema, name),
      this.foreignKeys(`k.conrelid = ${RELATION}`, [schema, name]),
      this.query<{ name: string; def: string }>(
        `SELECT conname AS name, pg_get_constraintdef(oid, true) AS def FROM pg_constraint WHERE contype = 'c' AND conrelid = ${RELATION} ORDER BY conname`,
        [schema, name],
      ),
      this.query<{ name: string; bits: number; off: boolean }>(
        `SELECT tgname AS name, tgtype::int AS bits, tgenabled = 'D' AS off FROM pg_trigger WHERE NOT tgisinternal AND tgrelid = ${RELATION} ORDER BY tgname`,
        [schema, name],
      ),
    ]);
    if (rows.length === 0) throw new Error(`No such table or view: ${schema}.${name}`);
    return {
      schema,
      name,
      columns: rows.map(
        (r): ScriptTableColumn => ({
          ...toColumn(r),
          collation: r.collation,
          isIdentity: r.identity !== "" || (!!r.sequence && !!r.expr?.startsWith("nextval(")),
          identitySeed: null,
          identityIncrement: null,
          computedDefinition: r.generated ? r.expr : null,
          computedPersisted: r.generated === "s",
        }),
      ),
      indexes,
      foreignKeys: fks.map(({ schema: _s, table: _t, ...fk }) => fk),
      checkConstraints: checks.map((c) => ({ name: c.name, definition: c.def.replace(/^CHECK \((.*)\)( NOT VALID)?$/s, "$1"), column: null, isDisabled: false })),
      defaultConstraints: rows.filter((r) => r.expr != null && !r.generated).map((r) => ({ name: "", column: r.name, definition: r.expr! })),
      triggers: triggers.map((t) => ({
        name: t.name,
        isInsteadOf: (t.bits & 64) !== 0,
        isDisabled: t.off,
        events: [[4, "INSERT"], [8, "DELETE"], [16, "UPDATE"], [32, "TRUNCATE"]].filter(([bit]) => t.bits & (bit as number)).map(([, e]) => e as string),
      })),
    };
  }

  /** The CREATE text of a view or routine. Overloads of one routine name come together. */
  async getObjectDefinition(schema: string, name: string): Promise<string | null> {
    const rows = await this.query<{ def: string }>(
      `SELECT CASE c.relkind WHEN 'm' THEN 'CREATE MATERIALIZED VIEW ' ELSE 'CREATE OR REPLACE VIEW ' END
              || quote_ident(n.nspname) || '.' || quote_ident(c.relname) || E' AS\\n' || pg_get_viewdef(c.oid, true) AS def
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('v', 'm') AND n.nspname = $1 AND c.relname = $2
       UNION ALL
       SELECT rtrim(pg_get_functiondef(p.oid), E'\\n') || ';' FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.prokind IN ('f', 'p') AND n.nspname = $1 AND p.proname = $2`,
      [schema, name],
    );
    return rows.length === 0 ? null : rows.map((r) => r.def).join("\n\n");
  }

  async getRoutineParameters(schema: string, name: string): Promise<RoutineParameter[]> {
    const rows = await this.query<{ name: string | null; type: string; mode: string }>(
      `SELECT p.proargnames[u.o] AS name, format_type(u.t, NULL) AS type, coalesce(p.proargmodes[u.o]::text, 'i') AS mode
         FROM (SELECT p.* FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 AND p.proname = $2 ORDER BY p.oid LIMIT 1) p,
              unnest(coalesce(p.proallargtypes, p.proargtypes::oid[])) WITH ORDINALITY u(t, o) ORDER BY u.o`,
      [schema, name],
    );
    return rows.map((r, i) => ({ name: r.name || `$${i + 1}`, type: r.type, mode: PARAM_MODES[r.mode] ?? "in", ordinal: i + 1 }));
  }

  private async tableDdl(schema: string, name: string): Promise<PgTableDdl> {
    const [columns, [extra]] = await Promise.all([
      this.columnRows(schema, name),
      this.query<Omit<PgTableDdl, "schema" | "name" | "columns">>(
        `SELECT c.relkind AS kind, c.relpersistence = 'u' AS unlogged, c.relrowsecurity AS "rowSecurity", pg_get_partkeydef(c.oid) AS partition,
                (SELECT coalesce(json_agg(json_build_object('name', conname, 'type', contype, 'def', pg_get_constraintdef(k.oid)) ORDER BY array_position('{p,u,c,x,f}'::text[], contype::text), conname), '[]')
                   FROM pg_constraint k WHERE k.conrelid = c.oid AND contype IN ('p', 'u', 'c', 'x', 'f') AND k.conislocal) AS constraints,
                (SELECT coalesce(json_agg(pg_get_indexdef(i.indexrelid) ORDER BY i.indexrelid), '[]') FROM pg_index i
                  WHERE i.indrelid = c.oid AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.indexrelid AND k.conrelid = c.oid)) AS indexes,
                (SELECT coalesce(json_agg(pg_get_triggerdef(t.oid) ORDER BY t.tgname), '[]') FROM pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal) AS triggers,
                (SELECT coalesce(json_agg(json_build_object('column', a.attname, 'text', quote_literal(d.description)) ORDER BY d.objsubid), '[]')
                   FROM pg_description d LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = d.objsubid AND d.objsubid > 0
                  WHERE d.objoid = c.oid AND d.classoid = 'pg_class'::regclass) AS comments
           FROM pg_class c WHERE c.oid = ${RELATION}`,
        [schema, name],
      ),
    ]);
    if (!extra) throw new Error(`No such table: ${schema}.${name}`);
    return {
      schema,
      name,
      columns: columns.map((c) => ({ name: c.name, type: c.full_type, nullable: c.nullable, identity: c.identity, generated: c.generated, expr: c.expr, collation: c.collation, serial: !!c.sequence && !c.identity })),
      ...extra,
    };
  }

  // Traces: BASED-TABLE-DESIGN
  async getTableDesign(schema: string, name: string): Promise<TableDesign> {
    const [details, ddl, indexes] = await Promise.all([
      this.getTableDetails(schema, name),
      this.tableDdl(schema, name),
      this.query<{ name: string; def: string }>(`SELECT c.relname AS name, pg_get_indexdef(i.indexrelid) AS def FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE i.indrelid = ${RELATION}`, [schema, name]),
    ]);
    const design = designFromDetails(details, (_c, i) => ddl.columns[i]!.type);
    return {
      ...design,
      columns: design.columns.map((c, i) => {
        const { serial, collation, expr } = ddl.columns[i]!;
        const owned = serial && !!expr?.startsWith("nextval(");
        return { ...c, default: owned ? "" : c.default, keep: owned ? "serial" : undefined, textKeep: collation ? `COLLATE ${collation}` : undefined };
      }),
      indexes: design.indexes.map((x) => {
        const def = indexes.find((d) => d.name === x.name)?.def ?? "";
        const plain = x.constraint ? null : readPlainIndex(def, "postgres");
        return { ...x, columns: plain ? x.columns : [], locked: plain ? null : x.constraint ? x.locked : def };
      }),
      notes: ddl.constraints.filter((k) => k.type === "c" || k.type === "x").map((k) => `${k.name}: ${k.def}`),
    };
  }

  // Traces: BASED-PG-SCRIPT
  async scriptObject(input: ScriptInput, action: ScriptAction): Promise<string> {
    const { schema, name } = input.kind === "table" ? input.details : input;
    const target = this.dialect.qualified(schema, name);
    const create = async () => {
      if (input.kind === "table") return scriptPgTable(await this.tableDdl(schema, name));
      const definition = await this.getObjectDefinition(schema, name);
      if (!definition) throw new Error(`No definition found for ${schema}.${name}`);
      return definition;
    };
    const drop = async () => {
      if (input.kind === "table") return `DROP TABLE IF EXISTS ${target};`;
      const rows = await this.query<{ sql: string }>(
        `SELECT 'DROP ' || CASE relkind WHEN 'm' THEN 'MATERIALIZED VIEW' ELSE 'VIEW' END || ' IF EXISTS ' || c.oid::regclass || ';' AS sql
           FROM pg_class c WHERE relkind IN ('v', 'm') AND c.oid = ${RELATION}
         UNION ALL
         SELECT 'DROP ' || CASE prokind WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END || ' IF EXISTS ' || p.oid::regprocedure || ';'
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.prokind IN ('f', 'p') AND n.nspname = $1 AND p.proname = $2`,
        [schema, name],
      );
      return rows.map((r) => r.sql).join("\n");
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
        return create();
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

  async getTableRelations(schema: string, table: string): Promise<RelationsForeignKey[]> {
    return (await this.foreignKeys(`NOT c.relispartition AND NOT fc.relispartition AND ${RELATION} IN (k.conrelid, k.confrelid)`, [schema, table])).map(edgeOf);
  }

  async getRelations(): Promise<RelationsGraph> {
    const [columns, foreignKeys] = await Promise.all([
      this.query<ColumnRow>(columnsSql(`c.relkind IN ('r', 'p') AND NOT c.relispartition AND ${USER_SCHEMA}`)),
      this.foreignKeys(`NOT c.relispartition AND ${USER_SCHEMA}`, []),
    ]);
    const tables = new Map<string, RelationsGraph["tables"][number]>();
    for (const r of columns) {
      const key = JSON.stringify([r.schema, r.table]);
      if (!tables.has(key)) tables.set(key, { schema: r.schema, name: r.table, columns: [] });
      tables.get(key)!.columns.push({ name: r.name, type: r.type, isPrimaryKey: r.pk, isForeignKey: r.fk != null, nullable: r.nullable });
    }
    return {
      tables: [...tables.values()],
      foreignKeys: foreignKeys.map(edgeOf),
    };
  }

  async runCommands(commands: DbCommand[]): Promise<CommandResult> {
    let client: pg.PoolClient | null = null;
    try {
      client = await (await this.openPool()).connect();
      await client.query("BEGIN");
      const rowsAffected: number[] = [];
      for (const cmd of commands) {
        const values = (cmd.params ?? []).map((p) => {
          if (p.value !== null && typeof p.value === "object") throw new Error(`Cannot bind binary/complex value for parameter ${p.name}`);
          return p.value === null ? null : String(p.value);
        });
        const { rowCount } = await client.query(cmd.sql, values);
        if (rowCount === 0 && /^(UPDATE|DELETE)/.test(cmd.sql)) {
          throw new Error("A row to change was not found, so nothing was saved. Refresh the table and try again.");
        }
        rowsAffected.push(rowCount ?? 0);
      }
      await client.query("COMMIT");
      client.release();
      return { rowsAffected, error: null };
    } catch (err) {
      const clean = await client?.query("ROLLBACK").then(() => true, () => false);
      client?.release(!clean);
      return { rowsAffected: [], error: pgMessage(err) };
    }
  }

  openSession(): QuerySession {
    return new ServerSession(async () => PgConnection.open(await this.clientConfig(), this.hooks), this.rowCap);
  }

  execute(sql: string, onChunk: (chunk: QueryChunk) => void, opts: ExecuteOptions = {}): QueryExecution {
    return executeOnce(this.openSession(), sql, onChunk, opts);
  }
}
