// Traces: BASED-FAISS-ENGINE, BASED-FAISS-SEARCH, BASED-FAISS-ROWS
import { access } from "node:fs/promises";
import { basename, extname } from "node:path";
import { splitStatements } from "@based/sql";
import { settingStr } from "./connectionSettings";
import { DUCKDB_DIALECT, type SqlDialect } from "./dialect";
import { DuckBridge, DuckSetupError, errMessage, sqlStringLiteral, type DuckDBConnection } from "./duckBridge";
import { FaissFile, type ScanMetric } from "./faissFile";
import { DEFAULT_ROW_CAP } from "./rowcap";
import { runSearch, type SearchRecord } from "./searchPipeline";
import type {
  CommandResult,
  ConnectionConfig,
  ConnectionStatus,
  DatabaseAdapter,
  DbObject,
  EngineCapabilities,
  ExecuteOptions,
  QueryChunk,
  QueryExecution,
  SearchParams,
  SearchRows,
  TableColumn,
  TableFilter,
  TableIndex,
  TablePage,
  TableSort,
  TestResult,
  VectorSampleResult,
  WireValue,
} from "./types";

const STORE = "_based";
const ROWS = `${STORE}.rows`;
const PREVIEW_VALUES = 8;
const SAMPLE_BYTES = 128 * 1024 * 1024;
const FILTER_OPS: Record<string, string> = { eq: "=", ne: "<>", gt: ">", ge: ">=", lt: "<", le: "<=" };
const READERS: Record<string, string> = {
  ".parquet": "read_parquet", ".csv": "read_csv_auto", ".tsv": "read_csv_auto", ".json": "read_json_auto", ".jsonl": "read_json_auto", ".ndjson": "read_json_auto",
};
const SQLITE = new Set([".db", ".sqlite", ".sqlite3", ".db3"]);

interface FaissSource {
  table: string;
  metadataFile?: string;
  metadataTable?: string;
  idColumn?: string;
  /** Set for a compressed index, which only the DuckDB extension can search. */
  indexPath: string | null;
}

const path = (file: string) => sqlStringLiteral(file.replaceAll("\\", "/"));
const ident = (name: string) => DUCKDB_DIALECT.escapeIdent(name);

/** The rows of the index in DuckDB: one for each vector, in the order of the file, so rowid is the position. */
class FaissBridge extends DuckBridge {
  private extension: Promise<void> | null = null;

  constructor(
    private readonly file: FaissFile,
    private readonly source: FaissSource,
    rowCap: number,
  ) {
    super(rowCap);
  }

  protected async setup(internal: DuckDBConnection): Promise<void> {
    await internal.run(`CREATE SCHEMA ${STORE}; CREATE TABLE ${STORE}.ids (position BIGINT, id BIGINT)`);
    if (this.file.ids) {
      const appender = await internal.createAppender("ids", STORE);
      this.file.ids.forEach((id, position) => {
        appender.appendBigInt(BigInt(position));
        appender.appendBigInt(id);
        appender.endRow();
      });
      appender.closeSync();
    } else await internal.run(`INSERT INTO ${STORE}.ids SELECT range, range FROM range(${this.file.info.count})`);

    const from = await this.metadata(internal);
    const { idColumn } = this.source;
    const key = idColumn ? `TRY_CAST(${ident(idColumn)} AS BIGINT)` : "row_number() OVER () - 1";
    // Two rows with one ID would add a row, and every later position would be wrong.
    const metadata = from ? `, m.* EXCLUDE (_based_key) FROM ${STORE}.ids i LEFT JOIN (SELECT * FROM (SELECT ${key} AS _based_key, * FROM ${from}) QUALIFY row_number() OVER (PARTITION BY _based_key) = 1) m ON m._based_key = i.id` : ` FROM ${STORE}.ids i`;
    try {
      await internal.run(`CREATE TABLE ${ROWS} AS SELECT i.id AS faiss_id${metadata} ORDER BY i.position`);
    } catch (err) {
      throw new DuckSetupError(from ? `Could not read the metadata file: ${errMessage(err)}` : errMessage(err));
    }
    // A view, because a change to the rows would not change the file.
    await internal.run(`DROP TABLE ${STORE}.ids; CREATE VIEW main.${ident(this.source.table)} AS SELECT * FROM ${ROWS}`);
  }

  private async metadata(internal: DuckDBConnection): Promise<string | null> {
    const file = this.source.metadataFile;
    if (!file) return null;
    const extension = extname(file).toLowerCase();
    if (extension === ".pkl" || extension === ".pickle") {
      throw new DuckSetupError("based does not open pickle files, because they can run code. Export the documents to a Parquet, CSV, or JSONL file.");
    }
    if (READERS[extension]) return `${READERS[extension]}(${path(file)})`;
    if (!SQLITE.has(extension)) throw new DuckSetupError(`The metadata file must be Parquet, CSV, TSV, JSON, JSONL, or SQLite, not "${extension}".`);
    try {
      await internal.run(`INSTALL sqlite; LOAD sqlite; ATTACH ${path(file)} AS metadata (TYPE sqlite, READ_ONLY)`);
    } catch (err) {
      throw new DuckSetupError(`Could not open the SQLite metadata file (DuckDB downloads its SQLite extension on first use): ${errMessage(err)}`);
    }
    const reader = await internal.runAndReadAll("SELECT table_name FROM duckdb_tables() WHERE database_name = 'metadata' ORDER BY 1");
    const tables = reader.getRows().map((r) => String(r[0]));
    const table = this.source.metadataTable ?? (tables.length === 1 ? tables[0] : undefined);
    if (!table || !tables.includes(table)) throw new DuckSetupError(`Name the metadata table in the connection. The SQLite file has: ${tables.join(", ") || "no table"}.`);
    return `metadata.${ident(table)}`;
  }

  /** The positions that pass the user's filter. The filter is SQL text, so a second statement in it is refused. */
  async filter(where: string): Promise<number[]> {
    const sql = `SELECT rowid FROM ${ROWS} WHERE (${where}\n)`;
    if (splitStatements(sql, "duckdb").length !== 1) throw new Error("The filter must be one SQL condition.");
    return (await this.runInternal(sql)).rows.map((r) => r[0] as number);
  }

  /** The nearest IDs in a compressed index, by the DuckDB extension. */
  async compressedSearch(vector: number[], k: number, where: string | undefined, probes: number | undefined): Promise<Array<{ id: WireValue; value: number }>> {
    this.extension ??= (async () => {
      try {
        await this.read("INSTALL faiss FROM community");
        await this.read("LOAD faiss");
      } catch (err) {
        throw new Error(`This index is compressed, so based needs the DuckDB FAISS extension, which it downloads on first use: ${errMessage(err)}`);
      }
      await this.read(`CALL FAISS_LOAD('index', ${path(this.source.indexPath!)})`);
    })();
    this.extension.catch(() => (this.extension = null));
    await this.extension;
    const query = `[${vector.join(",")}]::FLOAT[]`;
    const settings = `MAP {${probes ? `'nprobe': '${Math.floor(probes)}'` : ""}}`;
    const call = where?.trim()
      ? `FAISS_SEARCH_FILTER('index', ${k}, ${query}, ${sqlStringLiteral(where)}, 'faiss_id', '${ROWS}'${probes ? `, ${settings}` : ""})`
      : `FAISS_SEARCH('index', ${k}, ${query}${probes ? `, ${settings}` : ""})`;
    const { rows } = await this.read(`SELECT unnest(${call}, recursive := true)`);
    // The extension gives -1 when it finds fewer rows than it should.
    return rows.map((r) => ({ id: r[1]!, value: r[2] as number })).filter((r) => String(r.id) !== "-1");
  }
}

export class FaissAdapter implements DatabaseAdapter {
  readonly capabilities: EngineCapabilities;
  readonly dialect: SqlDialect = DUCKDB_DIALECT;
  readonly database: string;
  private readonly table: string;
  private file: FaissFile | null = null;
  private bridge: FaissBridge | null = null;
  private readonly rowCap: number;
  private readonly listeners: Array<(status: ConnectionStatus, detail?: string) => void> = [];

  constructor(
    private readonly cfg: ConnectionConfig,
    capabilities: EngineCapabilities,
    opts?: { rowCap?: number },
  ) {
    this.capabilities = capabilities;
    this.rowCap = opts?.rowCap ?? DEFAULT_ROW_CAP;
    const file = settingStr(cfg, "path") ?? "";
    this.database = basename(file);
    this.table = basename(file, extname(file)) || "index";
  }

  onStatus(cb: (status: ConnectionStatus, detail?: string) => void): void {
    this.listeners.push(cb);
  }

  private emit(status: ConnectionStatus): void {
    for (const cb of this.listeners) cb(status);
  }

  async connect(): Promise<void> {
    if (this.file) return;
    this.emit("connecting");
    const file = settingStr(this.cfg, "path");
    if (!file) throw new Error("Choose a FAISS index file.");
    const metadataFile = settingStr(this.cfg, "metadataFile");
    if (metadataFile) await access(metadataFile).catch(() => Promise.reject(new Error(`Metadata file not found: ${metadataFile}`)));
    this.file = await FaissFile.open(file);
    this.bridge = new FaissBridge(
      this.file,
      {
        table: this.table,
        metadataFile,
        metadataTable: settingStr(this.cfg, "metadataTable"),
        idColumn: settingStr(this.cfg, "idColumn"),
        indexPath: this.file.hasVectors ? null : file,
      },
      this.rowCap,
    );
    this.emit("connected");
  }

  async disconnect(): Promise<void> {
    await this.bridge?.close();
    await this.file?.close();
    this.bridge = null;
    this.file = null;
    this.emit("disconnected");
  }

  async probe(): Promise<TestResult> {
    try {
      await this.connect();
      await this.requireSqlBridge().ensureReady();
      const { kind, count, dim } = this.file!.info;
      return { ok: true, serverVersion: `FAISS ${kind}: ${count.toLocaleString("en-US")} vectors of ${dim}` };
    } catch (err) {
      return { ok: false, error: errMessage(err) };
    } finally {
      await this.disconnect();
    }
  }

  requireSqlBridge(): FaissBridge {
    if (!this.bridge) throw new Error("Not connected");
    return this.bridge;
  }

  private requireFile(): FaissFile {
    if (!this.file) throw new Error("Not connected");
    return this.file;
  }

  async listDatabases(): Promise<string[]> {
    return [this.database];
  }

  async listSchemas(): Promise<string[]> {
    return [];
  }

  async listObjects(): Promise<DbObject[]> {
    return [{ schema: "", name: this.table, type: "table" }];
  }

  async getTableColumns(_schema: string, table: string): Promise<TableColumn[]> {
    if (table !== this.table) throw new Error(`No such table: ${table}`);
    const { rows } = await this.requireSqlBridge().read(
      "SELECT column_name, data_type FROM duckdb_columns() WHERE schema_name = ? AND table_name = 'rows' ORDER BY column_index",
      [STORE],
    );
    const plain = { maxLength: null, precision: null, scale: null, isPrimaryKey: false, isForeignKey: false, fkTarget: null };
    const columns: TableColumn[] = rows.map(([name, type]) => ({ ...plain, name: String(name), type: String(type).toLowerCase(), nullable: name !== "faiss_id" }));
    const { dim, metric } = this.requireFile().info;
    const taken = columns.some((c) => c.name.toLowerCase() === "vector");
    return [...columns, { ...plain, name: taken ? "faiss_vector" : "vector", type: "vector", nullable: !this.requireFile().hasVectors, isVector: true, vectorDimension: dim, vectorMetric: metric, elementType: "float32" }];
  }

  async getIndexes(_schema: string, table: string): Promise<TableIndex[]> {
    const vector = (await this.getTableColumns("", table)).at(-1)!;
    const { kind, metric, count } = this.requireFile().info;
    return [
      {
        name: this.database, typeDesc: kind, isUnique: false, isPrimaryKey: false, isUniqueConstraint: false, filterDefinition: null,
        keyColumns: [{ name: vector.name, descending: false }], includedColumns: [], distanceType: metric, numIndexedRows: count, numUnindexedRows: 0,
      },
    ];
  }

  private where(filters: TableFilter[] | undefined, columns: TableColumn[]): { sql: string; params: Array<string | number> } {
    const params: Array<string | number> = [];
    const parts = (filters ?? []).map((f) => {
      const column = this.requireColumn(columns, f.column);
      const name = ident(column.name);
      if (f.op === "is-null") return `${name} IS NULL`;
      if (f.op === "not-null") return `${name} IS NOT NULL`;
      params.push(typeof f.value === "number" ? f.value : String(f.value ?? ""));
      if (f.op === "like") return `${name}::VARCHAR LIKE ?`;
      const op = FILTER_OPS[f.op];
      if (!op) throw new Error(`Unknown filter op "${f.op}"`);
      return `${name} ${op} CAST(? AS ${column.type})`;
    });
    return { sql: parts.length > 0 ? ` WHERE ${parts.join(" AND ")}` : "", params };
  }

  private requireColumn(columns: TableColumn[], name: string): TableColumn {
    const column = columns.find((c) => c.name.toLowerCase() === name.toLowerCase());
    if (!column) throw new Error(`Unknown column "${name}"`);
    if (column.isVector) throw new Error("The vectors are not in the table's rows, so they cannot be sorted or filtered. Use a vector search.");
    return column;
  }

  async countRows(_schema: string, table: string, opts?: { filters?: TableFilter[] }): Promise<number> {
    const where = this.where(opts?.filters, await this.getTableColumns("", table));
    return (await this.requireSqlBridge().read(`SELECT count(*) FROM ${ROWS}${where.sql}`, where.params)).rows[0]![0] as number;
  }

  /** Rows by position. The cells come in table order, the vector last. */
  private async rowsAt(positions: number[], columns: TableColumn[]): Promise<Map<number, WireValue[]>> {
    const cells = columns.filter((c) => !c.isVector).map((c) => ident(c.name));
    const { rows } = await this.requireSqlBridge().read(`SELECT rowid, ${cells.join(", ")} FROM ${ROWS} WHERE rowid IN (${positions.join(", ") || "NULL"})`);
    const previews = await this.previews(positions);
    const byPosition = new Map(rows.map(([position, ...row]) => [position as number, row]));
    return new Map(positions.map((p, i) => [p, [...(byPosition.get(p) ?? []), previews[i]!]]));
  }

  private async previews(positions: number[]): Promise<WireValue[]> {
    const file = this.requireFile();
    const { dim } = file.info;
    if (!file.hasVectors) return positions.map(() => null);
    const all = await file.vectorsAt(positions);
    return positions.map((_, i) => ({ $: "vec", dim, preview: [...all.subarray(i * dim, i * dim + Math.min(dim, PREVIEW_VALUES))] }));
  }

  async readTablePage(
    _schema: string,
    table: string,
    opts: { offset: number; limit: number; orderBy?: TableSort[]; filters?: TableFilter[]; fullVectors?: boolean },
  ): Promise<TablePage> {
    const columns = await this.getTableColumns("", table);
    const where = this.where(opts.filters, columns);
    const order = (opts.orderBy ?? []).map((s) => `${ident(this.requireColumn(columns, s.column).name)} ${s.dir === "desc" ? "DESC" : "ASC"}`);
    const limit = Math.min(Math.max(1, Math.floor(opts.limit)), this.rowCap);
    const { rows } = await this.requireSqlBridge().read(
      `SELECT rowid FROM ${ROWS}${where.sql} ORDER BY ${[...order, "rowid"].join(", ")} LIMIT ${limit} OFFSET ${Math.max(0, Math.floor(opts.offset))}`,
      where.params,
    );
    const positions = rows.map((r) => r[0] as number);
    const byPosition = await this.rowsAt(positions, columns);
    const page = positions.map((p) => byPosition.get(p)!);
    const file = this.requireFile();
    if (opts.fullVectors && file.hasVectors) {
      const { dim } = file.info;
      const all = await file.vectorsAt(positions);
      page.forEach((row, i) => (row[row.length - 1] = `[${all.subarray(i * dim, (i + 1) * dim).join(",")}]`));
    }
    return { columns, rows: page, orderBy: [] };
  }

  async search(params: SearchParams): Promise<SearchRows> {
    const columns = await this.getTableColumns("", params.table);
    if (params.mode !== "vector") throw new Error("A FAISS index holds only vectors, so it has no keyword search. Use vector search, or SQL over the metadata columns.");
    const file = this.requireFile();
    const metric: ScanMetric | null = params.distanceType ?? file.info.metric;
    if (!metric) throw new Error("This index uses a metric that based does not know. Name one: cosine, l2, or dot.");
    return runSearch(params, {
      columns,
      rowCap: this.rowCap,
      toWire: (value) => (value === undefined ? null : (value as WireValue)),
      fetch: async ({ vector, limit }) => {
        const found = file.hasVectors ? await this.scan(vector, limit, metric, params) : await this.compressed(vector, limit, params);
        const rows = await this.rowsAt(found.map((n) => n.position), columns);
        // FAISS reports the inner product itself, where more is better.
        const score = metric === "dot" ? "_score" : "_distance";
        return found.map(({ position, value }): SearchRecord => {
          const cells = rows.get(position)!;
          return { ...Object.fromEntries(columns.map((c, i) => [c.name, cells[i]] as const).filter(([name]) => !params.columns?.length || params.columns.includes(name))), [score]: value };
        });
      },
    });
  }

  private async scan(vector: number[], limit: number, metric: ScanMetric, params: SearchParams) {
    const file = this.requireFile();
    let allowed: Uint8Array | undefined;
    if (params.where?.trim()) {
      allowed = new Uint8Array(file.info.count);
      for (const position of await this.requireSqlBridge().filter(params.where)) allowed[position] = 1;
    }
    return file.nearest(vector, limit, metric, allowed);
  }

  private async compressed(vector: number[], limit: number, params: SearchParams) {
    const { metric, probes, lists } = this.requireFile().info;
    if (params.distanceType && params.distanceType !== metric) throw new Error(`This index is compressed, so it can use only its own metric (${metric ?? "unknown"}).`);
    // The probes in the file are often 1, which misses many rows.
    const wanted = lists ? Math.min(lists, params.nprobes ?? Math.max(probes ?? 1, 16)) : undefined;
    const bridge = this.requireSqlBridge();
    if (params.where?.trim()) await bridge.filter(params.where);
    const found = await bridge.compressedSearch(vector, limit, params.where, wanted);
    const { rows } = await bridge.read(`SELECT faiss_id, min(rowid) FROM ${ROWS} WHERE faiss_id IN (${found.map((f) => String(f.id)).join(", ") || "NULL"}) GROUP BY 1`);
    const positions = new Map(rows.map(([id, position]) => [String(id), position as number]));
    return found.flatMap(({ id, value }) => (positions.has(String(id)) ? [{ position: positions.get(String(id))!, value }] : []));
  }

  // Traces: BASED-EMBED-VECTORS
  async readVectorSample(_schema: string, table: string, opts: { column: string; limit: number; textCap?: number }): Promise<VectorSampleResult> {
    const columns = await this.getTableColumns("", table);
    const file = this.requireFile();
    const { dim, count: totalRows } = file.info;
    const count = Math.max(0, Math.min(Math.floor(opts.limit) || 1, this.rowCap, Math.floor(SAMPLE_BYTES / (dim * 4)), totalRows));
    const positions = Array.from({ length: count }, (_, i) => Math.floor((i * totalRows) / count));
    const vectors = await file.vectorsAt(positions);
    const rows = await this.rowsAt(positions, columns);
    const textCap = opts.textCap ?? 2000;
    return {
      dim,
      count,
      totalRows,
      sampled: count < totalRows,
      columns: columns.slice(0, -1).map((c) => ({ name: c.name, type: c.type })),
      rows: positions.map((p) => rows.get(p)!.slice(0, -1).map((v) => (typeof v === "string" ? v.slice(0, textCap) : v))),
      vectors,
    };
  }

  async runCommands(): Promise<CommandResult> {
    return { rowsAffected: [], error: "FAISS connections are read-only." };
  }

  execute(sql: string, onChunk: (chunk: QueryChunk) => void, opts?: ExecuteOptions): QueryExecution {
    return this.requireSqlBridge().execute(sql, onChunk, opts);
  }
}
