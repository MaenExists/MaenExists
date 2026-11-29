/**
 * Pill repository (D1) + the per-isolate search index cache.
 */

import { PillIndex, normalizeTag, type IndexDoc } from "../core/retrieval/engine.ts";
import { fromBytes, quantize, toBytes } from "../core/retrieval/vector.ts";
import type { D1Database, Pill } from "./types.ts";

export const LIMITS = { body: 2000, source: 200, tags: 8, tag: 32 } as const;

interface PillRow {
  id: number;
  body: string;
  source: string;
  tags: string;
  is_private: number;
  created_at: number;
  updated_at: number;
  embedding?: unknown;
}

const COLS = "id, body, source, tags, is_private, created_at, updated_at";

export function rowToPill(r: PillRow): Pill {
  let tags: string[] = [];
  try {
    const parsed = JSON.parse(r.tags);
    if (Array.isArray(parsed)) tags = parsed.filter((t) => typeof t === "string");
  } catch {
    /* corrupt tags column: treat as untagged rather than failing the whole list */
  }
  return {
    id: r.id,
    body: r.body,
    source: r.source,
    tags,
    private: r.is_private === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export interface PillInput {
  body: string;
  source?: string;
  tags?: string[] | string;
  private?: boolean;
}

export type Validated = { ok: true; value: Required<Omit<PillInput, "tags">> & { tags: string[] } } | { ok: false; error: string };

/** Validate + normalize user input. Tags accept an array or "a, b #c" string. */
export function validatePill(input: unknown): Validated {
  if (!input || typeof input !== "object") return { ok: false, error: "Expected a JSON object." };
  const i = input as Record<string, unknown>;
  const body = typeof i.body === "string" ? i.body.trim() : "";
  if (!body) return { ok: false, error: "A pill needs a body." };
  if (body.length > LIMITS.body) return { ok: false, error: `Keep pills under ${LIMITS.body} characters. That's the point.` };
  const source = typeof i.source === "string" ? i.source.trim().slice(0, LIMITS.source) : "";
  const rawTags = Array.isArray(i.tags) ? i.tags : typeof i.tags === "string" ? i.tags.split(/[,\s]+/) : [];
  const tags = [...new Set(rawTags.filter((t): t is string => typeof t === "string").map(normalizeTag).filter(Boolean))]
    .map((t) => t.slice(0, LIMITS.tag))
    .slice(0, LIMITS.tags);
  return { ok: true, value: { body, source, tags, private: i.private === true } };
}

export async function listPills(
  db: D1Database,
  opts: { includePrivate: boolean; before?: number; limit?: number }
): Promise<Pill[]> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const where: string[] = [];
  const args: unknown[] = [];
  if (!opts.includePrivate) where.push("is_private = 0");
  if (opts.before) {
    where.push("id < ?");
    args.push(opts.before);
  }
  const sql = `SELECT ${COLS} FROM pills ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY id DESC LIMIT ?`;
  const { results } = await db.prepare(sql).bind(...args, limit).all<PillRow>();
  return results.map(rowToPill);
}

export async function getPill(db: D1Database, id: number): Promise<Pill | null> {
  const row = await db.prepare(`SELECT ${COLS} FROM pills WHERE id = ?`).bind(id).first<PillRow>();
  return row ? rowToPill(row) : null;
}

/** total visible pills, and how many still need (re-)embedding with `model`. */
export async function countPills(db: D1Database, includePrivate: boolean, model: string) {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN embedding IS NULL OR embed_model IS NOT ? THEN 1 ELSE 0 END) AS unembedded
       FROM pills ${includePrivate ? "" : "WHERE is_private = 0"}`
    )
    .bind(model)
    .first<{ total: number; unembedded: number | null }>();
  return { total: row?.total ?? 0, unembedded: row?.unembedded ?? 0 };
}

export async function createPill(
  db: D1Database,
  p: { body: string; source: string; tags: string[]; private: boolean; createdAt?: number },
  vector: number[] | null,
  model: string | null
): Promise<number> {
  const now = Date.now();
  const created = p.createdAt ?? now;
  const res = await db
    .prepare(
      "INSERT INTO pills (body, source, tags, is_private, embedding, embed_model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .bind(p.body, p.source, JSON.stringify(p.tags), p.private ? 1 : 0, vector ? toBytes(quantize(vector)) : null, vector ? model : null, created, now)
    .run();
  return Number(res.meta.last_row_id);
}

export async function updatePill(
  db: D1Database,
  id: number,
  p: { body: string; source: string; tags: string[]; private: boolean },
  vector: number[] | null | undefined,
  model: string | null
): Promise<boolean> {
  // vector === undefined -> text unchanged, keep embedding; null -> clear (will be reindexed).
  const sets = ["body = ?", "source = ?", "tags = ?", "is_private = ?", "updated_at = ?"];
  const args: unknown[] = [p.body, p.source, JSON.stringify(p.tags), p.private ? 1 : 0, Date.now()];
  if (vector !== undefined) {
    sets.push("embedding = ?", "embed_model = ?");
    args.push(vector ? toBytes(quantize(vector)) : null, vector ? model : null);
  }
  const res = await db.prepare(`UPDATE pills SET ${sets.join(", ")} WHERE id = ?`).bind(...args, id).run();
  return (res.meta.changes ?? 0) > 0;
}

export async function deletePill(db: D1Database, id: number): Promise<boolean> {
  const res = await db.prepare("DELETE FROM pills WHERE id = ?").bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}

export async function pillsMissingEmbeddings(db: D1Database, model: string, limit: number) {
  const { results } = await db
    .prepare(`SELECT ${COLS} FROM pills WHERE embedding IS NULL OR embed_model IS NOT ? ORDER BY id LIMIT ?`)
    .bind(model, limit)
    .all<PillRow>();
  return results.map(rowToPill);
}

export async function setEmbedding(db: D1Database, id: number, vector: number[], model: string) {
  // Deliberately does not touch updated_at: re-embedding is not an edit.
  await db.prepare("UPDATE pills SET embedding = ?, embed_model = ? WHERE id = ?").bind(toBytes(quantize(vector)), model, id).run();
}

export async function exportAll(db: D1Database): Promise<Pill[]> {
  const { results } = await db.prepare(`SELECT ${COLS} FROM pills ORDER BY id`).all<PillRow>();
  return results.map(rowToPill);
}

// ---------------------------------------------------------------------------
// Search index cache
// ---------------------------------------------------------------------------

export interface LoadedCorpus {
  version: string;
  index: PillIndex;
  byId: Map<number, Pill>;
}

let cache: LoadedCorpus | null = null;

/**
 * Returns the in-memory index, rebuilding only when corpus_version changed.
 * Cost when warm: one single-row read. Cold: one full scan (~1 KB/pill).
 */
export async function loadCorpus(db: D1Database): Promise<LoadedCorpus> {
  const v = await db.prepare("SELECT value FROM meta WHERE key = 'corpus_version'").first<{ value: string }>();
  const version = String(v?.value ?? "0");
  if (cache && cache.version === version) return cache;

  const { results } = await db.prepare(`SELECT ${COLS}, embedding FROM pills ORDER BY id`).all<PillRow>();
  const byId = new Map<number, Pill>();
  const docs: IndexDoc[] = results.map((r) => {
    const p = rowToPill(r);
    byId.set(p.id, p);
    return { id: p.id, body: p.body, source: p.source, tags: p.tags, vector: fromBytes(r.embedding) };
  });
  cache = { version, index: new PillIndex(docs), byId };
  return cache;
}

/** Test hook. */
export function resetCorpusCache() {
  cache = null;
}
