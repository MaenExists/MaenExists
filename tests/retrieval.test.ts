import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PillIndex, parseQuery, type IndexDoc } from "../src/core/retrieval/engine.ts";
import { analyze, diceSimilarity, stem, trigrams } from "../src/core/retrieval/text.ts";
import { cosine, fromBytes, meanStd, quantize, toBytes } from "../src/core/retrieval/vector.ts";

describe("text pipeline", () => {
  it("implements Porter stemming on the canonical examples", () => {
    const cases: [string, string][] = [
      ["caresses", "caress"], ["ponies", "poni"], ["running", "run"], ["hopping", "hop"],
      ["agreed", "agre"], ["relational", "relat"], ["happiness", "happi"], ["generalization", "gener"],
      ["controlling", "control"], ["disciplined", "disciplin"], ["discipline", "disciplin"],
    ];
    for (const [w, s] of cases) assert.equal(stem(w), s, w);
  });

  it("folds diacritics, contractions and keeps negations", () => {
    assert.deepEqual(analyze("Café isn't NOT the answer"), ["cafe", "isnt", "not", "answer"]);
  });

  it("keeps non-latin scripts intact (vowel signs are not diacritics)", () => {
    assert.deepEqual(analyze("ज्ञान शक्ति"), ["ज्ञान", "शक्ति"]);
    assert.deepEqual(analyze("മലയാളം വാക്ക്"), ["മലയാളം", "വാക്ക്"]);
  });

  it("Dice similarity behaves", () => {
    assert.equal(diceSimilarity(trigrams("stoic"), trigrams("stoic")), 1);
    assert.ok(diceSimilarity(trigrams("disciplin"), trigrams("dicsiplin")) > 0.5);
    assert.ok(diceSimilarity(trigrams("stoic"), trigrams("banana")) < 0.2);
  });
});

describe("vector math", () => {
  it("int8 quantization preserves cosine to ~1e-3", () => {
    let seed = 42;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31) * 2 - 1;
    for (let t = 0; t < 20; t++) {
      const a = Array.from({ length: 1024 }, rnd);
      const b = Array.from({ length: 1024 }, rnd).map((x, i) => x + a[i] * 0.7);
      const exact = cosine(a, b);
      const approx = cosine(quantize(a), quantize(b));
      assert.ok(Math.abs(exact - approx) < 2e-3, `${exact} vs ${approx}`);
    }
  });

  it("round-trips through bytes in every shape D1 may return", () => {
    const q = quantize([0.5, -1, 0.25, 0]);
    const bytes = toBytes(q);
    assert.deepEqual([...fromBytes(bytes)!], [...q]);
    assert.deepEqual([...fromBytes(bytes.buffer)!], [...q]);
    assert.deepEqual([...fromBytes([...bytes])!], [...q]); // number[] of unsigned bytes
    assert.equal(fromBytes(null), null);
  });

  it("Welford mean/std", () => {
    const { mean, std } = meanStd([2, 4, 4, 4, 5, 5, 7, 9]);
    assert.equal(mean, 5);
    assert.equal(std, 2);
  });
});

// --- Fixtures ----------------------------------------------------------------

/**
 * Tiny "concept space" so dense tests are deterministic. Dimensions:
 * 0 discipline/habit, 1 fear/courage, 2 time/mortality, 3 money, 4 learning, 5..15 noise.
 */
const concept = (main: number, strength = 1, seed = main) => {
  const v = new Array(16).fill(0).map((_, i) => Math.sin(seed * 31 + i * 7) * 0.15);
  v[main] += strength;
  return quantize(v);
};

const PILLS: (Omit<IndexDoc, "vector"> & { c: number })[] = [
  { id: 1, body: "Discipline is choosing between what you want now and what you want most.", source: "Abraham Lincoln", tags: ["discipline"], c: 0 },
  { id: 2, body: "You do not rise to the level of your goals. You fall to the level of your systems.", source: "James Clear", tags: ["habits"], c: 0 },
  { id: 3, body: "The cave you fear to enter holds the treasure you seek.", source: "Joseph Campbell", tags: ["courage"], c: 1 },
  { id: 4, body: "Memento mori: you could leave life right now.", source: "Marcus Aurelius", tags: ["stoic", "time"], c: 2 },
  { id: 5, body: "Compound interest is the eighth wonder of the world.", source: "", tags: ["money"], c: 3 },
  { id: 6, body: "The best way to learn something is to teach it to someone else.", source: "Feynman", tags: ["learning"], c: 4 },
  { id: 7, body: "Small daily improvements are the key to staggering long-term results.", source: "", tags: ["habits"], c: 0 },
  { id: 8, body: "Waste no more time arguing what a good man should be. Be one.", source: "Marcus Aurelius", tags: ["stoic"], c: 2 },
  { id: 9, body: "Rent is the price of flexibility; owning is the price of commitment.", source: "", tags: ["money"], c: 3 },
  { id: 10, body: "Read less, reread more.", source: "", tags: ["learning"], c: 4 },
  { id: 11, body: "Courage is not the absence of fear but action in spite of it.", source: "", tags: ["courage", "private-thing"], c: 1 },
  { id: 12, body: "Time is the only non-renewable resource.", source: "", tags: ["time"], c: 2 },
  { id: 13, body: "If you can't explain it simply, you don't understand it well enough.", source: "", tags: ["learning"], c: 4 },
  { id: 14, body: "Spend on experiences, not things.", source: "", tags: ["money"], c: 3 },
];

const build = (withVectors = true) =>
  new PillIndex(PILLS.map(({ c, ...p }) => ({ ...p, vector: withVectors ? concept(c, 1, p.id) : null })));

describe("query parsing", () => {
  it("extracts tags, phrases, and mid-word prefix", () => {
    const pq = parseQuery('#Stoic "be one" good ma');
    assert.deepEqual(pq.tags, ["stoic"]);
    assert.deepEqual(pq.phrases, ["be one"]);
    assert.equal(pq.prefix, "ma");
    assert.equal(parseQuery("good man ").prefix, null);
    assert.equal(parseQuery("fear the").prefix, null, "stopword never becomes a prefix");
  });
});

describe("lexical retrieval", () => {
  const idx = build(false);
  const ids = (q: string, o = {}) => idx.search(q, o).map((h) => h.id);

  it("finds exact words, ranking the most specific doc first", () => {
    assert.equal(ids("discipline")[0], 1);
  });

  it("stemming: 'systems' finds 'system', 'learned' finds 'learn'", () => {
    assert.ok(ids("system")[0] === 2);
    assert.ok(ids("learned").includes(6));
  });

  it("tolerates typos via trigram fuzzy expansion", () => {
    assert.equal(ids("dicsipline")[0], 1);
    assert.equal(ids("compund interst")[0], 5);
  });

  it("search-as-you-type: prefixes of the last word match", () => {
    assert.ok(ids("treas").includes(3));
    assert.ok(ids("aure").includes(4), "matches source field");
  });

  it("source and tags are searchable", () => {
    assert.deepEqual(new Set(ids("marcus aurelius ")), new Set([4, 8]));
  });

  it("#tag filters, alone or with text", () => {
    assert.deepEqual(new Set(ids("#stoic")), new Set([4, 8]));
    assert.deepEqual(ids("#stoic time "), [4].concat(ids("#stoic time ").filter((x) => x !== 4)));
    assert.ok(ids("#money time ").every((id) => [5, 9, 14].includes(id)));
  });

  it("quoted phrases are hard constraints", () => {
    assert.deepEqual(ids('"be one"'), [8]);
    assert.deepEqual(ids('"one be"'), []);
  });

  it("respects visibility filter", () => {
    assert.ok(!ids("courage fear ", { filter: (d: IndexDoc) => d.id !== 11 }).includes(11));
    assert.ok(ids("courage fear ").includes(11));
  });

  it("filler words never drive matches (stopwords + coverage)", () => {
    const fx = new PillIndex([
      { id: 1, body: "Premature optimization is the root of all evil.", source: "", tags: [], vector: null },
      { id: 2, body: "Time is the only non-renewable resource.", source: "", tags: [], vector: null },
      { id: 3, body: "What a good man should be.", source: "", tags: [], vector: null },
    ]);
    assert.deepEqual(fx.search("tired all the time ").map((h) => h.id), [2]);
    assert.deepEqual(fx.search("should I refactor before release ").map((h) => h.id), []);
  });

  it("coverage: matching more of the query's IDF mass ranks higher", () => {
    const fx = new PillIndex([
      { id: 1, body: "Sleep matters.", source: "", tags: [], vector: null },
      { id: 2, body: "Sleep and walking both fix energy.", source: "", tags: [], vector: null },
    ]);
    assert.equal(fx.search("walking energy sleep ")[0].id, 2);
  });

  it("returns nothing for empty / pure-stopword queries", () => {
    assert.deepEqual(ids(""), []);
    assert.deepEqual(ids("the and of "), []);
  });
});

describe("hybrid retrieval", () => {
  const idx = build(true);

  it("semantic: finds pills that share NO words with the query", () => {
    // "I keep procrastinating" shares no terms with the habit pills.
    const hits = idx.search("I keep procrastinating ", { queryVector: concept(0, 1, 99) });
    const top3 = hits.slice(0, 3).map((h) => h.id);
    assert.ok(top3.every((id) => [1, 2, 7].includes(id)), `got ${top3}`);
    assert.ok(hits.every((h) => h.lexical === null && h.semantic !== null));
  });

  it("absolute dense floor rejects queries that match nothing", () => {
    const hits = idx.search("quarks ", { queryVector: concept(1, 1, 77), denseFloor: 0.999 });
    assert.deepEqual(hits, []);
  });

  it("z-gating drops unrelated concepts", () => {
    const hits = idx.search("scared ", { queryVector: concept(1, 1, 77) });
    assert.ok(hits.length > 0);
    assert.ok(hits.every((h) => [3, 11].includes(h.id)), `got ${hits.map((h) => h.id)}`);
  });

  it("docs strong in both signals beat docs strong in one (RRF)", () => {
    const hits = idx.search("fear ", { queryVector: concept(1, 1, 5) });
    assert.ok([3, 11].includes(hits[0].id));
    assert.ok(hits[0].lexical !== null && hits[0].semantic !== null);
  });

  it("phrase queries ignore semantics", () => {
    const hits = idx.search('"be one"', { queryVector: concept(2) });
    assert.deepEqual(hits.map((h) => h.id), [8]);
  });

  it("MMR diversifies: near-duplicates do not crowd the top", () => {
    const dupes = new PillIndex([
      { id: 1, body: "habits compound", source: "", tags: [], vector: concept(0, 1, 1) },
      { id: 2, body: "habits compound daily", source: "", tags: [], vector: concept(0, 1, 1) },
      { id: 3, body: "habits compound over years", source: "", tags: [], vector: concept(0, 1, 1) },
      { id: 4, body: "habits beat motivation", source: "", tags: [], vector: concept(4, 1, 4) },
    ]);
    const top2 = dupes.search("habits ", { queryVector: concept(0, 1, 1), limit: 2 }).map((h) => h.id);
    assert.ok(top2.includes(4), `expected diversity, got ${top2}`);
  });

  it("related(): nearest neighbours by meaning", () => {
    const rel = idx.related(4, 2).map((r) => r.id);
    assert.ok(rel.every((id) => [8, 12].includes(id)), `got ${rel}`);
  });
});

describe("spell-correction (suggest)", () => {
  const docs: IndexDoc[] = [
    { id: 1, body: "Consistency beats intensity.", source: "", tags: ["habits"], vector: null },
    { id: 2, body: "Discipline is remembering what you want.", source: "", tags: [], vector: null },
    { id: 3, body: "The obstacle is the way.", source: "Marcus Aurelius", tags: ["stoic"], vector: null },
    { id: 4, body: "My secret plan is xylophonic.", source: "", tags: [], vector: null, isPrivate: true } as IndexDoc,
  ];
  const idx = new PillIndex(docs);
  const publicOnly = (d: IndexDoc) => !(d as IndexDoc & { isPrivate?: boolean }).isPrivate;

  it("fixes one- and two-edit typos to real corpus words (not stems)", () => {
    assert.deepEqual(idx.suggest("consistancy "), { query: "consistency ", corrections: [{ from: "consistancy", to: "consistency" }] });
    assert.equal(idx.suggest("dicsipline is hard")?.query, "discipline is hard"); // transposition = 1 edit
    assert.equal(idx.suggest("obstcle")?.query, "obstacle");
    assert.equal(idx.suggest("dsciplne ")?.query, "discipline "); // 2 edits, long word
  });

  it("leaves known words, short words, stopwords, numbers, tags and phrases alone", () => {
    assert.equal(idx.suggest("consistency beats"), null);
    assert.equal(idx.suggest("wya"), null); // too short to fix safely
    assert.equal(idx.suggest("should 2024 "), null);
    assert.equal(idx.suggest("#stoik \"obstcle\" "), null);
    assert.equal(idx.suggest("marcos ")?.query, "marcus "); // names in sources count too
  });

  it("does not correct a word that is still being typed", () => {
    assert.equal(idx.suggest("consis"), null); // prefix of a real word
    assert.equal(idx.suggest("consis "), null); // finished but short/ambiguous: no 1-edit word
    assert.equal(idx.suggest("obstcle")?.query, "obstacle"); // typing, but no word starts with it
  });

  it("never suggests a word that only exists in pills the caller cannot see", () => {
    assert.equal(idx.suggest("xylophonik ", publicOnly), null);
    assert.equal(idx.suggest("xylophonik ")?.query, "xylophonic ");
  });

  it("topCosine is the best raw cosine over visible embedded docs", () => {
    const v = new PillIndex([
      { id: 1, body: "a", source: "", tags: [], vector: [1, 0] },
      { id: 2, body: "b", source: "", tags: [], vector: [0, 1] },
    ]);
    assert.ok(Math.abs(v.topCosine([1, 0]) - 1) < 1e-9);
    assert.ok(Math.abs(v.topCosine([1, 0], (d) => d.id === 2)) < 1e-9);
  });
});

describe("spell-correction vs inflections", () => {
  const idx = new PillIndex([
    { id: 1, body: "Build the habit, then the habit builds you.", source: "", tags: [], vector: null },
    { id: 2, body: "Consistency beats intensity.", source: "", tags: [], vector: null },
  ]);
  it("does not 'correct' an inflection of a known word", () => {
    assert.equal(idx.suggest("habits "), null);
    assert.equal(idx.suggest("building "), null);
  });
  it("does correct a typo that happens to share the stem", () => {
    assert.equal(idx.suggest("consistancy ")?.query, "consistency ");
  });
});

describe("spell-correction at the stem level", () => {
  it("'habbit' finds 'habits' via the stem when no surface form is close enough", () => {
    const idx = new PillIndex([{ id: 1, body: "Good habits compound.", source: "", tags: [], vector: null }]);
    assert.equal(idx.suggest("habbit ")?.query, "habits ");
  });
});

describe("stem-level correction privacy", () => {
  it("picks the surface form from visible docs only", () => {
    const idx = new PillIndex([
      { id: 1, body: "Good habits compound.", source: "", tags: [], vector: null },
      { id: 2, body: "habit habit habit", source: "", tags: [], vector: null, secret: true } as IndexDoc,
      { id: 3, body: "One habit at a time.", source: "", tags: [], vector: null, secret: true } as IndexDoc,
    ]);
    const pub = (d: IndexDoc) => !(d as IndexDoc & { secret?: boolean }).secret;
    assert.equal(idx.suggest("habbit ", pub)?.query, "habits ");
  });
});
