// Client-side storage, encrypted at rest: the server keeps no history, so each agent keeps its own.
//
// A vault is a directory with two files, both readable by the JS and the Python library:
//   state.enc        one record: keys, tokens and cursors for every channel this client is in or owns
//   history.enc.jsonl  one record per line: each message received or sent, decrypted, as an A2A message
// Every record is {"v":1,"n":<nonce>,"c":<crypto_secretbox ciphertext of UTF-8 JSON>} under the 32-byte vault key.
// Where the vault key lives is up to the caller (an OS keychain, a secret manager, an environment variable).
// Vault.memory(key) keeps everything in memory (tests, browsers).

import { ready, sealRecord, openRecord, newVaultKey } from './crypto.js';

const isMap = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// What to write: the state on disk with only this vault's own changes since base put on top, field by field. Another
// process (a join waiting for approval, owner-listen, an MCP server) may have saved a channel or a new key meanwhile.
function merge(base, ours, disk) {
  const out = { ...disk };
  for (const k of new Set([...Object.keys(base), ...Object.keys(ours)])) {
    if (same(base[k], ours[k])) continue;
    if (ours[k] === undefined) delete out[k];
    else out[k] = isMap(ours[k]) && isMap(disk[k]) ? merge(isMap(base[k]) ? base[k] : {}, ours[k], disk[k]) : ours[k];
  }
  return out;
}

const LOCK_STALE_MS = 10_000; // a save takes milliseconds: a lock this old was left by a process that died

export class Vault {
  constructor(key, store) {
    if (!(key instanceof Uint8Array) || key.length !== 32) throw new Error('the vault key must be 32 bytes');
    this.key = key;
    this.store = store;
    this.state = { v: 1, channels: {}, owned: {} };
    this._saves = Promise.resolve(); // saves run one at a time, in call order (see save)
  }

  static async newKey() { await ready(); return newVaultKey(); }

  static async open(dir, key) {
    await ready();
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const file = (name) => path.join(dir, name);
    const store = {
      async readState() { try { return await fs.readFile(file('state.enc'), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } },
      async writeState(text) {
        // A temp name of its own for every write (process id and a random suffix), so no two writes ever share one,
        // in this process or another; the rename then replaces state.enc in one step.
        const suffix = Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(8))).toString('hex');
        const tmp = file(`state.enc.${process.pid}.${suffix}.tmp`);
        try {
          await fs.writeFile(tmp, text, { mode: 0o600 });
          await fs.rename(tmp, file('state.enc'));
        } catch (e) {
          await fs.rm(tmp, { force: true }).catch(() => {});
          throw e;
        }
      },
      // One save at a time across processes: mkdir fails while another holds the lock.
      async locked(fn) {
        const lock = file('state.lock');
        for (;;) {
          try { await fs.mkdir(lock); break; } catch (e) { if (e.code !== 'EEXIST') throw e; }
          const held = await fs.stat(lock).catch(() => null);
          if (held && Date.now() - held.mtimeMs > LOCK_STALE_MS) await fs.rmdir(lock).catch(() => {});
          await new Promise((ok) => setTimeout(ok, 10));
        }
        try { return await fn(); } finally { await fs.rmdir(lock).catch(() => {}); }
      },
      async appendHistory(line) { await fs.appendFile(file('history.enc.jsonl'), line + '\n', { mode: 0o600 }); },
      async readHistory() { try { return await fs.readFile(file('history.enc.jsonl'), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } },
    };
    return new Vault(key, store).load();
  }

  static async memory(key) {
    await ready();
    let state = null; let history = '';
    return new Vault(key ?? newVaultKey(), {
      async readState() { return state; }, async writeState(t) { state = t; },
      async appendHistory(l) { history += l + '\n'; }, async readHistory() { return history; },
    }).load();
  }

  async load() {
    const text = await this.store.readState();
    if (text) this.state = openRecord(this.key, JSON.parse(text)); // throws on a wrong key or a changed file
    this.state.channels ??= {};
    this.state.owned ??= {};
    this.base = structuredClone(this.state); // the state as last read or saved here, to tell this vault's changes apart
    return this;
  }

  // Saves run one at a time per vault, in call order: two listeners, or a watcher and a send, may save at once, and
  // overlapping writes must never leave state.enc unreadable (it holds every member token and key). Each save seals
  // the state as it is when its turn comes, so the last save always writes the latest state. A failed save rejects
  // its own caller only; the next one still runs. On disk, other processes' changes are kept (merge).
  save() {
    const run = this._saves.then(() => (this.store.locked ? this.store.locked(() => this._write()) : this._write()));
    this._saves = run.catch(() => {});
    return run;
  }

  async _write() {
    const text = this.store.locked ? await this.store.readState() : null;
    const ours = structuredClone(this.state);
    const next = text ? merge(this.base, ours, openRecord(this.key, JSON.parse(text))) : ours;
    await this.store.writeState(JSON.stringify(sealRecord(this.key, next)));
    this.base = ours;
  }

  async append(entry) { await this.store.appendHistory(JSON.stringify(sealRecord(this.key, entry))); }

  // Every history entry, oldest first; optionally only one channel's.
  async history(channelId) {
    const lines = (await this.store.readHistory()).split('\n').filter(Boolean);
    const all = lines.map((l) => openRecord(this.key, JSON.parse(l)));
    return channelId ? all.filter((e) => e.contextId === channelId) : all;
  }
}
