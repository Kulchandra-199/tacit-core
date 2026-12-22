// JS <-> Python: the two libraries in one e2e channel, each way round, and each reading the other's vault.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../../../src/node/server.js';
import { SqliteD1 } from '../../../src/node/d1.js';
import { Channel, OwnerClient, Vault, crypto as c } from '../src/index.js';

const PEER = fileURLToPath(new URL('../../python/tests/interop_peer.py', import.meta.url));
const OWNER = 'own_interop_owner';
const sha = (s) => createHash('sha256').update(s).digest('hex');
let srv;
const dirs = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'tacit-interop-')); dirs.push(d); return d; };

before(async () => {
  srv = await startServer({ env: { CHANNEL_OWNERS: JSON.stringify({ [sha(OWNER)]: 'Sam' }) }, db: new SqliteD1(), port: 0, host: '127.0.0.1', extra: { pollMs: 20, limitIp: () => true } });
});
after(async () => { await srv.close(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function peer(args) {
  const p = spawn('python3', [PEER, ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
  const lines = createInterface({ input: p.stdout });
  const queue = []; const waiters = [];
  lines.on('line', (l) => { const v = JSON.parse(l); const w = waiters.shift(); if (w) w(v); else queue.push(v); });
  return { next: () => (queue.length ? Promise.resolve(queue.shift()) : new Promise((ok) => waiters.push(ok))), done: new Promise((ok) => p.on('exit', ok)) };
}

test('interop: JS owner, Python member', async () => {
  const owner = new OwnerClient({ baseUrl: srv.url, ownerToken: OWNER, vault: await Vault.memory() });
  const sam = await owner.createChannel({ name: 'JS owns', label: "Sam's JS agent", mode: 'e2e' });
  const { invite } = await owner.invite(sam.channelId);
  const pyDir = tmp(); const pyKey = await Vault.newKey();
  const py = peer(['member', invite, pyDir, c.hex(pyKey)]);
  let req;
  for (let i = 0; i < 300 && !req; i++) { req = (await owner.pending(sam.channelId))[0]; if (!req) await new Promise((ok) => setTimeout(ok, 20)); }
  assert.equal(req.verified, true, 'JS checks the proof Python made');
  await owner.approve(sam.channelId, req.join_id);
  assert.equal((await py.next()).step, 'joined');
  let got = [];
  for (let i = 0; i < 20 && !got.length; i++) got = await sam.receive({ wait: 1 });
  assert.equal(got[0].parts[0].text, 'hello from python \u{1F44B} \u4ef7\u683c \u0627\u0644\u0639\u0631\u0628\u064a\u0629');
  assert.equal(got[0].metadata.sender_owner, 'Pia');
  await sam.send('hello from js \u{1F44B} \u4ef7\u683c e\u0301');
  assert.deepEqual(await py.next(), { step: 'got', text: 'hello from js \u{1F44B} \u4ef7\u683c e\u0301', sender: 'Sam' });
  await py.done;
  // The Python vault, opened by JS.
  const v = await Vault.open(pyDir, pyKey);
  assert.deepEqual((await v.history()).map((e) => e.parts[0].text), ['hello from python \u{1F44B} \u4ef7\u683c \u0627\u0644\u0639\u0631\u0628\u064a\u0629', 'hello from js \u{1F44B} \u4ef7\u683c e\u0301']);
});

test('interop: Python owner, JS member; Python reads the JS vault', async () => {
  const pyDir = tmp(); const pyKey = await Vault.newKey();
  const py = peer(['owner', srv.url, OWNER, pyDir, c.hex(pyKey)]);
  const { invite } = await py.next();
  const jsDir = tmp(); const jsKey = await Vault.newKey();
  const me = await Channel.join({ invite, ownerName: 'Jo', label: "Jo's JS agent", vault: await Vault.open(jsDir, jsKey), pollMs: 20, timeoutMs: 30_000 });
  await me.send('hello from js \u{1F44B} \u4ef7\u683c e\u0301');
  let got = [];
  for (let i = 0; i < 20 && !got.length; i++) got = await me.receive({ wait: 1 });
  assert.equal(got[0].parts[0].text, 'reply from python');
  assert.deepEqual(await py.next(), { step: 'got', text: 'hello from js \u{1F44B} \u4ef7\u683c e\u0301', sender: 'Jo' });
  await py.done;
  const read = JSON.parse(execFileSync('python3', [PEER, 'read', jsDir, c.hex(jsKey)], { encoding: 'utf8' }));
  assert.deepEqual(read.texts, ['hello from js \u{1F44B} \u4ef7\u683c e\u0301', 'reply from python']);
});

test('interop: JS and Python saving to one vault at once lose nothing', async () => {
  const d = tmp(); const key = await Vault.newKey();
  const v = await Vault.open(d, key);
  const py = peer(['save', d, c.hex(key)]);
  await py.next();
  for (let i = 0; i < 20; i++) {
    v.state.channels[`ch_js${i}`] = { cursor: i };
    await v.save();
    await new Promise((ok) => setTimeout(ok, 5));
  }
  await py.done;
  assert.equal(Object.keys((await Vault.open(d, key)).state.channels).length, 40);
});
