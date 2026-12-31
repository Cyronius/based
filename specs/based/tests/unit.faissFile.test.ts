// Traces: BASED-FAISS-FILE
// The files come from the FAISS library itself (fixtures/faiss/make.py), and expected.json is its own answer.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FaissFile } from "../../../core/src/db/faissFile";

const DIR = join(import.meta.dir, "fixtures/faiss");
const expected = JSON.parse(readFileSync(join(DIR, "expected.json"), "utf8"));
const open = (name: string) => FaissFile.open(join(DIR, `${name}.faiss`));
const round = (values: Iterable<number>) => [...values].map((v) => Number(v.toFixed(4)));

describe("BASED-FAISS-FILE", () => {
  test.each([
    ["flat_l2", "Flat", "l2"], ["flat_ip", "Flat", "dot"], ["hnsw", "HNSW Flat", "l2"], ["idmap", "Flat, with IDs", "l2"],
    ["ivf_flat", "IVF Flat", "l2"], ["idmap_hnsw", "HNSW Flat, with IDs", "dot"],
  ] as const)("%s gives the same neighbors as FAISS", async (name, kind, metric) => {
    const f = await open(name);
    expect(f.info).toMatchObject({ kind, metric, dim: 8, count: 120 });
    const near = await f.nearest(expected.query, 5, metric);
    expect(near.map((n) => (f.ids ? Number(f.ids[n.position]) : n.position))).toEqual(expected[name].ids);
    expect(round(near.map((n) => n.value))).toEqual(round(expected[name].distances));
    const position = f.ids ? f.ids.indexOf(1000n) : 0;
    const last = f.ids ? f.ids.indexOf(2190n) : 119;
    expect(round(await f.vectorsAt([last, position]))).toEqual(round([...expected.vectors["119"], ...expected.vectors["0"]]));
    await f.close();
  });

  test("a filter, cosine, and a request for more rows than there are", async () => {
    const f = await open("flat_l2");
    const allowed = new Uint8Array(120).fill(1);
    allowed[42] = 0;
    expect((await f.nearest(expected.query, 2, "l2", allowed)).map((n) => n.position)).toEqual(expected.flat_l2.ids.slice(1, 3));
    const [best] = await f.nearest(expected.query, 1, "cosine");
    expect([best!.position, best!.value < 0.001]).toEqual([42, true]);
    expect(await f.nearest(expected.query, 500, "l2")).toHaveLength(120);
    await f.close();
  });

  test.each([["ivf_pq", "IVF PQ"], ["ivf_sq", "IVF SQ"], ["idmap_sq", "SQ, with IDs"]] as const)("%s is compressed: it gives its size and IDs, but no vectors", async (name, kind) => {
    const f = await open(name);
    expect(f.info).toMatchObject({ kind, dim: 8, count: 120, ...(name === "idmap_sq" ? {} : { lists: 4, probes: 4 }) });
    expect([...f.ids!].map(Number).sort((a, b) => a - b).slice(0, 2)).toEqual([1000, 1010]);
    expect(f.hasVectors).toBe(false);
    expect(await f.vectorsAt([0]).catch((e: Error) => e.message)).toContain("compressed");
    await f.close();
  });

  test("other files, cut files, and pickle files are refused with a reason", async () => {
    const dir = mkdtempSync(join(tmpdir(), "based-faiss-"));
    const failure = async (name: string, data: Buffer | string) => {
      writeFileSync(join(dir, name), data);
      return FaissFile.open(join(dir, name)).then(() => "opened", (e: Error) => e.message);
    };
    const whole = readFileSync(join(DIR, "hnsw.faiss"));
    for (const length of [2, 20, 60, 900, whole.length - 1]) expect(await failure("cut.faiss", whole.subarray(0, length))).toContain("damaged");
    expect(await failure("text.faiss", "Id,name\n1,one\n and more text to be long enough")).toContain("not a FAISS index");
    expect(await failure("index.pkl", "x")).toContain("pickle");
  });
});
