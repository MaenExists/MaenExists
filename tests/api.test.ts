import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { dailyIndex, handleApi } from "../src/server/api.ts";
import { hashPassword, verifyPassword } from "../src/server/auth.ts";
import { extractVectors } from "../src/server/embed.ts";
import { resetCorpusCache } from "../src/server/pills.ts";
import type { AiBinding, Env } from "../src/server/types.ts";
import { createTestD1 } from "./helpers/d1.ts";

const PASSWORD = "correct horse battery staple";
const HASH = await hashPassword(PASSWORD, 1000); // low iterations: speed in tests only

/**
 * Fake embedding model: words map onto a few "concept" axes via synonyms,
 * everything else hashes into noise dims. Gives real semantic behaviour
 * ("lazy" ~ "habits") deterministically.
 */
const CONCEPTS: string[][] = [
  ["habit", "habits", "discipline", "lazy", "procrastinating", "routine", "systems", "consistency"],
  ["fear", "afraid", "scared", "courage", "brave"],
  ["money", "rich", "invest", "wealth", "broke"],
];
class FakeAI implements AiBinding {
  calls = 0;
  down = false;
  hang = false;
  async run(_model: string, input: Record<string, unknown>) {
    this.calls++;
    if (this.down) throw new Error("AI unavailable");
    if (this.hang) return new Promise(() => {}); // never resolves
    const texts = input.text as string[];
    return {
      shape: [texts.length, 16],
      data: texts.map((t) => {
        const v = new Array(16).fill(0.01);
        for (const w of t.toLowerCase().match(/[a-z]+/g) || []) {
          const c = CONCEPTS.findIndex((words) => words.includes(w));
          if (c >= 0) v[c] += 1;
          else v[3 + ([...w].reduce((h, ch) => h * 31 + ch.charCodeAt(0), 7) % 13)] += 0.3;
        }
        return v;
      }),
    };
  }
}

let env: Env & { AI: FakeAI };
let ipCounter = 0;

beforeEach(() => {
  resetCorpusCache();
  env = { DB: createTestD1(), AI: new FakeAI(), ADMIN_PASSWORD_HASH: HASH, EXPORT_TOKEN: "export-secret-token" };
});

const BASE = "https://pills.test";

function call(method: string, path: string, opts: { body?: unknown; cookie?: string; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { "cf-connecting-ip": "10.0.0.1", ...(opts.headers || {}) };
  if (method !== "GET") headers["x-requested-with"] ??= "pills";
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  return handleApi(
    new Request(BASE + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) }),
    env
  );
}

async function login(): Promise<string> {
  const res = await call("POST", "/api/auth/login", { body: { password: PASSWORD }, headers: { "cf-connecting-ip": `10.9.${ipCounter++}.1` } });
  assert.equal(res.status, 200);
  const set = res.headers.get("set-cookie")!;
  assert.match(set, /^__Host-pills_session=/);
  assert.match(set, /HttpOnly/);
  assert.match(set, /SameSite=Strict/);
  assert.match(set, /Secure/);
  return set.split(";")[0];
}

const data = async (res: Response) => (await res.json()) as any;

describe("password hashing", () => {
  it("round-trips and rejects wrong / malformed / over-cap hashes", async () => {
    assert.equal(await verifyPassword(PASSWORD, HASH), true);
    assert.equal(await verifyPassword("nope", HASH), false);
    assert.equal(await verifyPassword(PASSWORD, "sha256$abc"), false);
    assert.equal(await verifyPassword(PASSWORD, HASH.replace("$1000$", "$999999$")), false);
    assert.notEqual(await hashPassword(PASSWORD, 1000), HASH, "salted: same password, different hash");
  });
});

describe("auth", () => {
  it("login is disabled when no hash is configured (no fallbacks)", async () => {
    delete env.ADMIN_PASSWORD_HASH;
    const res = await call("POST", "/api/auth/login", { body: { password: PASSWORD } });
    assert.equal(res.status, 503);
  });

  it("rejects the wrong password, accepts the right one", async () => {
    assert.equal((await call("POST", "/api/auth/login", { body: { password: "guess" } })).status, 401);
    const cookie = await login();
    assert.equal((await data(await call("GET", "/api/auth/me", { cookie }))).owner, true);
    assert.equal((await data(await call("GET", "/api/auth/me"))).owner, false);
  });

  it("rate limits per IP — even the correct password is refused once locked", async () => {
    for (let i = 0; i < 5; i++) assert.equal((await call("POST", "/api/auth/login", { body: { password: "x" } })).status, 401);
    const res = await call("POST", "/api/auth/login", { body: { password: PASSWORD } });
    assert.equal(res.status, 429);
    assert.ok(Number(res.headers.get("retry-after")) > 0);
  });

  it("parallel bursts cannot bypass the limiter", async () => {
    const results = await Promise.all(
      Array.from({ length: 12 }, () => call("POST", "/api/auth/login", { body: { password: "x" }, headers: { "cf-connecting-ip": "6.6.6.6" } }))
    );
    const notLimited = results.filter((r) => r.status !== 429).length;
    assert.ok(notLimited <= 5, `${notLimited} attempts got through`);
  });

  it("forged / random cookies are not sessions", async () => {
    const res = await call("POST", "/api/pills", { body: { body: "x" }, cookie: "__Host-pills_session=" + "A".repeat(43) });
    assert.equal(res.status, 401);
  });

  it("logout-all revokes every session", async () => {
    const a = await login();
    const b = await login();
    assert.equal((await call("POST", "/api/auth/logout-all", { cookie: a })).status, 200);
    assert.equal((await data(await call("GET", "/api/auth/me", { cookie: b }))).owner, false);
  });

  it("blocks cross-site mutations", async () => {
    const cookie = await login();
    const noHeader = await call("POST", "/api/pills", { body: { body: "x" }, cookie, headers: { "x-requested-with": "" } });
    assert.equal(noHeader.status, 403);
    const evil = await call("POST", "/api/pills", { body: { body: "x" }, cookie, headers: { origin: "https://evil.example" } });
    assert.equal(evil.status, 403);
  });
});

describe("pills CRUD", () => {
  it("creates, reads, patches and deletes; writes need the owner", async () => {
    assert.equal((await call("POST", "/api/pills", { body: { body: "anon" } })).status, 401);
    const cookie = await login();

    const created = await call("POST", "/api/pills", {
      cookie,
      body: { body: "  Discipline beats motivation.  ", source: "Someone", tags: "Habits, #Life habits" },
    });
    assert.equal(created.status, 201);
    const { pill, embedded } = await data(created);
    assert.equal(embedded, true);
    assert.equal(pill.body, "Discipline beats motivation.");
    assert.deepEqual(pill.tags, ["habits", "life"]);

    const callsBefore = env.AI.calls;
    const patched = await data(await call("PATCH", `/api/pills/${pill.id}`, { cookie, body: { private: true } }));
    assert.equal(patched.pill.private, true);
    assert.equal(patched.pill.body, "Discipline beats motivation.", "PATCH keeps unspecified fields");
    assert.equal(env.AI.calls, callsBefore, "privacy toggle does not re-embed");

    await call("PATCH", `/api/pills/${pill.id}`, { cookie, body: { body: "Systems beat motivation." } });
    assert.equal(env.AI.calls, callsBefore + 1, "text change re-embeds");

    assert.equal((await call("DELETE", `/api/pills/${pill.id}`, { cookie })).status, 200);
    assert.equal((await call("GET", `/api/pills/${pill.id}`, { cookie })).status, 404);
  });

  it("validates input", async () => {
    const cookie = await login();
    assert.equal((await call("POST", "/api/pills", { cookie, body: { body: "   " } })).status, 400);
    assert.equal((await call("POST", "/api/pills", { cookie, body: { body: "x".repeat(2001) } })).status, 400);
    assert.equal((await call("POST", "/api/pills", { cookie, body: "nope" })).status, 400);
  });

  it("ids are never reused (AUTOINCREMENT)", async () => {
    const cookie = await login();
    const a = (await data(await call("POST", "/api/pills", { cookie, body: { body: "one" } }))).pill.id;
    await call("DELETE", `/api/pills/${a}`, { cookie });
    const b = (await data(await call("POST", "/api/pills", { cookie, body: { body: "two" } }))).pill.id;
    assert.ok(b > a);
  });

  it("paginates newest first", async () => {
    const cookie = await login();
    for (let i = 1; i <= 5; i++) await call("POST", "/api/pills", { cookie, body: { body: `pill ${i}` } });
    const page1 = await data(await call("GET", "/api/pills?limit=2"));
    assert.deepEqual(page1.pills.map((p: any) => p.body), ["pill 5", "pill 4"]);
    const page2 = await data(await call("GET", `/api/pills?limit=2&before=${page1.next}`));
    assert.deepEqual(page2.pills.map((p: any) => p.body), ["pill 3", "pill 2"]);
  });
});

describe("privacy", () => {
  it("private pills are invisible to visitors everywhere", async () => {
    const cookie = await login();
    const secret = (await data(await call("POST", "/api/pills", { cookie, body: { body: "my secret courage note", tags: ["secret"], private: true } }))).pill;
    await call("POST", "/api/pills", { cookie, body: { body: "public courage note" } });

    const anonList = await data(await call("GET", "/api/pills"));
    assert.equal(anonList.pills.length, 1);
    assert.equal((await call("GET", `/api/pills/${secret.id}`)).status, 404);
    const anonSearch = await data(await call("GET", "/api/search?q=secret courage"));
    assert.ok(anonSearch.hits.every((h: any) => h.id !== secret.id));
    assert.ok(!(await data(await call("GET", "/api/tags"))).tags.some((t: any) => t.tag === "secret"));
    assert.equal((await data(await call("GET", "/api/auth/me"))).total, 1);

    const ownerSearch = await data(await call("GET", "/api/search?q=secret courage", { cookie }));
    assert.equal(ownerSearch.hits[0].id, secret.id);
  });
});

describe("search", () => {
  async function seed() {
    const cookie = await login();
    const bodies = [
      "You fall to the level of your systems.",
      "Routine is freedom.",
      "Do the thing you are afraid of.",
      "Invest early, compounding does the rest.",
      "Read the classics slowly.",
    ];
    for (const body of bodies) await call("POST", "/api/pills", { cookie, body: { body } });
    return cookie;
  }

  it("semantic: 'feeling lazy' surfaces habit pills with zero shared words", async () => {
    await seed();
    const res = await data(await call("GET", "/api/search?q=" + encodeURIComponent("feeling lazy")));
    assert.equal(res.semantic, true);
    const top = res.hits.slice(0, 2).map((h: any) => h.pill.body);
    assert.ok(top.includes("You fall to the level of your systems."), JSON.stringify(top));
    assert.ok(top.includes("Routine is freedom."), JSON.stringify(top));
  });

  it("degrades to lexical when the model is down", async () => {
    await seed();
    env.AI.down = true;
    const res = await data(await call("GET", "/api/search?q=routine"));
    assert.equal(res.semantic, false);
    assert.equal(res.hits[0].pill.body, "Routine is freedom.");
  });

  it("a hanging model cannot stall saving or searching", async () => {
    const cookie = await seed();
    env.AI.hang = true;
    const t0 = Date.now();
    const created = await data(await call("POST", "/api/pills", { cookie, body: { body: "saved while the model hangs" } }));
    assert.equal(created.embedded, false);
    const res = await data(await call("GET", "/api/search?q=hangs"));
    assert.equal(res.semantic, false);
    assert.equal(res.hits[0].pill.body, "saved while the model hangs");
    assert.ok(Date.now() - t0 < 10_000);
  });

  it("index cache invalidates on writes (corpus_version trigger)", async () => {
    const cookie = await seed();
    await call("GET", "/api/search?q=zebra"); // warm cache
    await call("POST", "/api/pills", { cookie, body: { body: "Be a zebra among horses." } });
    const res = await data(await call("GET", "/api/search?q=zebra"));
    assert.equal(res.hits[0]?.pill.body, "Be a zebra among horses.");
  });

  it("tag-only queries skip the model", async () => {
    const cookie = await seed();
    await call("POST", "/api/pills", { cookie, body: { body: "tagged", tags: ["x"] } });
    const before = env.AI.calls;
    const res = await data(await call("GET", "/api/search?q=%23x"));
    assert.equal(res.hits.length, 1);
    assert.equal(env.AI.calls, before);
  });

  it("returns related pills by meaning", async () => {
    await seed();
    const { pills } = await data(await call("GET", "/api/pills"));
    const routine = pills.find((p: any) => p.body === "Routine is freedom.");
    const { related } = await data(await call("GET", `/api/pills/${routine.id}`));
    assert.equal(related[0].pill.body, "You fall to the level of your systems.");
  });

  it("daily pill is stable for a date", async () => {
    await seed();
    const a = await data(await call("GET", "/api/daily"));
    const b = await data(await call("GET", "/api/daily"));
    assert.equal(a.pill.id, b.pill.id);
    assert.equal(dailyIndex("2026-11-29", 7), dailyIndex("2026-11-29", 7));
  });
});

describe("import, reindex, export", () => {
  it("imports, survives an AI outage, then backfills via reindex", async () => {
    const cookie = await login();
    env.AI.down = true;
    const created = await data(await call("POST", "/api/pills", { cookie, body: { body: "saved during outage" } }));
    assert.equal(created.embedded, false, "save never fails because of embeddings");

    const pills = Array.from({ length: 30 }, (_, i) => ({ body: `imported pill ${i}`, createdAt: 1_600_000_000_000 + i }));
    const imp = await data(await call("POST", "/api/import", { cookie, body: { pills: [...pills, { body: "" }] } }));
    assert.equal(imp.imported, 30);
    assert.equal(imp.errors.length, 1);

    assert.equal((await call("POST", "/api/reindex", { cookie })).status, 503);
    env.AI.down = false;
    let remaining = Infinity;
    let rounds = 0;
    while (remaining > 0 && rounds++ < 5) remaining = (await data(await call("POST", "/api/reindex", { cookie }))).remaining;
    assert.equal(remaining, 0);
    assert.equal((await data(await call("GET", "/api/auth/me", { cookie }))).unembedded, 0);
  });

  it("export works with the bearer token or a session, nothing else", async () => {
    const cookie = await login();
    await call("POST", "/api/pills", { cookie, body: { body: "backup me", private: true } });
    assert.equal((await call("GET", "/api/export")).status, 401);
    assert.equal((await call("GET", "/api/export", { headers: { authorization: "Bearer wrong" } })).status, 401);
    const viaToken = await data(await call("GET", "/api/export", { headers: { authorization: "Bearer export-secret-token" } }));
    assert.equal(viaToken.format, "maenexists-pills/v1");
    assert.equal(viaToken.pills[0].body, "backup me", "export includes private pills");
    assert.equal(viaToken.pills[0].embedding, undefined, "no vectors in backups (re-derivable)");
    assert.equal((await call("GET", "/api/export", { cookie })).status, 200);
  });
});

describe("embedding response shapes", () => {
  it("handles every Workers AI output shape", () => {
    assert.deepEqual(extractVectors({ data: [[1, 2]] }), [[1, 2]]);
    assert.deepEqual(extractVectors({ response: [[3]] }), [[3]]);
    assert.deepEqual(extractVectors({ data: [{ embedding: [4] }] }), [[4]]);
    assert.equal(extractVectors({ nope: 1 }), null);
  });
});

describe("search spell-correction", () => {
  async function seed() {
    const cookie = await login();
    for (const body of ["Routine is freedom.", "Do the thing you are afraid of.", "The lady was brave."]) {
      await call("POST", "/api/pills", { cookie, body: { body } });
    }
    return cookie;
  }
  const search = async (q: string, cookie?: string) =>
    data(await call("GET", "/api/search?q=" + encodeURIComponent(q), { cookie }));

  it("a typo is corrected when the corrected query lands closer to a pill", async () => {
    await seed();
    const calls = env.AI.calls;
    const res = await search("routinne");
    assert.deepEqual(res.corrected, { query: "routine", corrections: [{ from: "routinne", to: "routine" }] });
    assert.equal(res.hits[0].pill.body, "Routine is freedom.");
    assert.equal(env.AI.calls - calls, 1, "both queries go in ONE model call");
  });

  it("a real word that just isn't in the corpus is not forced into a neighbour ('lazy' ≠ 'lady')", async () => {
    await seed();
    const res = await search("lazy");
    assert.equal(res.corrected, null);
    assert.equal(res.hits[0].pill.body, "Routine is freedom.");
  });

  it("no correction without the model: can't verify it, so keep what was typed", async () => {
    await seed();
    env.AI.down = true;
    const res = await search("rouitne"); // not "routinne": the query LRU is per-module and would answer
    assert.equal(res.semantic, false);
    assert.equal(res.corrected, null);
  });

  it("private pills never feed suggestions to visitors", async () => {
    const cookie = await seed();
    await call("POST", "/api/pills", { cookie, body: { body: "Xylophonic secrets.", private: true } });
    assert.equal((await search("xylophonik")).corrected, null);
    assert.equal((await search("xylophonik", cookie)).corrected?.query, "xylophonic");
  });
});

describe("search spell-correction opt-out", () => {
  it("raw=1 searches exactly what was typed", async () => {
    const cookie = await login();
    await call("POST", "/api/pills", { cookie, body: { body: "Routine is freedom." } });
    const res = await data(await call("GET", "/api/search?raw=1&q=" + encodeURIComponent("routinee")));
    assert.equal(res.corrected, null);
  });
});
