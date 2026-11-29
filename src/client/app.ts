/**
 * MaenExists client. Vanilla TS, no framework: the page is one list.
 *
 * Security note: user content is ONLY ever inserted via textContent / text
 * nodes (see h()). Never innerHTML — a pill containing <script> must render
 * as text.
 */

import { parseNotebook } from "../core/import.ts";
import { boot as bootFx, crosshair, flash, reducedMotion, scramble, stagger, startTimecode } from "./fx.ts";
import { analyze } from "../core/retrieval/text.ts";

interface Pill {
  id: number;
  body: string;
  source: string;
  tags: string[];
  private: boolean;
  createdAt: number;
  updatedAt: number;
}

interface Hit {
  id: number;
  score: number;
  lexical: number | null;
  semantic: number | null;
  matched: string[];
  pill: Pill;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

type Child = Node | string | null | undefined | false;
function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | boolean | ((e: Event) => void)> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (typeof v === "function") el.addEventListener(k.replace(/^on/, ""), v);
    else if (v === true) el.setAttribute(k, "");
    else if (v !== false) el.setAttribute(k, v);
  }
  for (const c of children) if (c) el.append(c);
  return el;
}

// ------------------------------------------------------------------ api

async function api<T = any>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.method && init.method !== "GET") headers.set("x-requested-with", "pills");
  if (init.json !== undefined) {
    headers.set("content-type", "application/json");
    init.body = JSON.stringify(init.json);
  }
  const res = await fetch(path, { ...init, headers, credentials: "same-origin" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data as T;
}

// ---------------------------------------------------------------- state

const state = {
  owner: false,
  total: 0,
  unembedded: 0,
  pills: [] as Pill[],
  next: null as number | null,
  daily: null as Pill | null,
  query: "",
  hits: null as Hit[] | null,
  semantic: false,
  /** Server-side spell-correction applied to the current query, if any. */
  corrected: null as { query: string; corrections: { from: string; to: string }[] } | null,
  /** User opted out of correction for the current query. */
  raw: false,
  expanded: new Set<number>(),
  editing: null as number | null,
  related: new Map<number, { similarity: number; pill: Pill }[]>(),
  latency: 0,
  /** Set right before a render that should play entry animations (new batch of rows). */
  animate: false,
};

// ------------------------------------------------------------- helpers

const pad2 = (n: number) => String(n).padStart(2, "0");
const fmtDate = (ms: number) => {
  const d = new Date(ms);
  return `${pad2(d.getDate())}·${pad2(d.getMonth() + 1)}·${String(d.getFullYear()).slice(2)}`;
};
const num = (id: number) => `#${String(id).padStart(4, "0")}`;
const bigNum = (id: number) => String(id).padStart(3, "0");

let toastTimer = 0;
function toast(msg: string, kind: "ok" | "error" = "ok") {
  document.querySelector(".toast")?.remove();
  const t = h("div", { class: "toast", role: "status", "data-kind": kind }, msg);
  document.body.append(t);
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t.remove(), 2600);
}

/** Wrap words whose stem is in `matched` with <mark>, using text nodes only. */
function highlight(text: string, matched: string[]): Node {
  const frag = document.createDocumentFragment();
  if (matched.length === 0) {
    frag.append(text);
    return frag;
  }
  const want = new Set(matched);
  let last = 0;
  for (const m of text.matchAll(/[\p{L}\p{N}][\p{L}\p{M}\p{N}']*/gu)) {
    const stems = analyze(m[0]);
    if (stems.length && want.has(stems[0])) {
      frag.append(text.slice(last, m.index), h("mark", {}, m[0]));
      last = m.index! + m[0].length;
    }
  }
  frag.append(text.slice(last));
  return frag;
}

function setQuery(q: string) {
  const input = $<HTMLInputElement>("q");
  input.value = q;
  input.focus();
  onQuery();
}

// ------------------------------------------------------------- render

function meter(fraction: number): HTMLElement {
  const on = Math.max(1, Math.min(5, Math.ceil(fraction * 5)));
  const m = h("span", { class: "meter", "aria-hidden": "true" });
  for (let k = 0; k < 5; k++) {
    const seg = h("i", k < on ? { class: "on", style: `--k:${k}` } : {});
    m.append(seg);
  }
  return m;
}

function renderGauge(p: Pill, hit?: Hit): HTMLElement {
  const g = h("div", { class: "cell gauge" });
  if (hit) {
    const kind = hit.semantic != null && hit.lexical != null ? "hyb" : hit.semantic != null ? "sem" : "lex";
    const val = hit.semantic != null ? hit.semantic.toFixed(2).replace(/^0/, "") : `#${hit.lexical ?? "–"}`;
    // Absolute evidence, not relative-to-best (fused RRF scores are nearly flat):
    // cosine mapped over bge-m3's useful band [0.40, 0.70], else lexical rank decay.
    const strength =
      hit.semantic != null ? (hit.semantic - 0.4) / 0.3 : hit.lexical != null ? 1 - (hit.lexical - 1) / 8 : 0.2;
    g.append(
      meter(Math.max(0, Math.min(1, strength))),
      h("span", { class: "val" }, val),
      h("span", { class: "kind", title: "sem = meaning match (cosine) · lex = word match (rank) · hyb = both" }, kind)
    );
  } else {
    g.append(h("span", {}, p.tags[0] ? p.tags[0].slice(0, 8) : "—"), h("span", {}, `${p.body.length} ch`));
    if (p.private) g.append(h("span", { class: "priv" }, "◼ private"));
  }
  return g;
}

function renderPill(p: Pill, opts: { hit?: Hit; featured?: boolean; label?: string } = {}): HTMLElement {
  const { hit, featured } = opts;
  const expanded = state.expanded.has(p.id);
  const cls = ["row", "pill", featured ? "featured" : "", p.private ? "private" : ""].filter(Boolean).join(" ");

  const idx = h(
    "div",
    { class: "cell idx" },
    opts.label ? h("span", { class: "label" }, opts.label) : null,
    h("span", { class: "num", "data-num": bigNum(p.id) }, bigNum(p.id)),
    h("span", { class: "date" }, fmtDate(p.createdAt))
  );

  if (state.editing === p.id) {
    return h("article", { class: cls, "data-id": String(p.id) }, idx, renderEditor(p), renderGauge(p));
  }

  const content = h(
    "div",
    { class: "content" },
    h(
      "p",
      { class: "body", title: "click for related pills", onclick: () => toggleExpand(p.id) },
      highlight(p.body, hit?.matched || [])
    ),
    h(
      "div",
      { class: "foot" },
      p.source ? h("span", { class: "source" }, p.source) : null,
      ...p.tags.map((t) => h("button", { class: "ptag", type: "button", onclick: () => setQuery(`#${t} `) }, `#${t}`)),
      state.owner
        ? h(
            "span",
            { class: "actions" },
            h("button", { type: "button", onclick: () => startEdit(p.id) }, "edit"),
            h("button", { type: "button", class: "danger", onclick: () => removePill(p) }, "delete")
          )
        : null
    ),
    expanded ? renderRelated(p.id) : null
  );
  return h("article", { class: cls, "data-id": String(p.id) }, idx, content, renderGauge(p, hit));
}

function renderRelated(id: number): HTMLElement {
  const rel = state.related.get(id);
  const box = h("div", { class: "related" }, h("span", { class: "label" }, "related"));
  if (!rel) box.append(h("span", { class: "hint" }, "…"));
  else if (rel.length === 0) box.append(h("span", { class: "hint" }, "nothing close yet"));
  else
    for (const r of rel)
      box.append(
        h(
          "button",
          { type: "button", onclick: () => jumpTo(r.pill) },
          h("span", { class: "sim" }, r.similarity.toFixed(2)),
          h("span", {}, r.pill.body.length > 160 ? r.pill.body.slice(0, 157) + "…" : r.pill.body)
        )
      );
  return box;
}

function renderEditor(p: Pill): HTMLElement {
  const body = h("textarea", { maxlength: "2000" }) as HTMLTextAreaElement;
  body.value = p.body;
  const source = h("input", { placeholder: "source", maxlength: "200" }) as HTMLInputElement;
  source.value = p.source;
  const tags = h("input", { placeholder: "tags" }) as HTMLInputElement;
  tags.value = p.tags.join(", ");
  let priv = p.private;
  const privBtn = h("button", { type: "button", "aria-pressed": String(priv) }, priv ? "private" : "public");
  privBtn.addEventListener("click", () => {
    priv = !priv;
    privBtn.textContent = priv ? "private" : "public";
    privBtn.setAttribute("aria-pressed", String(priv));
  });
  const save = async () => {
    try {
      const { pill } = await api<{ pill: Pill }>(`/api/pills/${p.id}`, {
        method: "PATCH",
        json: { body: body.value, source: source.value, tags: tags.value, private: priv },
      });
      replacePill(pill);
      state.editing = null;
      render();
      toast("saved");
    } catch (e) {
      toast((e as Error).message, "error");
    }
  };
  body.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) save();
    if (e.key === "Escape") cancel();
  });
  const cancel = () => {
    state.editing = null;
    render();
  };
  queueMicrotask(() => body.focus());
  return h(
    "div",
    { class: "content editing" },
    body,
    h("div", { class: "edit-meta" }, source, tags),
    h(
      "div",
      { class: "foot" },
      h(
        "span",
        { class: "actions" },
        privBtn,
        h("button", { type: "button", onclick: cancel }, "cancel"),
        h("button", { type: "button", onclick: save }, "save ⌘↵")
      )
    )
  );
}

function emptyRow(title: string, sub: string) {
  return h(
    "div",
    { class: "row" },
    h("div", { class: "cell label" }, "∅"),
    h("div", { class: "cell empty" }, h("strong", {}, title), sub),
    h("div", { class: "cell" })
  );
}

function render() {
  const list = $("list");
  const nodes: HTMLElement[] = [];

  if (state.hits) {
    if (state.hits.length === 0) {
      nodes.push(emptyRow("No signal.", "Nothing matches. Describe the idea instead of the words."));
    }
    for (const hit of state.hits) nodes.push(renderPill(hit.pill, { hit }));
  } else {
    if (state.daily) nodes.push(renderPill(state.daily, { featured: true, label: "today" }));
    if (state.pills.length === 0) {
      nodes.push(
        emptyRow("Empty reel.", state.owner ? "Write the first pill above, or bulk import your notebook below." : "No pills yet.")
      );
    }
    for (const p of state.pills) nodes.push(renderPill(p));
    if (state.next) {
      nodes.push(
        h(
          "div",
          { class: "row" },
          h("div", { class: "cell label" }, "more"),
          h("button", { class: "more", type: "button", onclick: loadMore }, "load older reels ↓"),
          h("div", { class: "cell" })
        )
      );
    }
  }
  list.replaceChildren(...nodes);

  // Entry choreography only for fresh batches (boot, new search results, paging) —
  // never for incidental re-renders like toggling an editor.
  if (state.animate && !reducedMotion()) {
    stagger(nodes);
    nodes.slice(0, 14).forEach((n) => {
      const el = n.querySelector<HTMLElement>(".num");
      if (el?.dataset.num) scramble(el, el.dataset.num, 380);
    });
  }
  state.animate = false;

  const countText = state.total ? `${String(state.total).padStart(4, "0")} indexed` : "0000 indexed";
  const count = $("count");
  if (count.textContent !== countText) scramble(count, countText, 500);

  const big = $("status-big");
  const small = $("status-small");
  if (state.hits) {
    big.textContent = `${state.hits.length} hit${state.hits.length === 1 ? "" : "s"}`;
    const ms = state.latency;
    small.textContent = `${state.semantic ? "hyb" : "lex"} · ${ms < 1000 ? ms + "ms" : (ms / 1000).toFixed(1) + "s"}`;
  } else {
    big.replaceChildren(h("span", { class: "kbd" }, "/"));
    small.textContent = "ready";
  }
  const fix = state.hits ? state.corrected : null;
  $("fix-row").hidden = !fix;
  if (fix) {
    $("fix-to").textContent = fix.corrections.map((c) => c.to).join(" ");
    $("fix-raw").textContent = `search “${fix.corrections.map((c) => c.from).join(" ")}” instead`;
  }
  $("sb-hits").textContent = state.hits ? `${state.hits.length} hits` : `${state.total} pills`;
  $("sb-engine").textContent = state.hits ? (state.semantic ? "hybrid" : "lexical") : "idle";

  for (const id of ["import-row", "logout", "sb-owner"]) $(id).hidden = !state.owner;
  // While searching, results sit directly under the query.
  $("capture").hidden = !state.owner || state.hits !== null;
  $("notice").hidden = !(state.owner && state.unembedded > 0);
  $("notice-text").textContent = `${state.unembedded} pill${state.unembedded === 1 ? "" : "s"} not yet embedded — semantic search can't see ${state.unembedded === 1 ? "it" : "them"}.`;
}

async function renderTags() {
  try {
    const { tags } = await api<{ tags: { tag: string; count: number }[] }>("/api/tags");
    const strip = $("tags");
    const active = state.query.match(/#([\p{L}\p{N}_-]+)/u)?.[1];
    strip.replaceChildren(
      ...tags.slice(0, 40).map((t) =>
        h(
          "button",
          { type: "button", "aria-pressed": String(active === t.tag), onclick: () => setQuery(active === t.tag ? "" : `#${t.tag} `) },
          `#${t.tag}`,
          h("sup", {}, String(t.count))
        )
      )
    );
    $("tags-row").hidden = tags.length === 0;
  } catch {
    /* tags are decoration; never block the page */
  }
}

// ------------------------------------------------------------- actions

function replacePill(p: Pill) {
  const swap = (x: Pill) => (x.id === p.id ? p : x);
  state.pills = state.pills.map(swap);
  if (state.daily?.id === p.id) state.daily = p;
  if (state.hits) state.hits = state.hits.map((hit) => (hit.id === p.id ? { ...hit, pill: p } : hit));
}

function startEdit(id: number) {
  state.editing = id;
  render();
}

async function removePill(p: Pill) {
  if (!confirm(`Delete ${num(p.id)}?\n\n${p.body.slice(0, 200)}`)) return;
  try {
    await api(`/api/pills/${p.id}`, { method: "DELETE" });
    flash("danger");
    const row = document.querySelector(`.pill[data-id="${p.id}"]`);
    if (row && !reducedMotion()) {
      row.classList.add("leaving");
      await new Promise((r) => setTimeout(r, 380));
    }
    state.pills = state.pills.filter((x) => x.id !== p.id);
    if (state.hits) state.hits = state.hits.filter((x) => x.id !== p.id);
    if (state.daily?.id === p.id) state.daily = null;
    state.total--;
    render();
    renderTags();
    toast("deleted");
  } catch (e) {
    toast((e as Error).message, "error");
  }
}

async function toggleExpand(id: number) {
  if (window.getSelection()?.toString()) return; // user is selecting text, not clicking
  if (state.expanded.has(id)) state.expanded.delete(id);
  else {
    state.expanded.add(id);
    if (!state.related.has(id)) {
      api<{ related: { similarity: number; pill: Pill }[] }>(`/api/pills/${id}`)
        .then(({ related }) => {
          state.related.set(id, related);
          render();
        })
        .catch(() => state.related.set(id, []));
    }
  }
  render();
}

function jumpTo(p: Pill) {
  // Show the related pill at the top as if it were today's, then reveal its own neighbours.
  $<HTMLInputElement>("q").value = "";
  state.query = "";
  state.hits = null;
  state.daily = p;
  history.replaceState(null, "", `?p=${p.id}`);
  toggleExpand(p.id);
  window.scrollTo({ top: 0, behavior: "smooth" });
}

async function loadMore() {
  if (!state.next) return;
  const { pills, next } = await api<{ pills: Pill[]; next: number | null }>(`/api/pills?before=${state.next}`);
  state.pills.push(...pills);
  state.next = next;
  render();
  // Animate only the newly appended rows.
  const rows = [...document.querySelectorAll(".pill")].slice(-pills.length);
  stagger(rows);
}

// ---------------------------------------------------------- search

let searchTimer = 0;
let searchCtl: AbortController | null = null;
let lastSig = "";

function onQuery() {
  const q = $<HTMLInputElement>("q").value;
  if (q !== state.query) state.raw = false; // a new query gets correction again
  state.query = q;
  const url = q.trim() ? `?q=${encodeURIComponent(q)}` : location.pathname;
  history.replaceState(null, "", url);
  clearTimeout(searchTimer);
  if (!q.trim()) {
    searchCtl?.abort();
    $("list").classList.remove("scanning");
    if (state.hits) state.animate = true;
    state.hits = null;
    state.corrected = null;
    lastSig = "";
    render();
    renderTags();
    return;
  }
  // 160ms: fast enough to feel live, slow enough not to embed every keystroke.
  searchTimer = window.setTimeout(runSearch, 160);
}

async function runSearch() {
  searchCtl?.abort();
  const ctl = (searchCtl = new AbortController());
  const q = state.query;
  const list = $("list");
  list.classList.add("scanning");
  const t0 = performance.now();
  try {
    const res = await api<{ hits: Hit[]; semantic: boolean; corrected: typeof state.corrected }>(
      `/api/search?q=${encodeURIComponent(q)}${state.raw ? "&raw=1" : ""}`,
      { signal: ctl.signal }
    );
    if (q !== state.query) return; // stale
    state.latency = Math.round(performance.now() - t0);
    // Re-animate only when the result set actually changed (typing more letters often doesn't).
    const sig = res.hits.map((x) => x.id).join(",");
    state.animate = sig !== lastSig;
    lastSig = sig;
    state.hits = res.hits;
    state.semantic = res.semantic;
    state.corrected = res.corrected ?? null;
    render();
    renderTags();
  } catch (e) {
    if ((e as Error).name !== "AbortError") toast((e as Error).message, "error");
  } finally {
    if (ctl === searchCtl) list.classList.remove("scanning");
  }
}

// ---------------------------------------------------------- capture

function wireCapture() {
  const form = $<HTMLFormElement>("capture-form");
  const body = $<HTMLTextAreaElement>("c-body");
  const priv = $("c-private");
  const save = $<HTMLButtonElement>("c-save");
  const DRAFT = "pills:draft";

  // Drafts survive accidental tab closes — capture must never lose a thought.
  body.value = localStorage.getItem(DRAFT) || "";
  const chars = $("c-chars");
  const syncChars = () => (chars.textContent = `${body.value.length} / 2000`);
  syncChars();
  body.addEventListener("input", () => {
    localStorage.setItem(DRAFT, body.value);
    syncChars();
  });

  priv.addEventListener("click", () => {
    const on = priv.getAttribute("aria-pressed") !== "true";
    priv.setAttribute("aria-pressed", String(on));
    priv.textContent = on ? "private" : "public";
  });

  body.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) form.requestSubmit();
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!body.value.trim()) return;
    save.disabled = true;
    try {
      const { pill, embedded } = await api<{ pill: Pill; embedded: boolean }>("/api/pills", {
        method: "POST",
        json: {
          body: body.value,
          source: $<HTMLInputElement>("c-source").value,
          tags: $<HTMLInputElement>("c-tags").value,
          private: priv.getAttribute("aria-pressed") === "true",
        },
      });
      state.pills.unshift(pill);
      state.total++;
      if (!embedded) state.unembedded++;
      form.reset();
      localStorage.removeItem(DRAFT);
      priv.setAttribute("aria-pressed", "false");
      priv.textContent = "public";
      syncChars();
      flash("cut");
      render();
      const fresh = document.querySelector(`.pill[data-id="${pill.id}"]`);
      if (fresh) stagger([fresh]);
      renderTags();
      toast(`cut · saved ${num(pill.id)}`);
      body.focus();
    } catch (err) {
      toast((err as Error).message, "error");
    } finally {
      save.disabled = false;
    }
  });
}

async function reindexAll(onProgress?: (remaining: number) => void) {
  let remaining = state.unembedded || 1;
  let guard = 0;
  while (remaining > 0 && guard++ < 1000) {
    const r = await api<{ remaining: number; embedded: number }>("/api/reindex", { method: "POST" });
    remaining = r.remaining;
    state.unembedded = remaining;
    onProgress?.(remaining);
    if (r.embedded === 0) break;
  }
  render();
}

function wireOwnerTools() {
  $("fix-raw").addEventListener("click", () => {
    state.raw = true;
    runSearch();
  });

  $("reindex").addEventListener("click", async () => {
    try {
      await reindexAll((n) => ($("notice-text").textContent = `embedding… ${n} left`));
      toast("index complete");
    } catch (e) {
      toast((e as Error).message, "error");
    }
  });

  $("import-go").addEventListener("click", async () => {
    const text = $<HTMLTextAreaElement>("import-text").value;
    const pills = parseNotebook(text);
    const status = $("import-status");
    if (pills.length === 0) return void (status.textContent = "nothing to import");
    if (!confirm(`Import ${pills.length} pills?`)) return;
    try {
      let done = 0;
      for (let i = 0; i < pills.length; i += 500) {
        const r = await api<{ imported: number }>("/api/import", { method: "POST", json: { pills: pills.slice(i, i + 500) } });
        done += r.imported;
        status.textContent = `imported ${done}/${pills.length}`;
      }
      state.unembedded += done;
      $<HTMLTextAreaElement>("import-text").value = "";
      await reindexAll((n) => (status.textContent = `imported ${done} · embedding… ${n} left`));
      status.textContent = `imported ${done} ✓`;
      await boot();
    } catch (e) {
      status.textContent = (e as Error).message;
    }
  });

  const logout = (all: boolean) => async () => {
    if (all && !confirm("Log out on every device?")) return;
    await api(all ? "/api/auth/logout-all" : "/api/auth/logout", { method: "POST" }).catch(() => {});
    location.href = "/";
  };
  $("logout").addEventListener("click", logout(false));
  $("logout-all").addEventListener("click", logout(true));
}

// ------------------------------------------------------------- boot

async function boot() {
  const params = new URLSearchParams(location.search);
  const [me, list, daily] = await Promise.all([
    api<{ owner: boolean; total: number; unembedded?: number }>("/api/auth/me"),
    api<{ pills: Pill[]; next: number | null }>("/api/pills"),
    api<{ pill: Pill | null }>("/api/daily"),
  ]);
  state.owner = me.owner;
  state.total = me.total;
  state.unembedded = me.unembedded || 0;
  state.pills = list.pills;
  state.next = list.next;
  state.daily = daily.pill;

  const p = Number(params.get("p"));
  if (p) {
    try {
      const { pill, related } = await api<{ pill: Pill; related: { similarity: number; pill: Pill }[] }>(`/api/pills/${p}`);
      state.daily = pill;
      state.related.set(pill.id, related);
      state.expanded.add(pill.id);
    } catch {
      /* unknown id: fall back to the daily pill */
    }
  }
  state.animate = true;
  render();
  renderTags();

  const q = params.get("q");
  if (q) setQuery(q);
}

function wireKeys() {
  document.addEventListener("keydown", (e) => {
    const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      $("q").focus();
      return;
    }
    if (typing) {
      if (e.key === "Escape") {
        if (e.target === $("q")) setQuery("");
        else (e.target as HTMLElement).blur();
      }
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "/") {
      e.preventDefault();
      $("q").focus();
    } else if (e.key === "n" && state.owner) {
      e.preventDefault();
      $("c-body").focus();
    }
  });
}

/** vim-ish mode indicator: QUERY in search, INSERT in any text field, else NORMAL. */
function wireModes() {
  const mode = $("mode");
  const set = () => {
    const a = document.activeElement;
    const m = a === $("q") ? "QUERY" : a instanceof HTMLTextAreaElement || a instanceof HTMLInputElement ? "INSERT" : "NORMAL";
    if (mode.dataset.mode !== m) {
      mode.dataset.mode = m;
      mode.textContent = m;
    }
  };
  document.addEventListener("focusin", set);
  document.addEventListener("focusout", () => setTimeout(set, 0));
}

const meReady = api<{ owner: boolean; total: number }>("/api/auth/me").then((m) => m.total).catch(() => null);
bootFx(meReady);
startTimecode($("sb-tc"));
crosshair($("sb-xy"));
$("sb-date").textContent = fmtDate(Date.now());
wireModes();
$("q").addEventListener("input", onQuery);
wireCapture();
wireOwnerTools();
wireKeys();
boot().catch((e) => {
  $("list").replaceChildren(
    h("div", { class: "row" }, h("div", { class: "cell label" }, "error"), h("div", { class: "cell empty" }, `Couldn't reach the API: ${(e as Error).message}`))
  );
});
