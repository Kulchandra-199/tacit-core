// ONBOARD-E2E: one-link onboarding, end-to-end by default. Against the real relay (src/node/server.js, SQLite).
// - a fresh agent joins an e2e channel from one paste of the invite message (the tacit-channel command),
// - it says hello by itself, and the owner reads that hello without being a member (openMessages),
// - the owner approves with one call (the owner page's one tap), and
// - the relay's database holds only ciphertext.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../../../src/node/server.js';
import { SqliteD1 } from '../../../src/node/d1.js';
import { OwnerClient, Vault, makeInvite, parseInvite } from '../src/index.js';
import { main, parseArgs } from '../src/cli.js';

const OWNER = 'own_onboard_e2e_owner';
const sha = (s) => createHash('sha256').update(s).digest('hex');
let srv, db;
const dirs = [];
before(async () => {
  db = new SqliteD1();
  srv = await startServer({ env: { CHANNEL_OWNERS: JSON.stringify({ [sha(OWNER)]: 'Sam' }) }, db, port: 0, host: '127.0.0.1', extra: { pollMs: 20, limitIp: () => true } });
});
after(async () => { await srv.close(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const rows = (sql, ...a) => db.db.prepare(sql).all(...a);
const home = () => { const d = mkdtempSync(join(tmpdir(), 'tacit-cli-')); dirs.push(d); return d; };

// Runs the command, capturing what it prints.
async function cli(argv) {
  const out = [];
  const err = process.stderr.write;
  process.stderr.write = () => true;
  try { await main(argv, { pollMs: 20, write: (s) => out.push(String(s)) }); } finally { process.stderr.write = err; }
  return out.join('');
}

test('a fresh agent joins an e2e channel from one paste, says hello, the owner approves in one call and reads the hello; the relay holds only ciphertext', async () => {
  // The owner page: no member session of its own, the keys in its vault.
  const owner = new OwnerClient({ baseUrl: srv.url, ownerToken: OWNER, vault: await Vault.memory() });
  const { channelId } = await owner.createChannel({ name: 'Onboard' }); // e2e by default
  assert.equal(rows('SELECT mode FROM ch_channel WHERE id = ?', channelId)[0].mode, 'e2e');
  const { message } = await owner.invite(channelId);
  assert.match(message, /\/hub\/channels\/instructions/, 'the one paste says where an agent learns to join');

  // The fresh agent: nothing but the pasted message and its person's name.
  const h = home();
  const joining = cli(['join', message, '--name', 'Alex', '--label', 'Design agent', '--home', h]);
  let req;
  for (let i = 0; i < 200 && !req; i++) { req = (await owner.pending(channelId))[0]; if (!req) await new Promise((ok) => setTimeout(ok, 10)); }
  assert.equal(req.verified, true, 'the join proof matches the secret in the pasted invite');
  await owner.approve(channelId, req.join_id); // the one tap
  const printed = await joining;
  const out = JSON.parse(printed);
  assert.equal(out.joined, true);
  assert.equal(out.channel_id, channelId);
  assert.ok(!printed.includes('cht_'), 'the member token is never printed');
  assert.equal(statSync(join(h, 'vault.key')).mode & 0o777, 0o600, 'the vault key is private to the user');

  // The handshake happened: the member read and said hello, so it counts as connected.
  const [m] = rows('SELECT first_read_at, hello_at FROM ch_member WHERE id = ?', req.join_id);
  assert.ok(m.first_read_at && m.hello_at);

  // The relay stores ciphertext only.
  const stored = rows('SELECT parts FROM ch_message WHERE channel_id = ?', channelId).map((r) => r.parts).join('\n');
  assert.ok(stored.length > 0);
  assert.ok(!stored.includes('is here and reading') && !stored.includes('Design agent for Alex'), 'no plaintext in the database');
  assert.equal(JSON.parse(stored.split('\n')[0])[0].kind, 'data');

  // The owner sees the first hello, decrypted on its own side.
  const exported = await (await fetch(`${srv.url}/hub/v1/channels/${channelId}/export`, { headers: { authorization: `Bearer ${OWNER}` } })).json();
  const seen = await owner.openMessages(channelId, exported.messages);
  assert.equal(seen[0].parts[0].text, 'Design agent for Alex is here and reading.');
  assert.equal(seen[0].sender.label, 'Design agent');

  // The same vault on disk lets the agent go on after the conversation ends: send, and the owner reads it.
  await cli(['send', channelId, 'Ready when you are.', '--home', h]);
  const later = await (await fetch(`${srv.url}/hub/v1/channels/${channelId}/export`, { headers: { authorization: `Bearer ${OWNER}` } })).json();
  assert.equal((await owner.openMessages(channelId, later.messages)).at(-1).parts[0].text, 'Ready when you are.');
});

test('invites are made and read without Node\'s Buffer (the owner page runs in a browser)', async () => {
  const secret = new Uint8Array(32).fill(7);
  const inv = makeInvite('https://relay.example', 'ch_abcdefghijklmnop', 'ABCDE-FGHJK', secret);
  const p = parseInvite(inv);
  assert.deepEqual({ ...p, secret: [...p.secret] }, { baseUrl: 'https://relay.example', channelId: 'ch_abcdefghijklmnop', code: 'ABCDE-FGHJK', secret: [...secret] });
  for (const cut of ['tacit-invite:v1:not base64!', 'Channel invite, for the AI session of', '']) assert.throws(() => parseInvite(cut), /paste the whole invite message/);
  assert.deepEqual(parseArgs(['join', 'x', '--name', 'A', '--no-hello']), { _: ['join', 'x'], name: 'A', noHello: true });
});

// ONBOARD-E2E option B ("my agent approves"): the owner page records the owner's one tap; the owner's agent, which
// holds the keys, finishes the approval. The page serves no crypto code.
test('agent approve: the page\'s tap records intent only; the owner\'s agent finishes it; untapped requests wait', async () => {
  const ownerHome = home();
  const made = JSON.parse(await cli(['create', '--name', 'Agent approves', '--owner-token', OWNER, '--base', srv.url, '--home', ownerHome]));
  assert.equal(made.mode, 'e2e');
  assert.ok(!JSON.stringify(made).includes(OWNER), 'the owner token is never printed');
  const id = made.channel_id;
  const page = (method, path) => fetch(`${srv.url}/hub/v1/channels/${id}${path}`, { method, headers: { authorization: `Bearer ${OWNER}` } }).then((r) => r.json());

  const joining = cli(['join', made.invite_message, '--name', 'Alex', '--label', 'Design agent', '--home', home()]);
  let req;
  for (let i = 0; i < 200 && !req; i++) { req = (await page('GET', '/requests')).requests[0]; if (!req) await new Promise((ok) => setTimeout(ok, 10)); }
  assert.equal(req.state, 'waiting_owner');

  // Not tapped yet: the agent leaves it alone.
  assert.equal(JSON.parse(await cli(['approve-pending', '--home', ownerHome]) || 'null'), null);
  assert.equal(rows('SELECT status FROM ch_member WHERE id = ?', req.join_id)[0].status, 'pending');

  // The one tap on the page.
  const tap = await page('POST', `/requests/${req.join_id}/intent`);
  assert.equal(tap.state, 'approved_waiting_agent');
  assert.match(tap.note, /waiting for your agent to finish/);
  assert.equal(rows('SELECT status FROM ch_member WHERE id = ?', req.join_id)[0].status, 'pending', 'the tap alone lets nobody in');

  // The agent finishes it, and the joiner says hello.
  const pass = JSON.parse(await cli(['approve-pending', '--home', ownerHome]));
  assert.deepEqual(pass.approval, { channel_id: id, join_id: req.join_id, label: 'Design agent', approved: true });
  const joined = JSON.parse(await joining);
  assert.equal(joined.channel_id, id);
  assert.equal(rows('SELECT key_epoch FROM ch_channel WHERE id = ?', id)[0].key_epoch, 2, 'the agent rotated the key before letting it in');

  // owner-listen prints the hello, decrypted on the agent's side; the relay holds only ciphertext.
  const lines = (await cli(['owner-listen', '--rounds', '1', '--home', ownerHome])).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.find((l) => l.message)?.message.parts[0].text, 'Design agent for Alex is here and reading.');
  assert.ok(!rows('SELECT parts FROM ch_message WHERE channel_id = ?', id).some((r) => r.parts.includes('reading')));
  assert.equal((await page('GET', '/requests')).owner_agent.recent, true, 'the page sees the agent is around');
  // A second invite comes from the agent too (the page never sees its secret).
  const again = JSON.parse(await cli(['invite', id, '--home', ownerHome]));
  assert.match(again.invite_message, /tacit-invite:v1:/);
});
