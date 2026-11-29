/**
 * /api/* router. Runtime-agnostic (Request -> Response), used by the Cloudflare
 * Pages Function and directly by the test suite.
 *
 * Public:   GET  /api/pills, /api/pills/:id, /api/search, /api/daily, /api/tags, /api/auth/me
 * Owner:    POST /api/pills, PATCH|DELETE /api/pills/:id, POST /api/import, POST /api/reindex,
 *           POST /api/auth/logout-all
 * Owner or EXPORT_TOKEN: GET /api/export
 */

import {
  clearAttempts,
  clearCookie,
  clientIp,
  cookieName,
  createSession,
  destroyAllSessions,
  destroySession,
  isConfigured,
  readCookie,
  registerAttempt,
  sessionCookie,
  sha256Hex,
  timingSafeEqual,
  validateSession,
  verifyPassword,
} from "./auth.ts";
import { DENSE_FLOORS, embedMany, embedOne, embedQueries, embeddingText, modelOf } from "./embed.ts";
import {
  countPills,
  createPill,
  deletePill,
  exportAll,
  getPill,
  listPills,
  loadCorpus,
  pillsMissingEmbeddings,
  setEmbedding,
  updatePill,
  validatePill,
} from "./pills.ts";
import type { Env, Pill } from "./types.ts";

const MAX_IMPORT = 500;
// Corrected query must beat the typed one by this much raw cosine to be used.
const SPELL_MARGIN = 0.02;
const REINDEX_BATCH = 25;

function json(data: unknown, status = 200, headers: HeadersInit = {}): Response {
  const h = new Headers(headers);
  h.set("content-type", "application/json; charset=utf-8");
  // Responses differ by auth state and contain private data for the owner: never cache.
  h.set("cache-control", "no-store");
  return new Response(JSON.stringify(data), { status, headers: h });
}

const err = (status: number, error: string, headers?: HeadersInit) => json({ error }, status, headers);

async function readJson(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    return undefined;
  }
}

/**
 * CSRF: the session cookie is SameSite=Strict already; additionally every
 * mutation must carry a custom header (impossible cross-origin without a CORS
 * preflight we never grant) and, if the browser sent an Origin, it must match.
 */
function csrfOk(req: Request, url: URL): boolean {
  if (req.headers.get("x-requested-with") !== "pills") return false;
  const origin = req.headers.get("origin");
  return !origin || origin === url.origin;
}

/** Deterministic "pill of the day": same pill all day, everywhere. FNV-1a over the UTC date. */
export function dailyIndex(date: string, n: number): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < date.length; i++) {
    h ^= date.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % n;
}

export async function handleApi(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "");
  const method = req.method.toUpperCase();
  const secure = url.protocol === "https:";
  const db = env.DB;
  if (!db) return err(500, "D1 binding `DB` is missing. See README > Setup.");

  if (method !== "GET" && method !== "HEAD" && !csrfOk(req, url)) {
    return err(403, "Cross-site request blocked.");
  }

  const token = readCookie(req, cookieName(secure));
  const owner = await validateSession(db, token);
  const visible = (p: Pill | undefined) => !!p && (owner || !p.private);
  const requireOwner = () => (owner ? null : err(401, "Log in first."));

  try {
    // ---------------------------------------------------------------- auth
    if (path === "/api/auth/login" && method === "POST") {
      if (!isConfigured(env)) return err(503, "Login is disabled: ADMIN_PASSWORD_HASH is not configured.");
      const ip = clientIp(req);
      const wait = await registerAttempt(db, ip);
      if (wait > 0) return err(429, `Too many attempts. Try again in ${Math.ceil(wait / 60)} min.`, { "retry-after": String(wait) });
      const body = (await readJson(req)) as { password?: unknown } | undefined;
      const password = typeof body?.password === "string" ? body.password : "";
      if (!password || password.length > 1024 || !(await verifyPassword(password, env.ADMIN_PASSWORD_HASH!))) {
        return err(401, "Wrong password.");
      }
      await clearAttempts(db, ip);
      const t = await createSession(db, req.headers.get("user-agent") || "");
      return json({ ok: true }, 200, { "set-cookie": sessionCookie(t, secure) });
    }

    if (path === "/api/auth/logout" && method === "POST") {
      await destroySession(db, token);
      return json({ ok: true }, 200, { "set-cookie": clearCookie(secure) });
    }

    if (path === "/api/auth/logout-all" && method === "POST") {
      const denied = requireOwner();
      if (denied) return denied;
      await destroyAllSessions(db);
      return json({ ok: true }, 200, { "set-cookie": clearCookie(secure) });
    }

    if (path === "/api/auth/me" && method === "GET") {
      const counts = await countPills(db, owner, modelOf(env));
      return json({ owner, total: counts.total, unembedded: owner ? counts.unembedded : undefined });
    }

    // --------------------------------------------------------------- read
    if (path === "/api/pills" && method === "GET") {
      const before = Number(url.searchParams.get("before")) || undefined;
      const limit = Number(url.searchParams.get("limit")) || 50;
      const pills = await listPills(db, { includePrivate: owner, before, limit });
      return json({ pills, next: pills.length === Math.min(limit, 200) ? pills[pills.length - 1].id : null });
    }

    if (path === "/api/search" && method === "GET") {
      const q = (url.searchParams.get("q") || "").slice(0, 300);
      const limit = Math.min(Number(url.searchParams.get("limit")) || 20, 50);
      if (!q.trim()) return json({ hits: [] });
      const corpus = await loadCorpus(db);
      // Pure tag / phrase queries are exact by intent; skip the model call.
      const needsVector = /[\p{L}\p{N}]/u.test(q.replace(/"[^"]*"/g, "").replace(/#[\p{L}\p{N}_-]+/gu, ""));
      const filter = (d: { id: number }) => visible(corpus.byId.get(d.id));

      // Spell-correction. A word the corpus doesn't know may be a typo
      // ("consistancy") or a real word that just isn't in any pill ("lazy" —
      // one edit from "lady"). Text alone can't tell them apart, so embed both
      // in one call and keep whichever lands closer to an actual pill.
      // raw=1: the user clicked "search exactly what I typed".
      const raw = url.searchParams.get("raw") === "1";
      const suggestion = needsVector && !raw ? corpus.index.suggest(q, filter) : null;
      let effective = q;
      let corrected: typeof suggestion = null;
      let queryVector: number[] | null = null;
      if (needsVector) {
        const [orig, fixed] = await embedQueries(env, suggestion ? [q, suggestion.query] : [q]);
        queryVector = orig;
        // Need BOTH vectors to judge: with only the corrected one cached (model
        // down), we'd "correct" every unknown word unchallenged.
        if (suggestion && orig && fixed) {
          if (corpus.index.topCosine(fixed, filter) > corpus.index.topCosine(orig, filter) + SPELL_MARGIN) {
            queryVector = fixed;
            effective = suggestion.query;
            corrected = suggestion;
          }
        }
      }
      const hits = corpus.index.search(effective, {
        limit,
        queryVector,
        denseFloor: DENSE_FLOORS[modelOf(env)],
        filter,
      });
      return json({
        semantic: Boolean(queryVector),
        corrected,
        hits: hits.map((h) => ({ ...h, pill: corpus.byId.get(h.id) })),
      });
    }

    if (path === "/api/daily" && method === "GET") {
      const corpus = await loadCorpus(db);
      const pool = [...corpus.byId.values()].filter(visible);
      if (pool.length === 0) return json({ pill: null });
      const today = new Date().toISOString().slice(0, 10);
      return json({ date: today, pill: pool[dailyIndex(today, pool.length)] });
    }

    if (path === "/api/tags" && method === "GET") {
      const corpus = await loadCorpus(db);
      const counts = new Map<string, number>();
      for (const p of corpus.byId.values()) if (visible(p)) for (const t of p.tags) counts.set(t, (counts.get(t) || 0) + 1);
      return json({ tags: [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([tag, count]) => ({ tag, count })) });
    }

    const idMatch = path.match(/^\/api\/pills\/(\d+)$/);
    if (idMatch && method === "GET") {
      const id = Number(idMatch[1]);
      const corpus = await loadCorpus(db);
      const pill = corpus.byId.get(id);
      if (!visible(pill)) return err(404, "No such pill.");
      const related = corpus.index
        .related(id, 3, (d) => visible(corpus.byId.get(d.id)))
        .map((r) => ({ ...r, pill: corpus.byId.get(r.id) }));
      return json({ pill, related });
    }

    if (path === "/api/export" && method === "GET") {
      let allowed = owner;
      const auth = req.headers.get("authorization") || "";
      if (!allowed && env.EXPORT_TOKEN && auth.startsWith("Bearer ")) {
        // Compare digests so the comparison is constant-time and length-independent.
        const [a, b] = await Promise.all([sha256Hex(auth.slice(7).trim()), sha256Hex(env.EXPORT_TOKEN)]);
        allowed = timingSafeEqual(new TextEncoder().encode(a), new TextEncoder().encode(b));
      }
      if (!allowed) return err(401, "Unauthorized.");
      return json({ format: "maenexists-pills/v1", exportedAt: new Date().toISOString(), pills: await exportAll(db) });
    }

    // -------------------------------------------------------------- write
    if (path === "/api/pills" && method === "POST") {
      const denied = requireOwner();
      if (denied) return denied;
      const v = validatePill(await readJson(req));
      if (!v.ok) return err(400, v.error);
      const vector = await embedOne(env, embeddingText(v.value));
      const id = await createPill(db, v.value, vector, modelOf(env));
      return json({ pill: await getPill(db, id), embedded: Boolean(vector) }, 201);
    }

    if (idMatch && method === "PATCH") {
      const denied = requireOwner();
      if (denied) return denied;
      const id = Number(idMatch[1]);
      const existing = await getPill(db, id);
      if (!existing) return err(404, "No such pill.");
      const input = (await readJson(req)) as Record<string, unknown> | undefined;
      // PATCH semantics: unspecified fields keep their current value.
      const v = validatePill({ ...existing, ...(input || {}) });
      if (!v.ok) return err(400, v.error);
      const textChanged =
        v.value.body !== existing.body || v.value.source !== existing.source || v.value.tags.join() !== existing.tags.join();
      const vector = textChanged ? await embedOne(env, embeddingText(v.value)) : undefined;
      await updatePill(db, id, v.value, vector, modelOf(env));
      return json({ pill: await getPill(db, id) });
    }

    if (idMatch && method === "DELETE") {
      const denied = requireOwner();
      if (denied) return denied;
      if (!(await deletePill(db, Number(idMatch[1])))) return err(404, "No such pill.");
      return json({ ok: true });
    }

    if (path === "/api/import" && method === "POST") {
      const denied = requireOwner();
      if (denied) return denied;
      const body = (await readJson(req)) as { pills?: unknown } | undefined;
      const items = Array.isArray(body?.pills) ? body!.pills : null;
      if (!items) return err(400, "Expected { pills: [...] }.");
      if (items.length > MAX_IMPORT) return err(400, `Import at most ${MAX_IMPORT} pills per request.`);
      const valid: (Parameters<typeof createPill>[1])[] = [];
      const errors: { index: number; error: string }[] = [];
      items.forEach((raw, index) => {
        const v = validatePill(raw);
        if (!v.ok) return errors.push({ index, error: v.error });
        const createdAt = Number((raw as { createdAt?: unknown }).createdAt);
        valid.push({ ...v.value, createdAt: Number.isFinite(createdAt) && createdAt > 0 ? createdAt : undefined });
      });
      // Inserted without vectors; the client drives /api/reindex to backfill in small batches
      // (keeps every request well inside Worker CPU/subrequest limits).
      for (const p of valid) await createPill(db, p, null, null);
      return json({ imported: valid.length, errors });
    }

    if (path === "/api/reindex" && method === "POST") {
      const denied = requireOwner();
      if (denied) return denied;
      const model = modelOf(env);
      const batch = await pillsMissingEmbeddings(db, model, REINDEX_BATCH);
      if (batch.length === 0) return json({ embedded: 0, remaining: 0 });
      const vectors = await embedMany(env, batch.map(embeddingText));
      if (!vectors) return err(503, "Embedding model unavailable. Lexical search still works; try again later.");
      for (let i = 0; i < batch.length; i++) await setEmbedding(db, batch[i].id, vectors[i], model);
      const { unembedded } = await countPills(db, true, model);
      return json({ embedded: batch.length, remaining: unembedded });
    }

    return err(404, `Not found: ${method} ${path}`);
  } catch (e) {
    console.error("api error", e);
    return err(500, "Something broke on the server.");
  }
}
