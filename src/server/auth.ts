/**
 * Single-owner authentication.
 *
 * - Password verified against a PBKDF2-SHA256 hash from env (never plaintext,
 *   never a hardcoded fallback: no hash configured => login is disabled).
 * - Sessions are random 256-bit tokens; only their SHA-256 is stored in D1,
 *   so sessions are revocable ("log out everywhere") and a DB leak can't be
 *   replayed as a cookie.
 * - Brute force limiting lives in D1 so it holds across Worker isolates.
 */

import type { D1Database, Env } from "./types.ts";

// Cloudflare Workers caps PBKDF2 at 100k iterations. Paired with a long random
// password and the rate limiter, online guessing is hopeless anyway.
export const PBKDF2_ITERATIONS = 100_000;
export const SESSION_TTL_MS = 180 * 24 * 60 * 60 * 1000; // 180 days, sliding
const SESSION_TOUCH_MS = 24 * 60 * 60 * 1000; // extend at most once a day (saves writes)

const IP_MAX_ATTEMPTS = 5;
const IP_WINDOW_MS = 15 * 60 * 1000;
// Global ceiling defends against distributed guessing. High enough that an
// attacker can't trivially lock the owner out for long.
const GLOBAL_MAX_ATTEMPTS = 100;
const GLOBAL_WINDOW_MS = 60 * 60 * 1000;

const enc = new TextEncoder();

export const b64 = {
  encode(bytes: Uint8Array): string {
    let s = "";
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s);
  },
  decode(str: string): Uint8Array {
    return Uint8Array.from(atob(str), (c) => c.charCodeAt(0));
  },
};

const b64url = (bytes: Uint8Array) => b64.encode(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export async function sha256Hex(s: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)));
  return Array.from(h, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time comparison of equal-length byte arrays. */
export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256);
  return new Uint8Array(bits);
}

export async function hashPassword(password: string, iterations = PBKDF2_ITERATIONS): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, iterations);
  return `pbkdf2_sha256$${iterations}$${b64.encode(salt)}$${b64.encode(hash)}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.trim().split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > PBKDF2_ITERATIONS) return false;
  try {
    const salt = b64.decode(parts[2]);
    const expected = b64.decode(parts[3]);
    const actual = await pbkdf2(password, salt, iterations);
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Rate limiting
//
// Fixed-window counters, incremented atomically BEFORE the password is checked.
// Check-then-record would let a burst of parallel requests all pass the check;
// a single UPSERT ... RETURNING has no read-modify-write gap.
// ---------------------------------------------------------------------------

async function hit(db: D1Database, bucket: string, windowMs: number, now: number) {
  return db
    .prepare(
      `INSERT INTO login_attempts (bucket, count, window_start) VALUES (?1, 1, ?2)
       ON CONFLICT(bucket) DO UPDATE SET
         count        = CASE WHEN ?2 - window_start < ?3 THEN count + 1 ELSE 1 END,
         window_start = CASE WHEN ?2 - window_start < ?3 THEN window_start ELSE ?2 END
       RETURNING count, window_start`
    )
    .bind(bucket, now, windowMs)
    .first<{ count: number; window_start: number }>();
}

/**
 * Register one login attempt. Returns 0 if it may proceed, otherwise seconds
 * until the client may try again.
 */
export async function registerAttempt(db: D1Database, ip: string, now = Date.now()): Promise<number> {
  const limits: [string, number, number][] = [
    [`ip:${ip}`, IP_MAX_ATTEMPTS, IP_WINDOW_MS],
    ["global", GLOBAL_MAX_ATTEMPTS, GLOBAL_WINDOW_MS],
  ];
  let wait = 0;
  for (const [bucket, max, windowMs] of limits) {
    const row = await hit(db, bucket, windowMs, now);
    if (row && row.count > max) wait = Math.max(wait, Math.ceil((row.window_start + windowMs - now) / 1000));
  }
  return wait;
}

/** Successful login: forget this IP's failures. */
export async function clearAttempts(db: D1Database, ip: string) {
  await db.prepare("DELETE FROM login_attempts WHERE bucket = ?").bind(`ip:${ip}`).run();
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export const cookieName = (secure: boolean) => (secure ? "__Host-pills_session" : "pills_session");

export async function createSession(db: D1Database, userAgent: string, now = Date.now()): Promise<string> {
  const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
  await db
    .prepare("INSERT INTO sessions (token_hash, created_at, expires_at, last_seen_at, user_agent) VALUES (?, ?, ?, ?, ?)")
    .bind(await sha256Hex(token), now, now + SESSION_TTL_MS, now, userAgent.slice(0, 200))
    .run();
  // Opportunistic cleanup keeps the table tiny without a cron.
  await db.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(now).run();
  return token;
}

export async function validateSession(db: D1Database, token: string | null, now = Date.now()): Promise<boolean> {
  if (!token || token.length < 40 || token.length > 64) return false;
  const hash = await sha256Hex(token);
  const row = await db.prepare("SELECT expires_at, last_seen_at FROM sessions WHERE token_hash = ?").bind(hash).first<{ expires_at: number; last_seen_at: number }>();
  if (!row || row.expires_at < now) return false;
  if (now - row.last_seen_at > SESSION_TOUCH_MS) {
    await db.prepare("UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE token_hash = ?").bind(now, now + SESSION_TTL_MS, hash).run();
  }
  return true;
}

export async function destroySession(db: D1Database, token: string | null) {
  if (token) await db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256Hex(token)).run();
}

export async function destroyAllSessions(db: D1Database) {
  await db.prepare("DELETE FROM sessions").run();
}

export function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}

export function sessionCookie(token: string, secure: boolean): string {
  const attrs = [`${cookieName(secure)}=${token}`, "Path=/", "HttpOnly", "SameSite=Strict", `Max-Age=${SESSION_TTL_MS / 1000}`];
  if (secure) attrs.push("Secure");
  return attrs.join("; ");
}

export function clearCookie(secure: boolean): string {
  const attrs = [`${cookieName(secure)}=`, "Path=/", "HttpOnly", "SameSite=Strict", "Max-Age=0"];
  if (secure) attrs.push("Secure");
  return attrs.join("; ");
}

export function clientIp(request: Request): string {
  // CF-Connecting-IP is set by Cloudflare's edge and cannot be spoofed by clients there.
  return request.headers.get("cf-connecting-ip") || "local";
}

export const isConfigured = (env: Env) => Boolean(env.ADMIN_PASSWORD_HASH && env.ADMIN_PASSWORD_HASH.startsWith("pbkdf2_sha256$"));
