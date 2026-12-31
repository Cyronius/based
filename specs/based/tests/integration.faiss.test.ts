// Traces: BASED-FAISS-ENGINE, BASED-FAISS-ROWS, BASED-FAISS-SEARCH
// DuckDB downloads its sqlite and faiss extensions on first use, so the tests with "download" in the name need a network once.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentSurfaceFor, type ConnectionConfig, type QueryChunk, type SearchParams } from "@based/core";
import { FaissAdapter } from "@based/core/faiss";
import { descriptorFor } from "../../../core/src/engines/registry";

const FILES = join(import.meta.dir, "fixtures/faiss");
const expected = JSON.parse(readFileSync(join(FILES, "expected.json"), "utf8"));
const dir = mkdtempSync(join(tmpdir(), "based-faiss-"));
const opened: FaissAdapter[] = [];
const file = (name: string) => join(dir, name);

async function open(index: string, settings: Record<string, string> = {}): Promise<FaissAdapter> {
  const cfg = { id: "f", name: "f", engine: "faiss", authType: "faiss-file", database: "", settings: { path: join(FILES, `${index}.faiss`), ...settings } };
  const adapter = (await descriptorFor("faiss").loadAdapter(cfg as unknown as ConnectionConfig, () => null)) as FaissAdapter;
  opened.push(adapter);
  await adapter.connect();
  return adapter;
}
const failure = (p: Promise<unknown>) => p.then(() => "no error", (e: Error) => e.message);
const search = async (a: FaissAdapter, index: string, params: Partial<SearchParams> = {}) => {
  const r = await a.search({ schema: "", table: index, mode: "vector", vector: expected.query, keepSize: 5, ...params });
  return { names: r.columns.map((c) => c.name), ids: r.rows.map((row) => row[0]), rows: r.rows, scores: r.rows.map((row) => Number((row.at(-1) as number).toFixed(4))) };
};
const round = (v: number[]) => v.map((n) => Number(n.toFixed(4)));
const page = async (a: FaissAdapter, table: string, opts: object = {}) => (await a.readTablePage("", table, { offset: 0, limit: 3, ...opts })).rows;

beforeAll(() => {
  // The rows are in reverse order, so a test fails if based joins by place in place of ID.
  const rows = Array.from({ length: 120 }, (_, i) => 119 - i);
  writeFileSync(file("docs.csv"), ["doc,title,year", ...rows.map((n) => `${n * 10 + 1000},Doc ${n},${2000 + (n % 20)}`), "1000,Second row with this ID,1900", "77,Not in the index,1900"].join("\n"));
  writeFileSync(file("plain.jsonl"), Array.from({ length: 100 }, (_, n) => JSON.stringify({ title: `Line ${n}` })).join("\n"));
  const db = new Database(file("meta.db"));
  db.run("CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT)");
  db.run("CREATE TABLE other (x INTEGER)");
  for (const n of rows) db.run("INSERT INTO docs VALUES (?, ?)", [n * 10 + 1000, `Doc ${n}`]);
  db.close();
});
afterAll(async () => {
  await Promise.all(opened.map((a) => a.disconnect()));
});

describe("BASED-FAISS-ENGINE", () => {
  test("an index alone gives one table with IDs and vectors", async () => {
    const a = await open("flat_ip");
    expect(await a.listObjects()).toEqual([{ schema: "", name: "flat_ip", type: "table" }]);
    expect((await a.getTableColumns("", "flat_ip")).map((c) => [c.name, c.type, c.vectorDimension, c.vectorMetric])).toEqual([["faiss_id", "bigint", undefined, undefined], ["vector", "vector", 8, "dot"]]);
    expect(await a.countRows("", "flat_ip")).toBe(120);
    expect((await page(a, "flat_ip"))[0]).toEqual([0, { $: "vec", dim: 8, preview: expected.vectors["0"] }]);
    expect((await a.getIndexes("", "flat_ip"))[0]).toMatchObject({ typeDesc: "Flat", distanceType: "dot", numIndexedRows: 120 });
  });

  test("nothing can change the file", async () => {
    const a = await open("flat_l2");
    expect(a.capabilities.write).toBe(false);
    expect((await a.runCommands()).error).toContain("read-only");
    const chunks: QueryChunk[] = [];
    await a.execute("DELETE FROM flat_l2", (c) => chunks.push(c)).completion;
    expect(chunks.find((c) => c.type === "error")).toBeDefined();
    expect(await a.countRows("", "flat_l2")).toBe(120);
  });

  test("a connection test reads both files, and names what is wrong", async () => {
    const probe = (index: string, settings: Record<string, string>) =>
      new FaissAdapter({ settings: { path: join(FILES, index), ...settings } } as unknown as ConnectionConfig, descriptorFor("faiss").profile.defaultCapabilities).probe();
    expect(await probe("hnsw.faiss", {})).toEqual({ ok: true, serverVersion: "FAISS HNSW Flat: 120 vectors of 8" });
    expect((await probe("make.py", {})).error).toContain("not a FAISS index");
    expect((await probe("nothing.faiss", {})).ok).toBe(false);
    expect((await probe("hnsw.faiss", { metadataFile: file("none.csv") })).error).toContain("Metadata file not found");
    writeFileSync(file("index.pkl"), "x");
    expect((await probe("hnsw.faiss", { metadataFile: file("index.pkl") })).error).toContain("pickle");
    expect((await probe("hnsw.faiss", { metadataFile: file("docs.csv"), idColumn: "nope" })).error).toContain("nope");
  });
});

describe("BASED-FAISS-ROWS", () => {
  test("metadata joins by ID, and each vector stays one row", async () => {
    const a = await open("ivf_flat", { metadataFile: file("docs.csv"), idColumn: "doc" });
    expect(await a.countRows("", "ivf_flat")).toBe(120);
    const rows = await page(a, "ivf_flat", { limit: 200 });
    expect(rows.every(([id, doc, title]) => id === doc && (id === 1000 || title === `Doc ${((id as number) - 1000) / 10}`))).toBe(true);
    const [first] = await page(a, "ivf_flat", { filters: [{ column: "faiss_id", op: "eq", value: 2190 }], fullVectors: true });
    expect(JSON.parse(first!.at(-1) as string).map((v: number) => v.toFixed(4))).toEqual(expected.vectors["119"].map((v: number) => v.toFixed(4)));
    const newest = await page(a, "ivf_flat", { orderBy: [{ column: "year", dir: "desc" }, { column: "faiss_id", dir: "asc" }], filters: [{ column: "title", op: "like", value: "Doc 1%" }] });
    expect(newest.map((r) => [r[0], r[3]])).toEqual([[1190, 2019], [2190, 2019], [1180, 2018]]);
  });

  test("without an ID column, line n belongs to ID n; a missing line gives empty cells", async () => {
    const a = await open("hnsw", { metadataFile: file("plain.jsonl") });
    expect((await page(a, "hnsw", { offset: 98 })).map((r) => r.slice(0, 2))).toEqual([[98, "Line 98"], [99, "Line 99"], [100, null]]);
  });

  test("SQL sees the rows, not the internal tables", async () => {
    const a = await open("ivf_flat", { metadataFile: file("docs.csv"), idColumn: "doc" });
    const chunks: QueryChunk[] = [];
    await a.execute('SELECT count(*) n, max(year) y FROM ivf_flat WHERE year > 2010; SHOW TABLES', (c) => chunks.push(c)).completion;
    expect(chunks.flatMap((c) => (c.type === "rows" ? c.rows : []))).toEqual([[54, 2019], ["ivf_flat"]]);
  });

  test("SQLite metadata (download)", async () => {
    const settings = { metadataFile: file("meta.db"), idColumn: "id" };
    const a = await open("idmap", { ...settings, metadataTable: "docs" });
    expect((await page(a, "idmap"))[1]!.slice(0, 3)).toEqual([1010, 1010, "Doc 1"]);
    const unnamed = await open("idmap", settings);
    expect(await failure(unnamed.countRows("", "idmap"))).toContain("docs, other");
  }, 30_000);
});

describe("BASED-FAISS-SEARCH", () => {
  test("the results are those of FAISS, with the metadata", async () => {
    const a = await open("ivf_flat", { metadataFile: file("docs.csv"), idColumn: "doc" });
    const r = await search(a, "ivf_flat");
    expect(r.names).toEqual(["faiss_id", "doc", "title", "year", "vector", "_distance"]);
    expect([r.ids, r.scores]).toEqual([expected.ivf_flat.ids, round(expected.ivf_flat.distances)]);
    expect(r.rows[0]![2]).toBe("Doc 42");
    const ip = await search(await open("flat_ip"), "flat_ip");
    expect([ip.names.at(-1), ip.ids, ip.scores]).toEqual(["_score", expected.flat_ip.ids, round(expected.flat_ip.distances)]);
  });

  test("a filter limits the rows before they are ranked, and cannot be a second statement", async () => {
    const a = await open("ivf_flat", { metadataFile: file("docs.csv"), idColumn: "doc" });
    const { rows } = await search(a, "ivf_flat", { where: "year = 2002 -- one year" });
    expect(rows.map((r) => r[3])).toEqual([2002, 2002, 2002, 2002, 2002]);
    const target = file("stolen.csv").replaceAll("\\", "/");
    expect(await failure(search(a, "ivf_flat", { where: `true); COPY (SELECT 1) TO '${target}'; SELECT (true` }))).toContain("one SQL condition");
    expect(await Bun.file(target).exists()).toBe(false);
    expect(await failure(search(a, "ivf_flat", { where: "nope = 1" }))).toContain("nope");
  });

  test("keyword search and a query of the wrong size say why they cannot run", async () => {
    const a = await open("flat_l2");
    expect(await failure(search(a, "flat_l2", { mode: "text", query: "fox" }))).toContain("only vectors");
    expect(await failure(search(a, "flat_l2", { vector: [1, 2] }))).toContain("8");
  });

  test("a compressed index searches through the extension, with a filter (download)", async () => {
    const a = await open("ivf_pq", { metadataFile: file("docs.csv"), idColumn: "doc" });
    const r = await search(a, "ivf_pq");
    expect(r.rows[0]![4]).toBeNull();
    expect([r.ids, r.scores]).toEqual([expected.ivf_pq.ids, round(expected.ivf_pq.distances)]);
    const even = await search(a, "ivf_pq", { where: "faiss_id % 20 = 0", columns: ["faiss_id", "title"] });
    expect(even.names).toEqual(["faiss_id", "title", "_distance"]);
    expect(even.ids.slice(0, 3)).toEqual(expected.ivf_pq.ids.filter((id: number) => id % 20 === 0).slice(0, 3));
    expect(await failure(search(a, "ivf_pq", { where: "true); SELECT (1=1" }))).toContain("one SQL condition");
    expect(await failure(search(a, "ivf_pq", { distanceType: "cosine" }))).toContain("only its own metric");
  }, 60_000);

  test("the map gets full vectors and the metadata", async () => {
    const a = await open("idmap", { metadataFile: file("docs.csv"), idColumn: "doc" });
    const sample = await a.readVectorSample("", "idmap", { column: "vector", limit: 60 });
    expect([sample.count, sample.totalRows, sample.sampled, sample.vectors.length]).toEqual([60, 120, true, 480]);
    expect(sample.rows[1]!.slice(0, 3)).toEqual([1020, 1020, "Doc 2"]);
  });

  test("the agent has vector search but no keyword tool", async () => {
    const d = descriptorFor("faiss");
    const { tools } = agentSurfaceFor(d.profile.defaultCapabilities, {} as never) as { tools: Record<string, unknown> };
    expect(Object.keys(tools).filter((t) => t.includes("search")).sort()).toEqual(["list_search_profiles", "vector_search"]);
  });
});
