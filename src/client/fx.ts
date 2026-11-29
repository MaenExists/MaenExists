/**
 * Cinematic / instrument effects. Pure presentation — nothing here touches
 * data. Every effect is skipped under prefers-reduced-motion.
 */

export const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const finePointer = () => window.matchMedia("(pointer: fine)").matches;

const GLYPHS = "▮▯░▒█/\\<>_-=+*#%01";

/**
 * Decode effect: characters resolve left-to-right out of noise.
 * Uses textContent only (safe for user text). Cancels any previous run on el.
 */
const running = new WeakMap<Element, number>();
export function scramble(el: HTMLElement, text: string, duration = 420) {
  const prev = running.get(el);
  if (prev) cancelAnimationFrame(prev);
  if (reducedMotion() || text.length > 120) {
    el.textContent = text;
    return;
  }
  const start = performance.now();
  const tick = (now: number) => {
    const t = Math.min(1, (now - start) / duration);
    const settled = Math.floor(text.length * t);
    let out = text.slice(0, settled);
    for (let i = settled; i < text.length; i++) {
      out += text[i] === " " ? " " : GLYPHS[(Math.random() * GLYPHS.length) | 0];
    }
    el.textContent = out;
    if (t < 1) running.set(el, requestAnimationFrame(tick));
    else running.delete(el);
  };
  running.set(el, requestAnimationFrame(tick));
}

/** SMPTE-style timecode since page load, 24 fps: HH:MM:SS:FF. */
export function startTimecode(el: HTMLElement) {
  const t0 = performance.now();
  const pad = (n: number) => String(n).padStart(2, "0");
  const update = () => {
    const ms = performance.now() - t0;
    const s = Math.floor(ms / 1000);
    const ff = Math.floor((ms % 1000) / (1000 / 24));
    el.textContent = `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}:${pad(ff)}`;
  };
  update();
  // 1 fps is enough when motion is reduced; otherwise ~24 fps for the frame digits.
  setInterval(update, reducedMotion() ? 1000 : 1000 / 24);
}

/** Full-viewport crosshair that tracks the pointer + coordinate readout. */
export function crosshair(readout: HTMLElement | null) {
  if (!finePointer()) return;
  const v = document.createElement("div");
  const h = document.createElement("div");
  v.className = "xhair xhair-v";
  h.className = "xhair xhair-h";
  document.body.append(v, h);
  let x = 0;
  let y = 0;
  let queued = false;
  const pad = (n: number) => String(Math.max(0, Math.round(n))).padStart(4, "0");
  window.addEventListener(
    "pointermove",
    (e) => {
      x = e.clientX;
      y = e.clientY;
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        v.style.transform = `translateX(${x}px)`;
        h.style.transform = `translateY(${y}px)`;
        if (readout) readout.textContent = `X ${pad(x)} Y ${pad(y + window.scrollY)}`;
      });
    },
    { passive: true }
  );
  document.addEventListener("pointerleave", () => document.body.classList.add("xhair-off"));
  document.addEventListener("pointerenter", () => document.body.classList.remove("xhair-off"));
}

/** One-frame "cut" flash (saves, deletes). */
export function flash(kind: "cut" | "danger" = "cut") {
  if (reducedMotion()) return;
  const f = document.createElement("div");
  f.className = `flash flash-${kind}`;
  document.body.append(f);
  f.addEventListener("animationend", () => f.remove());
}

/**
 * Boot sequence + letterbox open, once per browser session.
 * `count` resolves when the corpus size is known; lines wait for it briefly.
 */
export async function boot(count: Promise<number | null>) {
  if (reducedMotion() || sessionStorage.getItem("booted")) return;
  sessionStorage.setItem("booted", "1");

  const overlay = document.createElement("div");
  overlay.className = "boot";
  overlay.setAttribute("aria-hidden", "true");
  const top = document.createElement("div");
  const bottom = document.createElement("div");
  top.className = "boot-bar boot-top";
  bottom.className = "boot-bar boot-bottom";
  const log = document.createElement("pre");
  log.className = "boot-log";
  overlay.append(top, bottom, log);
  document.body.append(overlay);

  let skipped = false;
  const skip = () => (skipped = true);
  window.addEventListener("keydown", skip, { once: true });
  window.addEventListener("pointerdown", skip, { once: true });
  const wait = (ms: number) => new Promise((r) => setTimeout(r, skipped ? 0 : ms));

  const n = await Promise.race([count, new Promise<null>((r) => setTimeout(() => r(null), 500))]);
  const lines = [
    "MAENEXISTS ── REEL 01",
    "SOME PILLS I LIKE",
    "",
    "> mount pills.db ............ ok",
    "> load index · bm25f ........ ok",
    "> embeddings · bge-m3 ....... ok",
    `> ${n == null ? "corpus" : String(n).padStart(4, "0") + " pills"} ................ ready`,
  ];
  for (const line of lines) {
    log.textContent += line + "\n";
    await wait(line ? 90 : 40);
  }
  await wait(220);
  overlay.classList.add("open");
  await new Promise((r) => setTimeout(r, skipped ? 0 : 700));
  overlay.remove();
}

/** Assign stagger indices and the entry class so rows wipe in sequentially. */
export function stagger(nodes: Element[], max = 14) {
  if (reducedMotion()) return;
  nodes.forEach((n, i) => {
    if (!(n instanceof HTMLElement)) return;
    n.style.setProperty("--i", String(Math.min(i, max)));
    n.classList.add("enter");
    n.addEventListener("animationend", () => n.classList.remove("enter"), { once: true });
  });
}
