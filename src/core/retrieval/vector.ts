/**
 * Dense vector utilities.
 *
 * Embeddings are stored as int8 (symmetric linear quantization). Key fact:
 *
 *   cos(a, b) = Σ a_i b_i / (|a| |b|)
 *
 * is invariant to scaling either vector, so the per-vector quantization scale
 * cancels out completely. We only store the int8 bytes: 1024-dim bge-m3 ->
 * 1 KB per pill instead of 4 KB float32, with cosine error ~1e-3 (negligible
 * for ranking). A lifetime corpus (~15k pills) fits in ~15 MB of isolate RAM.
 */

export type Vec = ArrayLike<number>;

/** Quantize any float vector to int8 in [-127, 127]. */
export function quantize(v: Vec): Int8Array {
  let maxAbs = 0;
  for (let i = 0; i < v.length; i++) maxAbs = Math.max(maxAbs, Math.abs(v[i]));
  const out = new Int8Array(v.length);
  if (maxAbs === 0) return out;
  const k = 127 / maxAbs;
  for (let i = 0; i < v.length; i++) out[i] = Math.round(v[i] * k);
  return out;
}

export function norm(v: Vec): number {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  return Math.sqrt(s);
}

export function dot(a: Vec, b: Vec): number {
  const n = Math.min(a.length, b.length);
  let s = 0;
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s;
}

/** Cosine similarity with precomputed norms (hot loop: avoid recomputing). */
export function cosineWithNorms(a: Vec, an: number, b: Vec, bn: number): number {
  if (an === 0 || bn === 0 || a.length !== b.length) return 0;
  return dot(a, b) / (an * bn);
}

export function cosine(a: Vec, b: Vec): number {
  return cosineWithNorms(a, norm(a), b, norm(b));
}

/** Serialize int8 vector to bytes for a D1 BLOB column. */
export function toBytes(q: Int8Array): Uint8Array {
  return new Uint8Array(q.buffer.slice(q.byteOffset, q.byteOffset + q.byteLength));
}

/** D1 returns BLOBs as number[] (or ArrayBuffer / Uint8Array depending on runtime). Accept all. */
export function fromBytes(blob: unknown): Int8Array | null {
  if (blob == null) return null;
  if (blob instanceof Int8Array) return blob;
  if (blob instanceof ArrayBuffer) return new Int8Array(blob.slice(0));
  if (ArrayBuffer.isView(blob)) {
    const view = blob as ArrayBufferView;
    return new Int8Array(view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength));
  }
  if (Array.isArray(blob)) return Int8Array.from(blob, (b) => (b > 127 ? b - 256 : b));
  return null;
}

/** Mean and (population) standard deviation in a single pass (Welford). */
export function meanStd(xs: number[]): { mean: number; std: number } {
  let mean = 0;
  let m2 = 0;
  for (let i = 0; i < xs.length; i++) {
    const d = xs[i] - mean;
    mean += d / (i + 1);
    m2 += d * (xs[i] - mean);
  }
  return { mean, std: xs.length > 0 ? Math.sqrt(m2 / xs.length) : 0 };
}
