// Traces: BASED-PGVECTOR-SEARCH, BASED-PGVECTOR-COLUMNS, BASED-EMBED-VECTORS
// Runs on PGlite, so it needs no server. Set BASED_TEST_PGVECTOR_URL to run it on another PostgreSQL.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import net from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as lancedb from "@lancedb/lancedb";
import { agentSurfaceFor, createAdapter, transferTables, type ConnectionConfig, type QueryChunk, type SearchParams } from "@based/core";
import { PgAdapter } from "@based/core/postgres";
import { descriptorFor } from "../../../core/src/engines/registry";

const S = "vec test";
const adapters: PgAdapter[] = [];
let server: { kill(): void } | undefined;
let settings: Record<string, string> = {};
let shared: PgAdapter | null = null;
let database = "postgres";
let password = "x";

function open(): PgAdapter {
  const adapter = new PgAdapter({ id: "v", name: "v", engine: "postgres", authType: "postgres-password", database, settings } as unknown as ConnectionConfig, () => password);
  adapters.push(adapter);
  return adapter;
}

/** One adapter for most tests, because the test server takes few connections. */
const same = () => (shared ??= open());

async function run(sql: string): Promise<QueryChunk[]> {
  const chunks: QueryChunk[] = [];
  await same().execute(sql, (c) => chunks.push(c)).completion;
  const errors = chunks.filter((c) => c.type === "error");
  if (errors.length > 0) throw new Error(JSON.stringify(errors));
  return chunks;
}

const SEED = `
CREATE SCHEMA "${S}";
SET search_path = "${S}", public;
CREATE TABLE docs (id int PRIMARY KEY, "Body" text, lang text, year int, emb vector(3), half halfvec(3));
INSERT INTO docs VALUES
  (1, 'the red fox jumps', 'en', 2020, '[1,0,0]', '[0,0,1]'), (2, 'a red apple', 'en', 2021, '[0.9,0.1,0]', '[0,1,0]'),
  (3, 'blue sky', 'en', 2022, '[0,1,0]', '[1,0,0]'), (4, 'ein roter Fuchs', 'de', 2023, '[10,0.1,0]', NULL), (5, 'no vector, red', 'en', 2024, NULL, NULL);
CREATE INDEX docs_emb ON docs USING hnsw (emb vector_cosine_ops);
CREATE TABLE plain (id int PRIMARY KEY, name text);
INSERT INTO plain VALUES (1, 'red');
CREATE TABLE words (id int, body text, tsv tsvector GENERATED ALWAYS AS (to_tsvector('german', body)) STORED);
INSERT INTO words VALUES (1, 'Die Häuser'), (2, 'Der Baum');
CREATE TABLE cast_index (id int, v vector(3));
INSERT INTO cast_index SELECT g, ('[' || g || ',1,0]')::vector FROM generate_series(1, 200) g;
CREATE INDEX cast_ix ON cast_index USING hnsw ((v::halfvec(3)) halfvec_l2_ops);
CREATE TABLE mixed (id int, v vector);
INSERT INTO mixed VALUES (1, '[1,0]'), (2, '[0,1]'), (3, '[1,2,3]');
CREATE TABLE lots (id int PRIMARY KEY, grp int, v vector(3));
INSERT INTO lots SELECT g, g % 100, ('[' || g || ',' || (g % 7) || ',1]')::vector FROM generate_series(1, 3000) g;
CREATE INDEX lots_ix ON lots USING hnsw (v vector_l2_ops);
CREATE TABLE lists (id int, v vector(3));
INSERT INTO lists SELECT g, ('[' || g || ',1,1]')::vector FROM generate_series(1, 300) g;
CREATE INDEX lists_ix ON lists USING ivfflat (v vector_ip_ops) WITH (lists = 10);
CREATE VIEW docs_view AS SELECT * FROM docs;`;

beforeAll(async () => {
  const url = process.env.BASED_TEST_PGVECTOR_URL ? new URL(process.env.BASED_TEST_PGVECTOR_URL) : null;
  if (url) {
    database = url.pathname.slice(1);
    password = decodeURIComponent(url.password);
    settings = { host: url.hostname, port: url.port || "5432", username: decodeURIComponent(url.username), tls: url.searchParams.get("tls") ?? "off" };
  } else {
    const port = await new Promise<number>((resolve) => {
      const probe = net.createServer().listen(0, "127.0.0.1", () => {
        const { port } = probe.address() as net.AddressInfo;
        probe.close(() => resolve(port));
      });
    });
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "helpers/pgvectorServer.ts"), String(port)], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    server = child;
    await child.stdout.getReader().read();
    settings = { host: "127.0.0.1", port: String(port), username: "postgres", tls: "off" };
  }
}, 30_000);

afterAll(async () => {
  await run(`DROP SCHEMA IF EXISTS "${S}" CASCADE`).catch(() => {});
  await Promise.all(adapters.map((a) => a.disconnect()));
  server?.kill();
});

const search = async (params: Partial<SearchParams> & { table: string }) => {
  const adapter = same();
  const { columns, rows } = await adapter.search({ schema: S, mode: "vector", ...params });
  const at = (name: string) => columns.findIndex((c) => c.name === name);
  return { columns: columns.map((c) => c.name), rows, ids: rows.map((r) => r[at("id")]), score: rows.map((r) => r[at(columns.at(-1)!.name)] as number) };
};
const failure = (p: Promise<unknown>) => p.then(() => "no error", (e: Error) => e.message);

describe("BASED-PGVECTOR-SEARCH", () => {
  test("search exists only when the database has the extension", async () => {
    const before = open();
    await before.connect();
    if (server) expect(before.capabilities.search).toBe(false);
    if (server) expect(await failure(before.search({ table: "docs", mode: "text", query: "x" }))).toContain("CREATE EXTENSION vector");
    await run(`CREATE EXTENSION IF NOT EXISTS vector; ${SEED}`);
    const after = open();
    await after.connect();
    shared = after;
    expect(after.capabilities.search).toBe(true);
  }, 30_000);

  test("the nearest rows come first, by the metric of the index", async () => {
    const r = await search({ table: "docs", vector: [1, 0, 0], keepSize: 3 });
    expect(r.columns).toEqual(["id", "Body", "lang", "year", "emb", "half", "_distance"]);
    expect(r.ids).toEqual([1, 4, 2]);
    expect(r.score[0]).toBe(0);
    expect(r.rows[2]![4]).toEqual({ $: "vec", dim: 3, preview: [0.9, 0.1, 0] });
    expect((await search({ table: "docs", vector: [1, 0, 0], keepSize: 3, distanceType: "l2" })).ids).toEqual([1, 2, 3]);
    const dot = await search({ table: "docs", vector: [1, 0, 0], keepSize: 1, distanceType: "dot" });
    expect([dot.ids, dot.score]).toEqual([[4], [-10]]);
  });

  test("a filter, a comment in it, and only some columns", async () => {
    expect((await search({ table: "docs", vector: [1, 0, 0], where: "lang = 'en' AND year > 2020 -- newer" })).ids).toEqual([2, 3]);
    expect((await search({ table: "docs", vector: [1, 0, 0], columns: ["id"], keepSize: 1 })).columns).toEqual(["id", "_distance"]);
  });

  test("a filter cannot write", async () => {
    await run(`CREATE FUNCTION "${S}".wipe() RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN DELETE FROM "${S}".plain; RETURN true; END $$`);
    expect(await failure(search({ table: "docs", vector: [1, 0, 0], where: `"${S}".wipe()` }))).toContain("read-only transaction");
    expect(await failure(search({ table: "docs", vector: [1, 0, 0], where: `true); DELETE FROM "${S}".plain; SELECT (1=1` }))).not.toBe("no error");
    expect(await same().countRows(S, "plain")).toBe(1);
  });

  test("a query of the wrong size names the column", async () => {
    expect(await failure(search({ table: "docs", vector: [1, 0], vectorColumn: "emb" }))).toContain('the "emb" column of docs holds 3');
    expect(await failure(search({ table: "plain", vector: [1, 0] }))).toContain("no vector column");
    expect(await failure(search({ table: "docs", vector: [1, 0, 0], postfilter: true }))).toContain("LanceDB setting");
  });

  test("halfvec columns, casts to halfvec, and columns without a size", async () => {
    expect((await search({ table: "docs", vector: [1, 0, 0], vectorColumn: "half", keepSize: 1 })).ids).toEqual([3]);
    const cast = await search({ table: "cast_index", vector: [50, 1, 0], keepSize: 3, refineFactor: 2 });
    expect([cast.ids[0], cast.score[0], [...cast.ids].sort()]).toEqual([50, 0, [49, 50, 51]]);
    expect((await search({ table: "mixed", vector: [1, 0] })).ids).toEqual([1, 2]);
  });

  test("an index still gives enough rows when the pool is large or the filter is narrow", async () => {
    expect((await search({ table: "lots", vector: [1500, 0, 1], candidatePool: 200, keepSize: 200 })).ids).toHaveLength(200);
    const narrow = await search({ table: "lots", vector: [1500, 0, 1], where: "grp = 7", keepSize: 10 });
    expect(narrow.ids).toHaveLength(10);
    expect(narrow.ids[0]).toBe(1507);
    const exact = await search({ table: "lots", vector: [1500, 0, 1], bypassVectorIndex: true, keepSize: 5 });
    expect((await search({ table: "lots", vector: [1500, 0, 1], ef: 200, keepSize: 5 })).score).toEqual(exact.score);
    const [first, last] = [narrow.score[0]!, narrow.score.at(-1)!];
    expect((await search({ table: "lots", vector: [1500, 0, 1], where: "grp = 7", distanceRangeLower: first + 1, distanceRangeUpper: last })).ids).toHaveLength(9);
  });

  test("the index is used for the searches that it fits", async () => {
    const adapter = same();
    const { vectorQuery } = await import("../../../core/src/db/pgVector");
    const plan = async (table: string, vector: number[], params: Partial<SearchParams> = {}) => {
      const columns = await adapter.getTableColumns(S, table);
      const q = vectorQuery(
        {
          target: `"${S}".${table}`, indexes: await adapter.getIndexes(S, table), hasRowId: true, defaultConfig: "english",
          extension: { schema: "public", version: "1.0" }, text: { tsvectors: [], columns: [] },
          vectors: columns.filter((c) => c.isVector).map((c) => ({ name: c.name, type: c.type, dimension: c.vectorDimension ?? null })),
        },
        { table, mode: "vector", ...params }, vector, 5, ["id"], false, adapter.dialect,
      );
      return JSON.stringify(await run(`SET enable_seqscan = off; EXPLAIN ${q.sql.replaceAll("$1", `'${q.values[0]}'`)}`));
    };
    expect(await plan("lots", [1, 2, 3])).toContain("Index Scan using lots_ix");
    expect(await plan("lots", [1, 2, 3], { distanceType: "cosine" })).not.toContain("lots_ix");
    expect(await plan("cast_index", [1, 2, 3])).toContain("Index Scan using cast_ix");
    expect(await plan("lists", [1, 2, 3])).toContain("Index Scan using lists_ix");
  });

  test("probes widen an IVF search", async () => {
    expect((await search({ table: "lists", vector: [1, 1, 1], nprobes: 10, candidatePool: 300, keepSize: 300 })).ids).toHaveLength(300);
  });

  test("keywords: every word, phrases, exclusion, and the language of the stored words", async () => {
    const text = (query: string, extra: Partial<SearchParams> = {}) => search({ table: "docs", mode: "text", query, ...extra });
    expect((await text("red fox")).ids).toEqual([1]);
    expect((await text("red")).ids.sort()).toEqual([1, 2, 5]);
    expect((await text("red -fox", { where: "year < 2024" })).ids).toEqual([2]);
    expect((await text('"red apple" or sky')).ids.sort()).toEqual([2, 3]);
    expect((await text("red")).columns.at(-1)).toBe("_score");
    expect(await failure(text("the"))).toContain("no word");
    expect((await search({ table: "words", mode: "text", query: "Haus" })).ids).toEqual([1]);
    expect(await failure(search({ table: "lots", mode: "text", query: "x" }))).toContain("no text column");
  });

  test("hybrid ranks a row that both sides find above a row that one side finds", async () => {
    const r = await search({ table: "docs", mode: "hybrid", query: "red apple", vector: [1, 0, 0] });
    expect(r.columns.at(-1)).toBe("_relevance_score");
    expect(r.columns).not.toContain("_row_id");
    expect(r.ids.slice(0, 2)).toEqual([1, 2]);
    expect([...r.ids].sort()).toEqual([1, 2, 3, 4, 5]);
    expect(r.score[0]).toBeCloseTo(1 / 61 + 1 / 62, 6);
    expect(r.score[1]).toBeCloseTo(1 / 63 + 1 / 61, 6);
    expect((await search({ table: "docs_view", vectorColumn: "emb", mode: "hybrid", query: "red apple", vector: [1, 0, 0] })).ids).toEqual(r.ids);
  });
});

describe("BASED-PGVECTOR-AGENT", () => {
  const surface = (adapter: PgAdapter) => agentSurfaceFor(adapter.capabilities, { getAdapter: () => adapter, database: () => database, connectionId: () => "v", audit: { add() {} } } as never);

  test("the search tools and their text exist only with the extension", async () => {
    const without = surface(open());
    expect(Object.keys(without.tools)).not.toContain("vector_search");
    const adapter = same();
    const { tools } = surface(adapter);
    expect(Object.keys(tools)).toEqual(expect.arrayContaining(["vector_search", "text_search", "hybrid_search", "list_search_profiles"]));
    const [on, off] = [adapter, open()].map((a) => descriptorFor("postgres").briefing(a.capabilities));
    expect([on!.includes("vector_search"), off!.includes("vector_search")]).toEqual([true, false]);
  });

  test("the tools take a schema and give rows and the reason of a failure", async () => {
    const { tools } = surface(same()) as unknown as { tools: Record<string, { execute(args: object, ctx: object): Promise<{ rows?: unknown[][]; error?: string }> }> };
    const found = await tools.vector_search!.execute({ schema: S, table: "docs", vector: [1, 0, 0], k: 2, columns: ["id"], tuning: { distanceType: "l2" } }, {});
    expect(found.rows!.map((r) => r[0])).toEqual([1, 2]);
    expect((await tools.text_search!.execute({ schema: S, table: "docs", query: "red fox" }, {})).rows).toHaveLength(1);
    expect((await tools.vector_search!.execute({ schema: S, table: "docs", query: "red" }, {})).error).toContain("No embedding profile");
    expect((await tools.text_search!.execute({ schema: S, table: "docs", query: "red", where: "nope = 1" }, {})).error).toContain('column "nope" does not exist');
  });
});

describe("BASED-PGVECTOR-COLUMNS", () => {
  test("columns and indexes carry size and metric", async () => {
    const adapter = same();
    const columns = await adapter.getTableColumns(S, "docs");
    expect(columns.slice(4)).toMatchObject([
      { name: "emb", type: "vector", isVector: true, vectorDimension: 3, elementType: "float32", vectorMetric: "cosine" },
      { name: "half", type: "halfvec", isVector: true, vectorDimension: 3, elementType: "float16", vectorMetric: null },
    ]);
    expect((await adapter.getIndexes(S, "cast_index"))[0]).toMatchObject({ typeDesc: "HNSW", distanceType: "l2" });
  });

  test("a page shows short vectors, and an export writes all of them", async () => {
    const adapter = same();
    await run(`CREATE TABLE "${S}".wide AS SELECT 1 AS id, ('[' || string_agg((g / 7.0)::real::text, ',') || ']')::vector(1536) AS v FROM generate_series(1, 1536) g`);
    const { rows } = await adapter.readTablePage(S, "wide", { offset: 0, limit: 1 });
    expect(rows[0]![1]).toMatchObject({ $: "vec", dim: 1536 });
    expect((rows[0]![1] as { preview: number[] }).preview).toHaveLength(8);
    const full = await adapter.readTablePage(S, "wide", { offset: 0, limit: 1, fullValues: true });
    expect(JSON.parse(full.rows[0]![1] as string)).toHaveLength(1536);
  });

  test("the map sample gives exact numbers, and skips rows without a vector", async () => {
    const s = await same().readVectorSample(S, "docs", { column: "emb", limit: 100, textCap: 6 });
    expect([s.dim, s.count, s.totalRows, s.sampled]).toEqual([3, 4, 5, true]);
    expect([...s.vectors.slice(3, 6)].map((n) => Number(n.toFixed(4)))).toEqual([0.9, 0.1, 0]);
    expect(s.columns.map((c) => c.name)).toEqual(["id", "Body", "lang", "year"]);
    expect(s.rows[0]).toEqual([1, "the re", "en", 2020]);
    const some = await same().readVectorSample(S, "lots", { column: "v", limit: 500 });
    expect([some.sampled, some.totalRows, some.vectors.length]).toEqual([true, 3000, some.count * 3]);
    expect(some.count).toBeGreaterThan(400);
    expect(Math.max(...some.rows.map((r) => r[0] as number))).toBeGreaterThan(2500);
    expect((await same().readVectorSample(S, "mixed", { column: "v", limit: 10 })).count).toBeGreaterThan(0);
  });
});

// Traces: BASED-TRANSFER-TYPES
test("BASED-TRANSFER-TYPES: a LanceDB table becomes a pgvector table with every number", async () => {
  const uri = mkdtempSync(join(tmpdir(), "based-lance-pg-"));
  const db = await lancedb.connect(uri);
  const vectors = [1, 2, 3].map((id) => Array.from({ length: 24 }, (_, i) => Math.fround(id / (i + 3))));
  await db.createTable("notes", vectors.map((vector, i) => ({ id: i + 1, body: `note ${i + 1}`, vector })));
  const source = await createAdapter({ id: "l", name: "l", engine: "lancedb", authType: "lancedb-local", database: "", uri } as unknown as ConnectionConfig, () => null);
  await source.connect();
  try {
    const target = same();
    const result = await transferTables(source, target, S, [{ schema: "main", name: "notes", target: "notes" }], { whenExists: "skip" });
    expect(result).toEqual([{ name: "notes", target: "notes", rows: 3, outcome: "copied", error: null }]);
    expect((await target.getTableColumns(S, "notes")).map((c) => [c.name, c.isVector ?? false, c.vectorDimension ?? null])).toEqual([["id", false, null], ["body", false, null], ["vector", true, 24]]);
    const rows = (await run(`SELECT id, body, vector::text FROM "${S}".notes ORDER BY id`)).flatMap((c) => (c.type === "rows" ? c.rows : []));
    expect(rows.map((r) => [Number(r[0]), r[1], JSON.parse(String(r[2])).map(Math.fround)])).toEqual(vectors.map((v, i) => [i + 1, `note ${i + 1}`, v]));
  } finally {
    await source.disconnect();
  }
}, 30_000);
