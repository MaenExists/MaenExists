/**
 * Minimal structural types for the Cloudflare bindings we use. Declared here
 * (instead of pulling @cloudflare/workers-types) so the same code type-checks
 * against the node:sqlite test shim.
 */

export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  meta: { last_row_id?: number; changes?: number; [k: string]: unknown };
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run(): Promise<D1Result>;
}

export interface D1Database {
  prepare(sql: string): D1PreparedStatement;
  batch(statements: D1PreparedStatement[]): Promise<D1Result[]>;
}

export interface AiBinding {
  run(model: string, input: Record<string, unknown>): Promise<unknown>;
}

export interface Env {
  DB: D1Database;
  AI?: AiBinding;
  /** "pbkdf2_sha256$<iterations>$<salt_b64>$<hash_b64>" — generate with `npm run hash-password`. */
  ADMIN_PASSWORD_HASH?: string;
  /** Bearer token for the nightly GitHub backup job (GET /api/export). */
  EXPORT_TOKEN?: string;
  EMBED_MODEL?: string;
}

export interface Pill {
  id: number;
  body: string;
  source: string;
  tags: string[];
  private: boolean;
  createdAt: number;
  updatedAt: number;
}
