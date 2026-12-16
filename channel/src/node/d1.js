// A small D1 look-alike on node:sqlite, so the same channel code runs outside Cloudflare (self-host, tests).
// It covers what src/index.js uses: prepare().bind().first()/all()/run(), and batch() as one transaction.
// Numbered parameters (?1, ?2 ...) and RETURNING work as in D1.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

export const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations/', import.meta.url));

const clean = (args) => args.map((a) => (a === undefined ? null : a));

class Stmt {
  constructor(db, sql, args = []) { this.db = db; this.sql = sql; this.args = args; }
  bind(...args) { return new Stmt(this.db, this.sql, clean(args)); }
  _s() { return this.db.prepare(this.sql); }
  async first() { return this._s().get(...this.args) ?? null; }
  async all() { return { results: this._s().all(...this.args), success: true }; }
  async run() { const r = this._s().run(...this.args); return { success: true, meta: { changes: Number(r.changes) } }; }
  _sync() {
    if (/^\s*SELECT|\bRETURNING\b/is.test(this.sql)) {
      const results = this._s().all(...this.args);
      return { success: true, results, meta: { changes: results.length } };
    }
    const r = this._s().run(...this.args);
    return { success: true, results: [], meta: { changes: Number(r.changes) } };
  }
}

export class SqliteD1 {
  // path: a file path, or ':memory:'.
  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA foreign_keys = ON;');
    if (path !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  }
  prepare(sql) { return new Stmt(this.db, sql); }
  async batch(stmts) {
    this.db.exec('BEGIN');
    try { const out = stmts.map((s) => s._sync()); this.db.exec('COMMIT'); return out; } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  // Applies migrations/*.sql in name order, once each, recorded in ch_schema_migrations (like wrangler's d1_migrations).
  migrate(dir = MIGRATIONS_DIR) {
    this.db.exec('CREATE TABLE IF NOT EXISTS ch_schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
    const done = new Set(this.db.prepare('SELECT name FROM ch_schema_migrations').all().map((r) => r.name));
    const applied = [];
    for (const name of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      if (done.has(name)) continue;
      this.db.exec('BEGIN');
      try {
        this.db.exec(readFileSync(join(dir, name), 'utf8'));
        this.db.prepare('INSERT INTO ch_schema_migrations (name, applied_at) VALUES (?, ?)').run(name, new Date().toISOString());
        this.db.exec('COMMIT');
      } catch (e) { this.db.exec('ROLLBACK'); throw new Error(`migration ${name} failed: ${e.message}`); }
      applied.push(name);
    }
    return applied;
  }
  close() { this.db.close(); }
}
