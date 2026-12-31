// Traces: BASED-FAISS-FILE
// Reads FAISS index files directly. The layout follows faiss/impl/index_write.cpp.
import { open, stat, type FileHandle } from "node:fs/promises";

export type FaissMetric = "l2" | "dot";
export type ScanMetric = FaissMetric | "cosine";

interface Block {
  offset: number;
  count: number;
}

export interface Neighbor {
  position: number;
  /** Squared L2, 1 - cosine, or the inner product. */
  value: number;
}

interface Parsed {
  code: string;
  kind: string;
  dim: number;
  count: number;
  metric: FaissMetric | null;
  /** Where the plain 32-bit vectors are, in storage order; null when the index stores another form. */
  blocks: Block[] | null;
  ids: BigInt64Array | null;
  lists?: number;
  probes?: number;
}

const KINDS: Record<string, string> = {
  IxFI: "Flat", IxF2: "Flat", IxFl: "Flat", IwFl: "IVF Flat", IwPQ: "IVF PQ", IwSq: "IVF SQ", IxPq: "PQ", IxSQ: "SQ",
  IHNf: "HNSW Flat", IHNp: "HNSW PQ", IHNs: "HNSW SQ", IHN2: "HNSW 2-level", IxPT: "Transform", IxRF: "Refine",
};
const CHUNK_BYTES = 8 * 1024 * 1024;
const DAMAGED = "This file is not a FAISS index, or it is damaged.";

class Cursor {
  constructor(
    private readonly file: FileHandle,
    readonly size: number,
    public at = 0,
  ) {}

  async bytes(length: number): Promise<Buffer> {
    if (length < 0 || this.at + length > this.size) throw new Error(DAMAGED);
    const buffer = Buffer.alloc(length);
    for (let done = 0; done < length; ) {
      const { bytesRead } = await this.file.read(buffer, done, length - done, this.at + done);
      if (bytesRead === 0) throw new Error(DAMAGED);
      done += bytesRead;
    }
    this.at += length;
    return buffer;
  }

  async int32(): Promise<number> {
    return (await this.bytes(4)).readInt32LE();
  }

  async int64(): Promise<number> {
    return Number((await this.bytes(8)).readBigInt64LE());
  }

  skip(length: number): void {
    if (length < 0 || this.at + length > this.size) throw new Error(DAMAGED);
    this.at += length;
  }

  async skipVector(itemBytes: number): Promise<void> {
    this.skip((await this.int64()) * itemBytes);
  }

  async int64s(count: number): Promise<BigInt64Array> {
    const raw = await this.bytes(count * 8);
    return new BigInt64Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer);
  }
}

async function readIndex(c: Cursor): Promise<Parsed> {
  const code = (await c.bytes(4)).toString("latin1");
  if (/^IB/.test(code)) throw new Error("This is a FAISS index of binary vectors. based reads indexes of number vectors only.");
  if (!/^I[A-Za-z][A-Za-z0-9]{2}$/.test(code)) throw new Error(DAMAGED);
  const dim = await c.int32();
  const count = await c.int64();
  c.skip(17); // two unused numbers and the "is trained" flag
  const metricType = await c.int32();
  if (metricType > 1) c.skip(4);
  if (dim <= 0 || dim > 1_000_000 || count < 0) throw new Error(DAMAGED);
  const base: Parsed = { code, kind: KINDS[code] ?? code, dim, count, metric: metricType === 1 ? "l2" : metricType === 0 ? "dot" : null, blocks: null, ids: null };

  if (/^IxF[I2l]$/.test(code)) {
    if ((await c.int64()) !== count * dim) throw new Error(DAMAGED);
    const offset = c.at;
    c.skip(count * dim * 4);
    return { ...base, blocks: [{ offset, count }] };
  }
  if (/^IHN[fps2]$/.test(code)) {
    for (const itemBytes of [8, 4, 4, 8, 4]) await c.skipVector(itemBytes); // the graph
    c.skip(5 * 4);
    const storage = await readIndex(c);
    return { ...base, blocks: storage.blocks };
  }
  if (/^IxM[p2]$/.test(code)) {
    const inner = await readIndex(c);
    // An inner index that this reader does not know ends just before the list of IDs.
    if (inner.blocks == null) c.at = c.size - count * 8 - 8;
    if ((await c.int64()) !== count) throw new Error(DAMAGED);
    const map = await c.int64s(count);
    const ids = inner.ids ? inner.ids.map((id) => map[Number(id)]!) : map;
    return { ...base, kind: `${inner.kind}, with IDs`, blocks: inner.blocks, ids, lists: inner.lists, probes: inner.probes };
  }
  if (code === "IwFl" || code === "IwPQ" || code === "IwSq") {
    const lists = await c.int64();
    const probes = await c.int64();
    await readIndex(c); // the centers of the lists
    const direct = (await c.bytes(1))[0];
    await c.skipVector(8);
    if (direct === 2) await c.skipVector(16);
    if (code === "IwPQ") {
      c.skip(1 + 8 + 3 * 8);
      await c.skipVector(4);
    }
    if (code === "IwSq") {
      c.skip(4 + 4 + 4 + 8 + 8);
      await c.skipVector(4);
      c.skip(8 + 1);
    }
    const inverted = await readLists(c, lists, count);
    return { ...base, lists, probes, ids: inverted.ids, blocks: code === "IwFl" ? inverted.blocks : null };
  }
  return base;
}

async function readLists(c: Cursor, lists: number, count: number): Promise<{ blocks: Block[]; ids: BigInt64Array }> {
  if ((await c.bytes(4)).toString("latin1") !== "ilar") throw new Error("The vectors of this FAISS index are in another file. Merge the index first, then open it.");
  if ((await c.int64()) !== lists) throw new Error(DAMAGED);
  const codeBytes = await c.int64();
  const form = (await c.bytes(4)).toString("latin1");
  const raw = await c.int64s(await c.int64());
  const sizes = new Array<number>(lists).fill(0);
  if (form === "full") raw.forEach((n, i) => (sizes[i] = Number(n)));
  else if (form === "sprs") for (let i = 0; i + 1 < raw.length; i += 2) sizes[Number(raw[i])] = Number(raw[i + 1]);
  else throw new Error(DAMAGED);
  if (sizes.reduce((a, b) => a + b, 0) !== count) throw new Error(DAMAGED);
  const ids = new BigInt64Array(count);
  const blocks: Block[] = [];
  let at = 0;
  for (const size of sizes) {
    if (size === 0) continue;
    blocks.push({ offset: c.at, count: size });
    c.skip(size * codeBytes);
    ids.set(await c.int64s(size), at);
    at += size;
  }
  return { blocks, ids };
}

/** An open index file. A position is a vector's place in the file, from 0. */
export class FaissFile {
  private constructor(
    private readonly file: FileHandle,
    private readonly parsed: Parsed,
  ) {}

  static async open(path: string): Promise<FaissFile> {
    if (/\.(pkl|pickle)$/i.test(path)) throw new Error("This is a pickle file, not a FAISS index. based does not open pickle files, because they can run code.");
    const size = (await stat(path)).size;
    const file = await open(path, "r");
    try {
      return new FaissFile(file, await readIndex(new Cursor(file, size)));
    } catch (err) {
      await file.close();
      throw err;
    }
  }

  get info(): Omit<Parsed, "blocks" | "ids"> {
    return this.parsed;
  }

  /** The caller's own IDs in storage order, or null when the ID is the position. */
  get ids(): BigInt64Array | null {
    return this.parsed.ids;
  }

  /** False for a compressed index, whose original numbers are lost. */
  get hasVectors(): boolean {
    return this.parsed.blocks != null;
  }

  close(): Promise<void> {
    return this.file.close();
  }

  private async read(offset: number, vectors: number, into: Float32Array): Promise<void> {
    const bytes = new Uint8Array(into.buffer, into.byteOffset, vectors * this.parsed.dim * 4);
    for (let done = 0; done < bytes.length; ) {
      const { bytesRead } = await this.file.read(bytes, done, bytes.length - done, offset + done);
      if (bytesRead === 0) throw new Error(DAMAGED);
      done += bytesRead;
    }
  }

  /** The vectors at these positions, one after the other in the same order. */
  async vectorsAt(positions: number[]): Promise<Float32Array> {
    const { dim, blocks } = this.parsed;
    if (!blocks) throw new Error("This index stores compressed vectors, so the original numbers are not in the file.");
    const out = new Float32Array(positions.length * dim);
    const starts: number[] = [];
    let total = 0;
    for (const b of blocks) {
      starts.push(total);
      total += b.count;
    }
    for (let i = 0; i < positions.length; ) {
      let lo = 0;
      for (let hi = starts.length - 1; lo < hi; ) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid]! <= positions[i]!) lo = mid;
        else hi = mid - 1;
      }
      const inBlock = positions[i]! - starts[lo]!;
      let run = 1;
      while (i + run < positions.length && positions[i + run] === positions[i]! + run && inBlock + run < blocks[lo]!.count) run++;
      await this.read(blocks[lo]!.offset + inBlock * dim * 4, run, out.subarray(i * dim));
      i += run;
    }
    return out;
  }

  /** Compares the query with every vector, so the result is exact. `allowed` holds 1 for each position to consider. */
  async nearest(query: number[], k: number, metric: ScanMetric, allowed?: Uint8Array): Promise<Neighbor[]> {
    const { dim, blocks } = this.parsed;
    if (!blocks) throw new Error("This index stores compressed vectors, so it cannot be scanned.");
    const q = Float32Array.from(query);
    const queryNorm = Math.sqrt(q.reduce((sum, v) => sum + v * v, 0));
    const perChunk = Math.max(1, Math.floor(CHUNK_BYTES / (dim * 4)));
    const buffer = new Float32Array(perChunk * dim);
    // A smaller rank is better for every metric; the inner product goes in with its sign changed.
    const ranks: number[] = [];
    const found: number[] = [];
    let position = 0;
    for (const block of blocks) {
      for (let done = 0; done < block.count; ) {
        const n = Math.min(perChunk, block.count - done);
        await this.read(block.offset + done * dim * 4, n, buffer);
        for (let r = 0, o = 0; r < n; r++, o += dim, position++) {
          if (allowed && allowed[position] !== 1) continue;
          let rank = 0;
          if (metric === "l2") {
            for (let j = 0; j < dim; j++) {
              const d = buffer[o + j]! - q[j]!;
              rank += d * d;
            }
          } else {
            let dot = 0;
            let norm = 0;
            for (let j = 0; j < dim; j++) {
              const v = buffer[o + j]!;
              dot += v * q[j]!;
              norm += v * v;
            }
            rank = metric === "dot" ? -dot : 1 - dot / (Math.sqrt(norm) * queryNorm);
          }
          if (Number.isNaN(rank) || (ranks.length === k && rank >= ranks[k - 1]!)) continue;
          let lo = 0;
          for (let hi = ranks.length; lo < hi; ) {
            const mid = (lo + hi) >> 1;
            if (ranks[mid]! <= rank) lo = mid + 1;
            else hi = mid;
          }
          ranks.splice(lo, 0, rank);
          found.splice(lo, 0, position);
          if (ranks.length > k) {
            ranks.pop();
            found.pop();
          }
        }
        done += n;
      }
    }
    return found.map((p, i) => ({ position: p, value: metric === "dot" ? -ranks[i]! : ranks[i]! }));
  }
}
