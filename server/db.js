import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { ROOT } from '../lib/modules.js';

export const DB_PATH = process.env.PLACEPREP_DB || join(ROOT, 'data', 'placeprep.db');
mkdirSync(dirname(DB_PATH), { recursive: true });
export const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;
  -- Every connector link is one row. kind: pack (student), builder (expert), class (an expert's
  -- modules, shared with their students). The token is the secret part of the link.
  CREATE TABLE IF NOT EXISTS links (
    token       TEXT PRIMARY KEY,
    kind        TEXT NOT NULL CHECK (kind IN ('pack', 'builder', 'class')),
    label       TEXT,                      -- buyer email / order id / expert name
    owner_token TEXT,                      -- for class links: the expert's builder token
    revoked     INTEGER NOT NULL DEFAULT 0,
    month       TEXT,                      -- usage window, YYYY-MM
    uses        INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS expert_modules (
    owner_token TEXT NOT NULL,
    name        TEXT NOT NULL,
    description TEXT NOT NULL,
    skill_md    TEXT NOT NULL,
    refs        TEXT NOT NULL DEFAULT '{}',  -- JSON { "references/x.md": text }
    author      TEXT NOT NULL,
    updated_at  TEXT NOT NULL,
    PRIMARY KEY (owner_token, name)
  );
`);

const now = () => new Date().toISOString();
const newToken = (kind) => `${kind[0]}_${randomBytes(18).toString('base64url')}`;

// Module starts allowed per link per month. A class link is shared by a whole batch, so it gets more.
export const LIMITS = {
  pack: Number(process.env.LIMIT_PACK || 300),
  builder: Number(process.env.LIMIT_BUILDER || 300),
  class: Number(process.env.LIMIT_CLASS || 3000),
};

export function createLink(kind, label = null, ownerToken = null) {
  const token = newToken(kind);
  db.prepare('INSERT INTO links (token, kind, label, owner_token, created_at) VALUES (?,?,?,?,?)')
    .run(token, kind, label, ownerToken, now());
  return getLink(token);
}

export function getLink(token) {
  return db.prepare('SELECT * FROM links WHERE token = ?').get(token) || null;
}

export function listLinks() {
  return db.prepare('SELECT * FROM links ORDER BY created_at DESC').all();
}

export function revokeLink(token) {
  return db.prepare('UPDATE links SET revoked = 1 WHERE token = ?').run(token).changes > 0;
}

// Counts one use; returns false when the monthly limit is used up.
export function useLink(link) {
  const month = now().slice(0, 7);
  const uses = link.month === month ? link.uses : 0;
  if (uses >= LIMITS[link.kind]) return false;
  db.prepare('UPDATE links SET month = ?, uses = ? WHERE token = ?').run(month, uses + 1, link.token);
  return true;
}

export function classLinkFor(builderToken) {
  return db.prepare("SELECT * FROM links WHERE kind = 'class' AND owner_token = ? AND revoked = 0").get(builderToken)
    || createLink('class', null, builderToken);
}

export function rotateClassLink(builderToken) {
  db.prepare("UPDATE links SET revoked = 1 WHERE kind = 'class' AND owner_token = ?").run(builderToken);
  return createLink('class', null, builderToken);
}

export function saveExpertModule(ownerToken, { name, description, skill_md, refs, author }) {
  db.prepare(`INSERT INTO expert_modules (owner_token, name, description, skill_md, refs, author, updated_at)
              VALUES (?,?,?,?,?,?,?)
              ON CONFLICT (owner_token, name) DO UPDATE SET description = excluded.description,
                skill_md = excluded.skill_md, refs = excluded.refs, author = excluded.author, updated_at = excluded.updated_at`)
    .run(ownerToken, name, description, skill_md, JSON.stringify(refs || {}), author, now());
}

export function expertModules(ownerToken) {
  return db.prepare('SELECT * FROM expert_modules WHERE owner_token = ? ORDER BY name').all(ownerToken)
    .map((r) => ({ ...r, refs: JSON.parse(r.refs) }));
}

export function deleteExpertModule(ownerToken, name) {
  return db.prepare('DELETE FROM expert_modules WHERE owner_token = ? AND name = ?').run(ownerToken, name).changes > 0;
}
