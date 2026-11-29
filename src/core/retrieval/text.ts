/**
 * Text pipeline shared by indexing and querying.
 *
 * normalize -> tokenize -> drop stopwords -> Porter stem
 *
 * Both sides MUST go through the exact same pipeline, otherwise query terms
 * and index terms land in different spaces and BM25 silently returns nothing.
 */

// Standard English function words (Lucene/NLTK-style). Natural-language
// queries ("tired all the time", "should I refactor") are full of these, and
// in a small corpus every one of them has a high IDF — so they must go.
// Negations are deliberately KEPT: "not", "no", "never", "nor" carry meaning.
const STOPWORDS = new Set(
  (
    "a about above after again all also am an and any are as at be because been before being below between " +
    "both but by can could did do does doing down during each else ever every few for from further get gets " +
    "got had has have having he her here hers herself him himself his how i if in into is it its itself just " +
    "let me more most much must my myself now of off on once only or other ought our ours ourselves out over " +
    "own same shall she should so some something such than that the their theirs them themselves then there " +
    "these they this those through thus to too under until up upon us very was we were what whatever when " +
    "where whether which while who whom whose why will with within without would yet you your yours yourself " +
    "yourselves anything everything nothing anyone everyone someone im ive id youre dont doesnt didnt cant wont"
  ).split(" ")
);

/**
 * Lowercase, strip Latin diacritics, unify quotes.
 * Marks are only removed after Latin letters: in Indic scripts (Devanagari,
 * Malayalam…) vowel signs are combining marks too, and removing them would
 * destroy the word.
 */
export function normalize(input: string): string {
  return input
    .normalize("NFKD")
    .replace(/(\p{Script=Latin})\p{M}+/gu, "$1")
    .normalize("NFC")
    .toLowerCase()
    .replace(/[\u200B-\u200D\uFEFF]/g, "") // zero-width joiners: invisible, break matching
    .replace(/[’‘`]/g, "'");
}

/** Raw word tokens (letters/numbers in any script). Apostrophe contractions are folded. */
export function rawTokens(input: string): string[] {
  const out: string[] = [];
  for (const m of normalize(input).matchAll(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:'\p{L}+)?/gu)) {
    out.push(m[0].replace(/'s$/, "").replace(/'/g, ""));
  }
  return out;
}

export const isStopword = (t: string) => STOPWORDS.has(t);

/**
 * Optimal-string-alignment edit distance (Levenshtein + adjacent transposition,
 * so "teh" -> "the" costs 1, like a real typo). Gives up and returns max + 1 as
 * soon as every cell in a row exceeds `max`: spell-checking scans many
 * candidates and almost all of them are far away.
 */
export function editDistance(a: string, b: string, max = Infinity): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const m = a.length;
  const n = b.length;
  let prev2 = new Array<number>(n + 1).fill(0);
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  let cur = new Array<number>(n + 1).fill(0);
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    let rowMin = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let d = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, prev2[j - 2] + 1);
      cur[j] = d;
      if (d < rowMin) rowMin = d;
    }
    if (rowMin > max) return max + 1;
    [prev2, prev, cur] = [prev, cur, prev2];
  }
  return prev[n];
}

/** Full analysis: tokens -> stopword filter -> stem. */
export function analyze(input: string): string[] {
  const out: string[] = [];
  for (const t of rawTokens(input)) {
    if (STOPWORDS.has(t)) continue;
    out.push(stem(t));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Porter stemmer (M.F. Porter, 1980). Only applied to pure a-z tokens; other
// scripts pass through untouched, which is the safe behaviour.
// ---------------------------------------------------------------------------

const isVowelAt = (w: string, i: number): boolean => {
  const c = w[i];
  if ("aeiou".includes(c)) return true;
  // 'y' is a vowel when preceded by a consonant
  return c === "y" && i > 0 && !isVowelAt(w, i - 1);
};

/** m() = number of VC sequences in the stem. */
function measure(stemPart: string): number {
  let m = 0;
  let prevVowel = false;
  for (let i = 0; i < stemPart.length; i++) {
    const v = isVowelAt(stemPart, i);
    if (!v && prevVowel) m++;
    prevVowel = v;
  }
  return m;
}

const hasVowel = (s: string) => {
  for (let i = 0; i < s.length; i++) if (isVowelAt(s, i)) return true;
  return false;
};

const endsDoubleConsonant = (s: string) =>
  s.length >= 2 && s[s.length - 1] === s[s.length - 2] && !isVowelAt(s, s.length - 1);

/** *o: stem ends cvc, where the last c is not w, x or y. */
const endsCVC = (s: string) => {
  const n = s.length;
  if (n < 3) return false;
  return (
    !isVowelAt(s, n - 1) &&
    isVowelAt(s, n - 2) &&
    !isVowelAt(s, n - 3) &&
    !"wxy".includes(s[n - 1])
  );
};

/** Replace suffix if the remaining stem satisfies m > minM. Returns null if suffix not present. */
function replaceIf(w: string, suffix: string, repl: string, minM: number): string | null {
  if (!w.endsWith(suffix)) return null;
  const base = w.slice(0, -suffix.length);
  return measure(base) > minM ? base + repl : w;
}

const STEP2: [string, string][] = [
  ["ational", "ate"], ["tional", "tion"], ["enci", "ence"], ["anci", "ance"], ["izer", "ize"],
  ["bli", "ble"], ["alli", "al"], ["entli", "ent"], ["eli", "e"], ["ousli", "ous"],
  ["ization", "ize"], ["ation", "ate"], ["ator", "ate"], ["alism", "al"], ["iveness", "ive"],
  ["fulness", "ful"], ["ousness", "ous"], ["aliti", "al"], ["iviti", "ive"], ["biliti", "ble"],
  ["logi", "log"],
];
const STEP3: [string, string][] = [
  ["icate", "ic"], ["ative", ""], ["alize", "al"], ["iciti", "ic"], ["ical", "ic"], ["ful", ""], ["ness", ""],
];
const STEP4 = [
  "al", "ance", "ence", "er", "ic", "able", "ible", "ant", "ement", "ment", "ent",
  "ion", "ou", "ism", "ate", "iti", "ous", "ive", "ize",
];

export function stem(word: string): string {
  if (word.length <= 2 || !/^[a-z]+$/.test(word)) return word;
  let w = word;

  // Step 1a
  if (w.endsWith("sses")) w = w.slice(0, -2);
  else if (w.endsWith("ies")) w = w.slice(0, -2);
  else if (!w.endsWith("ss") && w.endsWith("s")) w = w.slice(0, -1);

  // Step 1b
  let step1bExtra = false;
  if (w.endsWith("eed")) {
    if (measure(w.slice(0, -3)) > 0) w = w.slice(0, -1);
  } else if (w.endsWith("ed") && hasVowel(w.slice(0, -2))) {
    w = w.slice(0, -2);
    step1bExtra = true;
  } else if (w.endsWith("ing") && hasVowel(w.slice(0, -3))) {
    w = w.slice(0, -3);
    step1bExtra = true;
  }
  if (step1bExtra) {
    if (w.endsWith("at") || w.endsWith("bl") || w.endsWith("iz")) w += "e";
    else if (endsDoubleConsonant(w) && !/[lsz]$/.test(w)) w = w.slice(0, -1);
    else if (measure(w) === 1 && endsCVC(w)) w += "e";
  }

  // Step 1c
  if (w.endsWith("y") && hasVowel(w.slice(0, -1))) w = w.slice(0, -1) + "i";

  // Step 2 & 3: first matching suffix only
  for (const table of [STEP2, STEP3]) {
    for (const [suf, rep] of table) {
      const r = replaceIf(w, suf, rep, 0);
      if (r !== null) {
        w = r;
        break;
      }
    }
  }

  // Step 4 (longest suffix wins, so sort by length desc once)
  for (const suf of STEP4_SORTED) {
    if (!w.endsWith(suf)) continue;
    const base = w.slice(0, -suf.length);
    if (measure(base) > 1 && (suf !== "ion" || /[st]$/.test(base))) w = base;
    break;
  }

  // Step 5a
  if (w.endsWith("e")) {
    const base = w.slice(0, -1);
    const m = measure(base);
    if (m > 1 || (m === 1 && !endsCVC(base))) w = base;
  }
  // Step 5b
  if (measure(w) > 1 && endsDoubleConsonant(w) && w.endsWith("l")) w = w.slice(0, -1);

  return w;
}

const STEP4_SORTED = [...STEP4].sort((a, b) => b.length - a.length);

// ---------------------------------------------------------------------------
// Character trigrams (for fuzzy / typo-tolerant matching)
// ---------------------------------------------------------------------------

/** Padded trigrams: "cat" -> ["  c", " ca", "cat", "at "]. Padding rewards matching word edges. */
export function trigrams(term: string): string[] {
  const s = `  ${term} `;
  const out: string[] = [];
  for (let i = 0; i + 3 <= s.length; i++) out.push(s.slice(i, i + 3));
  return out;
}

/** Sørensen–Dice coefficient over trigram multisets, in [0, 1]. */
export function diceSimilarity(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const g of a) counts.set(g, (counts.get(g) || 0) + 1);
  let overlap = 0;
  for (const g of b) {
    const c = counts.get(g);
    if (c) {
      overlap++;
      counts.set(g, c - 1);
    }
  }
  return (2 * overlap) / (a.length + b.length);
}
