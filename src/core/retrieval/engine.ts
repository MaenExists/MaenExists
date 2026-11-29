/**
 * Hybrid retrieval engine for pills.
 *
 * Pipeline for a query q:
 *
 *   1. Parse      "#tag" filters, "quoted phrases", free text.
 *   2. Lexical    BM25F over (body, source, tags). Every query term is expanded
 *                 to vocabulary terms via exact / prefix / trigram-Dice fuzzy
 *                 matches, and a doc's contribution for that query term is the
 *                 MAX over its expansions (so a typo never double-counts).
 *   3. Dense      cosine(query embedding, pill embedding). Raw cosines are not
 *                 comparable across queries, so each query's cosine
 *                 distribution over the corpus is standardized (z-scores) and
 *                 only statistically notable neighbours survive.
 *   4. Fusion     Weighted Reciprocal Rank Fusion: Σ w_l / (k + rank_l).
 *                 Rank-based, so BM25 and cosine never need calibrating
 *                 against each other.
 *   5. Diversity  Maximal Marginal Relevance re-ranking so the top results
 *                 are not five paraphrases of the same idea.
 *
 * Spell-correction (suggest) is separate: the caller decides whether to use
 * the corrected query, because only it can compare embeddings of both.
 *
 * Pure and deterministic: no I/O, so it runs identically in Workers and tests.
 */

import { analyze, diceSimilarity, editDistance, isStopword, normalize, rawTokens, stem, trigrams } from "./text.ts";
import { cosineWithNorms, meanStd, norm, type Vec } from "./vector.ts";

export interface IndexDoc {
  id: number;
  body: string;
  source: string;
  tags: string[];
  vector: Int8Array | null;
}

export interface SearchOptions {
  limit?: number;
  /**
   * Absolute similarity floor for dense hits. Model-specific (raw cosine
   * scales differ per model), so the caller supplies it; see DENSE_FLOORS.
   */
  denseFloor?: number;
  /** Return only docs for which this is true (used for public/private visibility). */
  filter?: (doc: IndexDoc) => boolean;
  /** Query embedding (any float vector, same model as docs). Omit for lexical-only. */
  queryVector?: Vec | null;
}

export interface SearchHit {
  id: number;
  score: number;
  /** Explainability: why did this pill come back? */
  lexical: number | null; // 1-based rank in lexical list
  semantic: number | null; // cosine similarity if it passed the dense gate
  matched: string[]; // vocabulary terms that matched
}

// Tunables — chosen for short texts (pills are 1–3 sentences).
const K1 = 1.2;
const FIELDS = {
  body: { weight: 1.0, b: 0.75 },
  source: { weight: 0.7, b: 0.5 },
  tags: { weight: 1.6, b: 0.3 },
} as const;
type Field = keyof typeof FIELDS;

const FUZZY_MIN_DICE = 0.5;
const FUZZY_MIN_LEN = 4;
const PREFIX_WEIGHT = 0.85;
const MAX_EXPANSIONS = 6;
const PHRASE_BOOST = 1.6;
const COVERAGE_GAMMA = 1.5; // >1: partial matches decay faster than linearly

const RRF_K = 60;
const W_LEXICAL = 1.0;
const W_DENSE = 1.0;
const DENSE_TOP = 50;
// z-gates, calibrated on real bge-m3 output: for a query with relevant pills,
// those land at z ≈ 1.5–2.2 and the unrelated tail at z ≤ 1.2.
const DENSE_MIN_Z = 0.5; // already backed by a lexical match: be generous
const DENSE_ONLY_MIN_Z = 1.4; // meaning-only hits must stand out from the corpus
const RELATED_MIN_Z = 1.5;
const Z_MIN_CORPUS = 12; // below this the std estimate is unreliable -> skip gating
// MMR: λ trades relevance vs redundancy. Redundancy only counts above a
// near-duplicate threshold, so same-topic-but-different pills are never
// punished — only paraphrases are. That makes a low λ safe.
const MMR_LAMBDA = 0.5;
const DUP_COSINE = 0.8; // bge-m3: paraphrases ≳ 0.85, same topic ≈ 0.6–0.75
const DUP_JACCARD = 0.6; // fallback when a pill has no embedding
// Spell-correction: words shorter than this are too ambiguous to fix
// ("cat" is one edit from dozens of words). Longer words may take 2 edits.
const SPELL_MIN_LEN = 4;
const SPELL_TWO_EDITS_LEN = 8;

export interface Suggestion {
  /** The query with misspelled words replaced (normalized: lowercase, no Latin diacritics). */
  query: string;
  corrections: { from: string; to: string }[];
}

interface Posting {
  doc: number; // index into docs[]
  w: number; // precomputed BM25F saturated-input pseudo tf
}

export interface ParsedQuery {
  text: string;
  terms: string[];
  tags: string[];
  phrases: string[];
  /** Last raw token, if the user is mid-word (no trailing space). */
  prefix: string | null;
}

export function parseQuery(q: string): ParsedQuery {
  const tags: string[] = [];
  const phrases: string[] = [];
  let rest = q.replace(/"([^"]+)"/g, (_, p: string) => {
    phrases.push(normalize(p).trim());
    return ` ${p} `;
  });
  rest = rest.replace(/(^|\s)#([\p{L}\p{N}_-]+)/gu, (_, pre: string, t: string) => {
    tags.push(normalizeTag(t));
    return pre;
  });
  const raw = rawTokens(rest);
  const last = raw[raw.length - 1];
  // Prefix-expand only a word being typed that is itself a real term (not a stopword),
  // so it always corresponds to the final entry of `terms`.
  const midWord = raw.length > 0 && !/\s$/.test(q) && analyze(last).length > 0;
  return {
    text: rest.trim(),
    terms: analyze(rest),
    tags,
    phrases: phrases.filter(Boolean),
    prefix: midWord ? last : null,
  };
}

export function normalizeTag(t: string): string {
  return normalize(t).replace(/^#/, "").trim().replace(/\s+/g, "-");
}

export class PillIndex {
  readonly docs: IndexDoc[];
  private readonly postings = new Map<string, Posting[]>();
  private readonly idf = new Map<string, number>();
  private readonly vocab: string[]; // sorted, for prefix binary search
  private readonly gramIndex = new Map<string, string[]>(); // trigram -> terms
  private readonly gramCache = new Map<string, string[]>();
  private readonly norms: Float64Array;
  private readonly termSets: Set<string>[];
  private readonly normBodies: string[];
  private readonly tagSets: Set<string>[];
  // Spell-correction works on surface words, not stems: a correction has to be
  // a real word to embed ("consistency"), and stems aren't ("consist").
  private readonly surfaces: string[] = []; // sorted, for prefix binary search
  private readonly surfaceStem = new Map<string, string>();
  private readonly surfaceGrams = new Map<string, string[]>();
  private readonly stemSurface = new Map<string, Map<string, Set<number>>>(); // stem -> surface -> docs

  constructor(docs: IndexDoc[]) {
    this.docs = docs;
    const N = docs.length;

    // Per-field analysis and average lengths (BM25 length normalization).
    const fieldTerms: Record<Field, string[][]> = { body: [], source: [], tags: [] };
    const avg: Record<Field, number> = { body: 0, source: 0, tags: 0 };
    for (const d of docs) {
      fieldTerms.body.push(analyze(d.body));
      fieldTerms.source.push(analyze(d.source));
      fieldTerms.tags.push(analyze(d.tags.join(" ")));
    }
    for (const f of Object.keys(FIELDS) as Field[]) {
      const total = fieldTerms[f].reduce((s, t) => s + t.length, 0);
      avg[f] = N > 0 ? total / N || 1 : 1;
    }

    // BM25F: combine fields into one pseudo term frequency per (term, doc):
    //   tf~ = Σ_f w_f · tf_f / (1 − b_f + b_f · len_f / avglen_f)
    this.termSets = [];
    for (let i = 0; i < N; i++) {
      const acc = new Map<string, number>();
      for (const f of Object.keys(FIELDS) as Field[]) {
        const terms = fieldTerms[f][i];
        if (terms.length === 0) continue;
        const { weight, b } = FIELDS[f];
        const lenNorm = 1 - b + b * (terms.length / avg[f]);
        const tf = new Map<string, number>();
        for (const t of terms) tf.set(t, (tf.get(t) || 0) + 1);
        for (const [t, c] of tf) acc.set(t, (acc.get(t) || 0) + (weight * c) / lenNorm);
      }
      for (const [t, w] of acc) {
        let list = this.postings.get(t);
        if (!list) this.postings.set(t, (list = []));
        list.push({ doc: i, w });
      }
      this.termSets.push(new Set(acc.keys()));
    }

    // Robertson–Spärck Jones IDF with +1 inside the log (never negative).
    for (const [t, list] of this.postings) {
      const df = list.length;
      this.idf.set(t, Math.log(1 + (N - df + 0.5) / (df + 0.5)));
    }

    this.vocab = [...this.postings.keys()].sort();
    for (const t of this.vocab) {
      if (t.length < 3) continue;
      for (const g of new Set(this.grams(t))) {
        let list = this.gramIndex.get(g);
        if (!list) this.gramIndex.set(g, (list = []));
        list.push(t);
      }
    }

    this.norms = new Float64Array(N);
    docs.forEach((d, i) => (this.norms[i] = d.vector ? norm(d.vector) : 0));
    this.normBodies = docs.map((d) => normalize(`${d.body} ${d.source}`));
    this.tagSets = docs.map((d) => new Set(d.tags.map(normalizeTag)));

    docs.forEach((d, i) => {
      for (const w of rawTokens(`${d.body} ${d.source} ${d.tags.join(" ")}`)) {
        if (w.length < 3 || isStopword(w)) continue;
        let st = this.surfaceStem.get(w);
        if (!st) this.surfaceStem.set(w, (st = stem(w)));
        let forms = this.stemSurface.get(st);
        if (!forms) this.stemSurface.set(st, (forms = new Map()));
        let inDocs = forms.get(w);
        if (!inDocs) forms.set(w, (inDocs = new Set()));
        inDocs.add(i);
      }
    });
    this.surfaces = [...this.surfaceStem.keys()].sort();
    for (const w of this.surfaces) {
      for (const g of new Set(this.grams(w))) {
        let list = this.surfaceGrams.get(g);
        if (!list) this.surfaceGrams.set(g, (list = []));
        list.push(w);
      }
    }
  }

  get size() {
    return this.docs.length;
  }

  private grams(t: string): string[] {
    let g = this.gramCache.get(t);
    if (!g) this.gramCache.set(t, (g = trigrams(t)));
    return g;
  }

  /**
   * Map one query term to weighted vocabulary terms.
   * exact (1.0) ∪ prefix (0.85, only for the word being typed) ∪ fuzzy (dice²).
   * Squaring Dice punishes weak fuzzy matches harder than strong ones.
   */
  expand(term: string, prefix: string | null = null): Map<string, number> {
    const out = new Map<string, number>();
    if (this.postings.has(term)) out.set(term, 1);

    if (prefix && prefix.length >= 2) {
      // Binary search for the first vocab term >= prefix, then walk forward.
      let lo = 0;
      let hi = this.vocab.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (this.vocab[mid] < prefix) lo = mid + 1;
        else hi = mid;
      }
      for (let i = lo; i < this.vocab.length && this.vocab[i].startsWith(prefix); i++) {
        const v = this.vocab[i];
        if (!out.has(v)) out.set(v, PREFIX_WEIGHT);
      }
    }

    if (term.length >= FUZZY_MIN_LEN) {
      const qg = this.grams(term);
      const candidates = new Set<string>();
      for (const g of qg) for (const v of this.gramIndex.get(g) || []) candidates.add(v);
      for (const v of candidates) {
        if (out.has(v)) continue;
        // Length filter: Dice can't reach the threshold if lengths differ too much.
        if (Math.abs(v.length - term.length) > Math.max(2, term.length / 2)) continue;
        const d = diceSimilarity(qg, this.grams(v));
        if (d >= FUZZY_MIN_DICE) out.set(v, d * d);
      }
    }

    // Keep only the strongest expansions (bounded work per term).
    if (out.size > MAX_EXPANSIONS) {
      return new Map([...out].sort((a, b) => b[1] - a[1]).slice(0, MAX_EXPANSIONS));
    }
    return out;
  }

  /** Lexical ranking: docIndex -> score, plus matched terms for explainability. */
  lexical(pq: ParsedQuery, allowed: (i: number) => boolean) {
    const scores = new Map<number, number>();
    const matched = new Map<number, Set<string>>();
    const terms = [...new Set(pq.terms)];

    // If the last token is being typed, its stem may not exist yet — expand by raw prefix too.
    const lastTerm = pq.terms[pq.terms.length - 1];

    // Query-side IDF mass: unknown terms get the maximum possible IDF, since a
    // word the corpus has never seen is maximally specific.
    const maxIdf = Math.log(1 + (this.docs.length + 0.5) / 0.5);
    const termMass = new Map<string, number>();
    const covered = new Map<number, number>();

    for (const qt of terms) {
      const exp = this.expand(qt, qt === lastTerm ? pq.prefix : null);
      let mass = 0;
      for (const v of exp.keys()) mass = Math.max(mass, this.idf.get(v) || 0);
      termMass.set(qt, exp.size ? mass : maxIdf);
      const best = new Map<number, { s: number; term: string }>();
      for (const [v, weight] of exp) {
        const idf = this.idf.get(v) || 0;
        for (const p of this.postings.get(v) || []) {
          if (!allowed(p.doc)) continue;
          const s = weight * idf * ((p.w * (K1 + 1)) / (p.w + K1));
          const cur = best.get(p.doc);
          if (!cur || s > cur.s) best.set(p.doc, { s, term: v });
        }
      }
      for (const [doc, { s, term }] of best) {
        scores.set(doc, (scores.get(doc) || 0) + s);
        covered.set(doc, (covered.get(doc) || 0) + termMass.get(qt)!);
        let m = matched.get(doc);
        if (!m) matched.set(doc, (m = new Set()));
        m.add(term);
      }
    }

    // Coverage: share of the query's IDF mass this doc matched. One common
    // word out of four must not outrank a doc that matches the meaning.
    const totalMass = [...termMass.values()].reduce((a, b) => a + b, 0) || 1;
    const coverage = new Map<number, number>();
    for (const [doc, s] of scores) {
      const cov = Math.min(1, (covered.get(doc) || 0) / totalMass);
      coverage.set(doc, cov);
      scores.set(doc, s * Math.pow(cov, COVERAGE_GAMMA));
    }

    // Quoted phrases are hard constraints; an unquoted multi-word query that
    // appears verbatim gets a boost (people often remember exact wording).
    const verbatim = pq.terms.length >= 2 ? normalize(pq.text).replace(/\s+/g, " ").trim() : "";
    for (const [doc, s] of scores) {
      const body = this.normBodies[doc];
      if (pq.phrases.some((p) => !body.includes(p))) {
        scores.delete(doc);
        continue;
      }
      if (pq.phrases.length > 0 || (verbatim && body.includes(verbatim))) scores.set(doc, s * PHRASE_BOOST);
    }
    return { scores, matched, coverage };
  }

  /** Dense ranking with per-query z-score gating. Returns docIndex -> cosine (only survivors). */
  dense(qv: Vec, allowed: (i: number) => boolean, hasLexical: Set<number>, floor = -1): Map<number, number> {
    const qn = norm(qv);
    const cands: { i: number; c: number }[] = [];
    const all: number[] = [];
    for (let i = 0; i < this.docs.length; i++) {
      const v = this.docs[i].vector;
      if (!v || !allowed(i)) continue;
      const c = cosineWithNorms(qv, qn, v, this.norms[i]);
      all.push(c);
      cands.push({ i, c });
    }
    if (cands.length === 0) return new Map();

    cands.sort((a, b) => b.c - a.c);
    const gate = all.length >= Z_MIN_CORPUS;
    const { mean, std } = meanStd(all);
    const out = new Map<number, number>();
    for (const { i, c } of cands.slice(0, DENSE_TOP)) {
      if (c < floor) continue;
      if (gate && std > 1e-9) {
        const z = (c - mean) / std;
        const minZ = hasLexical.has(i) ? DENSE_MIN_Z : DENSE_ONLY_MIN_Z;
        if (z < minZ) continue;
      }
      out.set(i, c);
    }
    return out;
  }

  search(query: string, opts: SearchOptions = {}): SearchHit[] {
    const limit = opts.limit ?? 20;
    const pq = parseQuery(query);
    const filter = opts.filter;
    const allowed = (i: number) => {
      const d = this.docs[i];
      if (filter && !filter(d)) return false;
      for (const t of pq.tags) if (!this.tagSets[i].has(t)) return false;
      return true;
    };

    // Tag-only query ("#stoic"): return all matching docs, newest first (higher id).
    if (pq.terms.length === 0 && pq.phrases.length === 0) {
      if (pq.tags.length === 0) return [];
      const hits: SearchHit[] = [];
      for (let i = this.docs.length - 1; i >= 0; i--) {
        if (allowed(i)) hits.push({ id: this.docs[i].id, score: 1, lexical: null, semantic: null, matched: [] });
      }
      return hits.sort((a, b) => b.id - a.id).slice(0, limit);
    }

    const { scores, matched, coverage } = this.lexical(pq, allowed);
    const lexRanked = [...scores].sort((a, b) => b[1] - a[1]);
    const lexRank = new Map<number, number>();
    lexRanked.forEach(([doc], r) => lexRank.set(doc, r + 1));

    // Phrase queries are exact by intent: don't let semantics add fuzzy extras.
    const denseScores =
      opts.queryVector && pq.phrases.length === 0
        ? this.dense(opts.queryVector, allowed, new Set(scores.keys()), opts.denseFloor)
        : new Map<number, number>();
    const denseRank = new Map<number, number>();
    [...denseScores].sort((a, b) => b[1] - a[1]).forEach(([doc], r) => denseRank.set(doc, r + 1));

    // Weighted Reciprocal Rank Fusion. The lexical vote is additionally scaled
    // by coverage: a rank-1 match on one filler-ish word is weak evidence.
    const fused = new Map<number, number>();
    for (const [doc, r] of lexRank) fused.set(doc, (W_LEXICAL * (coverage.get(doc) ?? 1)) / (RRF_K + r));
    for (const [doc, r] of denseRank) fused.set(doc, (fused.get(doc) || 0) + W_DENSE / (RRF_K + r));

    const ranked = [...fused].sort((a, b) => b[1] - a[1]);
    const pool = ranked.slice(0, Math.max(limit * 3, 30));
    const order = this.mmr(pool, limit);

    return order.map(([doc, score]) => ({
      id: this.docs[doc].id,
      score,
      lexical: lexRank.get(doc) ?? null,
      semantic: denseScores.has(doc) ? round(denseScores.get(doc)!) : null,
      matched: [...(matched.get(doc) || [])],
    }));
  }

  /**
   * "Did you mean": replace query words the corpus doesn't contain with the
   * closest corpus word (edit distance ≤ 1, or ≤ 2 for long words; ties go to
   * the word in more visible docs). Only words from docs passing `filter` are
   * candidates — otherwise a suggestion could leak a private pill's wording.
   * Quoted phrases and #tags are left alone. Returns null if nothing changed.
   */
  suggest(query: string, filter?: (d: IndexDoc) => boolean): Suggestion | null {
    const allowed = (i: number) => !filter || filter(this.docs[i]);
    const text = normalize(query);
    const typingLast = !/\s$/.test(query);
    const corrections: { from: string; to: string }[] = [];
    const out = text.replace(
      /"[^"]*"|#[\p{L}\p{N}_-]+|[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:'\p{L}+)?/gu,
      (tok: string, offset: number) => {
        if (tok[0] === '"' || tok[0] === "#") return tok;
        const word = tok.replace(/'s$/, "").replace(/'/g, "");
        const fix = this.correctWord(word, allowed, typingLast && offset + tok.length === text.length);
        if (!fix) return tok;
        corrections.push({ from: word, to: fix });
        return fix;
      }
    );
    return corrections.length ? { query: out, corrections } : null;
  }

  /** Number of allowed docs containing this stem (0 = unknown to the caller). */
  private visibleDf(term: string, allowed: (i: number) => boolean): number {
    let n = 0;
    for (const p of this.postings.get(term) || []) if (allowed(p.doc)) n++;
    return n;
  }

  /** Docs (visible to the caller) that contain this exact surface word. */
  private surfaceDf(w: string, allowed: (i: number) => boolean): number {
    const inDocs = this.stemSurface.get(this.surfaceStem.get(w) ?? "")?.get(w);
    let n = 0;
    if (inDocs) for (const i of inDocs) if (allowed(i)) n++;
    return n;
  }

  private correctWord(word: string, allowed: (i: number) => boolean, typing: boolean): string | null {
    if (word.length < SPELL_MIN_LEN || /\p{N}/u.test(word) || isStopword(word)) return null;
    const wordStem = stem(word);
    if (this.surfaceDf(word, allowed) > 0) return null; // known word
    // Stem known but the exact word isn't: either an inflection ("habits" when
    // pills say "habit") — fine as-is — or a typo the stemmer happened to fold
    // ("consistancy" -> "consist"). Lexical search already matches both; only
    // the embedding suffers from the typo. Accept only same-stem candidates
    // that aren't plain suffix variants of the word.
    const stemKnown = this.visibleDf(wordStem, allowed) > 0;

    // A word still being typed is usually a prefix of a real word: not a typo (yet).
    if (typing) {
      let lo = 0;
      let hi = this.surfaces.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (this.surfaces[mid] < word) lo = mid + 1;
        else hi = mid;
      }
      for (let i = lo; i < this.surfaces.length && this.surfaces[i].startsWith(word); i++) {
        if (this.surfaceDf(this.surfaces[i], allowed) > 0) return null;
      }
    }

    const max = word.length >= SPELL_TWO_EDITS_LEN ? 2 : 1;
    const candidates = new Set<string>();
    for (const g of this.grams(word)) for (const v of this.surfaceGrams.get(g) || []) candidates.add(v);
    let best: string | null = null;
    let bestD = max + 1;
    let bestDf = 0;
    for (const v of candidates) {
      if (Math.abs(v.length - word.length) > max) continue;
      if (stemKnown && (this.surfaceStem.get(v) !== wordStem || v.startsWith(word) || word.startsWith(v))) continue;
      const d = editDistance(word, v, max);
      if (d > max || d > bestD) continue;
      const df = this.surfaceDf(v, allowed);
      if (df === 0) continue;
      if (d < bestD || df > bestDf || (df === bestDf && best !== null && v < best)) {
        best = v;
        bestD = d;
        bestDf = df;
      }
    }
    if (best || stemKnown) return best;

    // Fallback at the stem level: "habbit" is 2 edits from the only surface
    // form "habits", but its stem is 1 edit from "habit". Answer with that
    // stem's most common surface form, so the embedder gets a real word.
    const ws = wordStem;
    if (ws.length < SPELL_MIN_LEN) return null;
    const smax = ws.length >= SPELL_TWO_EDITS_LEN ? 2 : 1;
    const stemCands = new Set<string>();
    for (const g of this.grams(ws)) for (const v of this.gramIndex.get(g) || []) stemCands.add(v);
    let bestStem: string | null = null;
    let bestStemD = smax + 1;
    let bestStemDf = 0;
    for (const v of stemCands) {
      if (Math.abs(v.length - ws.length) > smax || !this.stemSurface.has(v)) continue;
      const d = editDistance(ws, v, smax);
      if (d > smax || d > bestStemD) continue;
      const df = this.visibleDf(v, allowed);
      if (df === 0) continue;
      if (d < bestStemD || df > bestStemDf) {
        bestStem = v;
        bestStemD = d;
        bestStemDf = df;
      }
    }
    if (!bestStem) return null;
    // The surface form in the most visible docs (counting private ones would leak wording).
    let form: string | null = null;
    let formCount = 0;
    for (const w of this.stemSurface.get(bestStem)!.keys()) {
      const c = this.surfaceDf(w, allowed);
      if (c > formCount) [form, formCount] = [w, c];
    }
    return form;
  }

  /** Highest raw cosine between a query vector and any allowed embedded doc (-1 if none). */
  topCosine(qv: Vec, filter?: (d: IndexDoc) => boolean): number {
    const qn = norm(qv);
    let top = -1;
    for (let i = 0; i < this.docs.length; i++) {
      const v = this.docs[i].vector;
      if (!v || (filter && !filter(this.docs[i]))) continue;
      const c = cosineWithNorms(qv, qn, v, this.norms[i]);
      if (c > top) top = c;
    }
    return top;
  }

  /** Similarity between two indexed docs: cosine if both embedded, else term-set Jaccard. */
  similarity(a: number, b: number): number {
    const va = this.docs[a].vector;
    const vb = this.docs[b].vector;
    if (va && vb) return cosineWithNorms(va, this.norms[a], vb, this.norms[b]);
    const sa = this.termSets[a];
    const sb = this.termSets[b];
    if (sa.size === 0 || sb.size === 0) return 0;
    let inter = 0;
    for (const t of sa) if (sb.has(t)) inter++;
    return inter / (sa.size + sb.size - inter);
  }

  /** Redundancy in [0, 1]: 0 until the near-duplicate threshold, then linear to 1. */
  private redundancy(a: number, b: number): number {
    const both = this.docs[a].vector && this.docs[b].vector;
    const tau = both ? DUP_COSINE : DUP_JACCARD;
    const s = this.similarity(a, b);
    return s <= tau ? 0 : (s - tau) / (1 - tau);
  }

  /**
   * MMR:  argmax_d  λ · rel(d) − (1 − λ) · max_{s ∈ S} redundancy(d, s)
   *
   * rel must have real spread: raw RRF scores all sit within a few % of each
   * other (k = 60), which would let diversity swamp relevance. So rel is the
   * fused score min-max scaled over the pool into [0.1, 1].
   */
  private mmr(pool: [number, number][], limit: number): [number, number][] {
    if (pool.length <= 1) return pool;
    const max = pool[0][1];
    const min = pool[pool.length - 1][1];
    const rel = (s: number) => (max === min ? 1 : 0.1 + (0.9 * (s - min)) / (max - min));
    const remaining = [...pool];
    const selected: [number, number][] = [];
    while (selected.length < limit && remaining.length > 0) {
      let bestIdx = 0;
      let bestVal = -Infinity;
      for (let i = 0; i < remaining.length; i++) {
        const [doc, score] = remaining[i];
        let red = 0;
        for (const [s] of selected) red = Math.max(red, this.redundancy(doc, s));
        const val = MMR_LAMBDA * rel(score) - (1 - MMR_LAMBDA) * red;
        if (val > bestVal) {
          bestVal = val;
          bestIdx = i;
        }
      }
      selected.push(remaining.splice(bestIdx, 1)[0]);
    }
    return selected;
  }

  /**
   * Nearest neighbours of a pill — "you might also have written this".
   * Same idea as the dense gate: raw doc-doc cosines have a high, pill-
   * dependent baseline, so a neighbour must stand out (z ≥ RELATED_MIN_Z)
   * from this pill's similarity to the rest of the corpus.
   */
  related(id: number, k = 3, filter?: (d: IndexDoc) => boolean): { id: number; similarity: number }[] {
    const self = this.docs.findIndex((d) => d.id === id);
    if (self === -1) return [];
    const all: { id: number; similarity: number }[] = [];
    for (let i = 0; i < this.docs.length; i++) {
      if (i === self || (filter && !filter(this.docs[i]))) continue;
      const s = this.similarity(self, i);
      if (s > 0) all.push({ id: this.docs[i].id, similarity: s });
    }
    let out = all;
    if (all.length >= Z_MIN_CORPUS) {
      const { mean, std } = meanStd(all.map((x) => x.similarity));
      if (std > 1e-9) out = all.filter((x) => (x.similarity - mean) / std >= RELATED_MIN_Z);
    }
    return out
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, k)
      .map((x) => ({ id: x.id, similarity: round(x.similarity) }));
  }
}

const round = (x: number) => Math.round(x * 1000) / 1000;
