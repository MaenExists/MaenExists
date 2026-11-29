/**
 * Embeddings via Workers AI.
 *
 * Embeddings are an enhancement, never a dependency: if AI is unavailable
 * (local dev without login, quota, outage) we return null, the pill is saved
 * anyway, and /api/reindex backfills it later. Lexical search keeps working.
 */

import type { AiBinding, Env } from "./types.ts";

// bge-m3: multilingual, 1024 dims, handles short and long text well.
export const DEFAULT_EMBED_MODEL = "@cf/baai/bge-m3";

export const modelOf = (env: Env) => env.EMBED_MODEL || DEFAULT_EMBED_MODEL;

/**
 * Absolute raw-cosine floor per model, measured on real data. For bge-m3,
 * queries with no relevant pill top out ≈ 0.34; true matches start ≈ 0.48.
 * Unknown models get no floor (z-gating still applies).
 */
export const DENSE_FLOORS: Record<string, number> = { "@cf/baai/bge-m3": 0.42 };

/** The text we embed for a pill: body plus its context. */
export function embeddingText(p: { body: string; source?: string; tags?: string[] }): string {
  let t = p.body;
  if (p.source) t += `\n— ${p.source}`;
  if (p.tags && p.tags.length) t += `\n${p.tags.map((x) => `#${x}`).join(" ")}`;
  return t;
}

/**
 * Workers AI embedding models don't agree on an output shape. Seen in the wild:
 *   { data: number[][] }                         (bge family)
 *   { response: number[][] }                     (newer schema)
 *   { data: [{ embedding: number[] }, ...] }     (OpenAI-style, embeddinggemma)
 */
export function extractVectors(res: unknown): number[][] | null {
  if (!res || typeof res !== "object") return null;
  const r = res as Record<string, unknown>;
  for (const key of ["data", "response"]) {
    const v = r[key];
    if (!Array.isArray(v) || v.length === 0) continue;
    if (Array.isArray(v[0])) return v as number[][];
    if (v[0] && typeof v[0] === "object" && Array.isArray((v[0] as { embedding?: unknown }).embedding)) {
      return (v as { embedding: number[] }[]).map((x) => x.embedding);
    }
  }
  return null;
}

// A stalled model must never stall a save or a search: embeddings are optional.
export const EMBED_TIMEOUT_MS = { one: 4000, batch: 15000 };

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`embedding timed out after ${ms}ms`)), ms))),
  ]).finally(() => clearTimeout(timer));
}

export async function embedMany(env: Env, texts: string[], timeoutMs = EMBED_TIMEOUT_MS.batch): Promise<number[][] | null> {
  const ai: AiBinding | undefined = env.AI;
  if (!ai || texts.length === 0) return null;
  try {
    const vecs = extractVectors(await withTimeout(ai.run(modelOf(env), { text: texts }), timeoutMs));
    return vecs && vecs.length === texts.length ? vecs : null;
  } catch (err) {
    console.warn("embedding failed:", (err as Error)?.message);
    return null;
  }
}

export async function embedOne(env: Env, text: string): Promise<number[] | null> {
  return (await embedMany(env, [text], EMBED_TIMEOUT_MS.one))?.[0] ?? null;
}

// Per-isolate LRU for query embeddings: search-as-you-type re-sends the same
// prefixes constantly (backspace, retyping) — no need to pay the model each time.
const queryCache = new Map<string, number[]>();
const QUERY_CACHE_MAX = 256;

const cacheKey = (env: Env, q: string) => `${modelOf(env)}\u0000${q.trim().toLowerCase()}`;

function remember(key: string, v: number[]) {
  queryCache.delete(key);
  queryCache.set(key, v); // (re)insert = most recent
  if (queryCache.size > QUERY_CACHE_MAX) queryCache.delete(queryCache.keys().next().value!);
}

/**
 * Embed several queries; cached ones are free, the rest go in ONE model call
 * (spell-correction embeds the typed and the corrected query side by side).
 * Returns one entry per text, null where embedding failed.
 */
export async function embedQueries(env: Env, texts: string[]): Promise<(number[] | null)[]> {
  const keys = texts.map((t) => cacheKey(env, t));
  const out: (number[] | null)[] = keys.map((k) => queryCache.get(k) ?? null);
  const missing = [...new Set(keys.filter((_, i) => !out[i]))];
  if (missing.length) {
    const vecs = await embedMany(env, missing.map((k) => texts[keys.indexOf(k)]), EMBED_TIMEOUT_MS.one);
    if (vecs) missing.forEach((k, i) => remember(k, vecs[i]));
  }
  return keys.map((k) => {
    const v = queryCache.get(k) ?? null;
    if (v) remember(k, v);
    return v;
  });
}

export async function embedQuery(env: Env, q: string): Promise<number[] | null> {
  return (await embedQueries(env, [q]))[0];
}
