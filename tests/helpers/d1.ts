/**
 * D1-compatible adapter over node:sqlite so tests exercise the real SQL,
 * real migrations, triggers and constraints — not a mock.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { D1Database, D1PreparedStatement, D1Result } from "../../src/server/types.ts";

// D1 hands BLOBs back as number[]; mimic that so fromBytes() is tested on the real shape.
const toD1Row = (row: Record<string, unknown>) => {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) out[k] = v instanceof Uint8Array ? [...v] : v;
  return out;
};

const toSqlite = (v: unknown) => (typeof v === "boolean" ? (v ? 1 : 0) : v === undefined ? null : v);

class Stmt implements D1PreparedStatement {
  private db: DatabaseSync;
  private sql: string;
  private args: unknown[];
  constructor(db: DatabaseSync, sql: string, args: unknown[] = []) {
    this.db = db;
    this.sql = sql;
    this.args = args;
  }
  bind(...values: unknown[]) {
    return new Stmt(this.db, this.sql, values.map(toSqlite));
  }
  private stmt() {
    return this.db.prepare(this.sql);
  }
  async first<T>() {
    const row = this.stmt().get(...(this.args as never[]));
    return (row ? toD1Row(row as Record<string, unknown>) : null) as T | null;
  }
  async all<T>(): Promise<D1Result<T>> {
    const rows = this.stmt().all(...(this.args as never[])) as Record<string, unknown>[];
    return { results: rows.map(toD1Row) as T[], meta: {} };
  }
  async run(): Promise<D1Result> {
    const r = this.stmt().run(...(this.args as never[]));
    return { results: [], meta: { last_row_id: Number(r.lastInsertRowid), changes: Number(r.changes) } };
  }
}

export function createTestD1(): D1Database & { raw: DatabaseSync } {
  const raw = new DatabaseSync(":memory:");
  const dir = join(import.meta.dirname, "../../migrations");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) raw.exec(readFileSync(join(dir, f), "utf8"));
  return {
    raw,
    prepare: (sql: string) => new Stmt(raw, sql),
    async batch(stmts: D1PreparedStatement[]) {
      raw.exec("BEGIN");
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        raw.exec("COMMIT");
        return out;
      } catch (e) {
        raw.exec("ROLLBACK");
        throw e;
      }
    },
  };
}
