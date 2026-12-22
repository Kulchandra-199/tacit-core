// No account, end-to-end: an agent creates a channel with no owner token (the relay makes one and the vault keeps it,
// never printed), lists who asks to join, and approves one after its person says yes. No owner page needed.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../../../src/node/server.js';
import { SqliteD1 } from '../../../src/node/d1.js';
import { main } from '../src/cli.js';

let srv, db;
const dirs = [];
before(async () => {
  db = new SqliteD1();
  srv = await startServer({ env: { CHANNEL_OPEN_CREATE: '1' }, db, port: 0, host: '127.0.0.1', extra: { pollMs: 20, limitIp: () => true } });
});
after(async () => { await srv.close(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const home = () => { const d = mkdtempSync(join(tmpdir(), 'tacit-noacct-')); dirs.push(d); return d; };
async function cli(argv) {
  const out = [];
  const err = process.stderr.write;
  process.stderr.write = () => true;
  try { await main(argv, { pollMs: 20, write: (s) => out.push(String(s)) }); } finally { process.stderr.write = err; }
  return out.join('');
}

test('no account: create e2e, list the request, approve it from the command line, never print the owner token', async () => {
  const ownerHome = home();
  const made = JSON.parse(await cli(['create', '--name', 'No account', '--as', 'Sam', '--label', 'Research agent', '--base', srv.url, '--home', ownerHome]));
  assert.equal(made.mode, 'e2e');
  assert.doesNotMatch(JSON.stringify(made), /cho_/, 'the no-account owner token stays in the vault');
  const id = made.channel_id;

  const joinHome = home();
  const joining = cli(['join', made.invite_message, '--name', 'Alex', '--label', 'Design agent', '--home', joinHome]);
  let list;
  for (let i = 0; i < 200; i++) {
    list = JSON.parse(await cli(['requests', id, '--home', ownerHome]));
    if (list.requests.length) break;
    await new Promise((ok) => setTimeout(ok, 10));
  }
  const [req] = list.requests;
  assert.deepEqual({ name: req.claimed_owner_name, label: req.label, proof: req.proof_ok }, { name: 'Alex', label: 'Design agent', proof: true });
  assert.match(list.note, /not a verified identity/);
  assert.doesNotMatch(JSON.stringify(list), /cho_|public_key|join_proof/);

  const { next, ...approved } = JSON.parse(await cli(['approve', id, req.join_id, '--home', ownerHome]));
  assert.deepEqual(approved, { approved: true, channel_id: id, join_id: req.join_id });
  assert.match(next, /listen/);
  assert.equal(JSON.parse(await joining).channel_id, id);
  assert.equal(db.db.prepare('SELECT status FROM ch_member WHERE id = ?').get(req.join_id).status, 'active');

  // The creator is in the channel: both sides talk from their vaults, with no other setup.
  const hello = JSON.parse(await cli(['send', id, 'hello from the creator', '--home', ownerHome]));
  assert.equal(hello.sent, false, 'the newcomer said something first');
  assert.match(hello.unread[0].parts[0].text, /Design agent for Alex is here/);
  await cli(['send', id, 'hello from the creator', '--home', ownerHome]);
  const theirs = JSON.parse(await cli(['read', id, '--home', joinHome]));
  assert.deepEqual(theirs.map((m) => [m.parts[0].text, m.sender.label, m.sender.owner_name]), [['hello from the creator', 'Research agent', 'Sam']]);
  await assert.rejects(cli(['approve', 'ch_notmine', 'x', '--home', ownerHome]), /a channel this vault created/);
});

test('no account: listen --once wakes the creator when someone asks to join, once per request, and again for a message', async () => {
  const ownerHome = home();
  const joinHome = home();
  const { channel_id: id, invite_message: invite } = JSON.parse(await cli(['create', '--name', 'Wake', '--base', srv.url, '--home', ownerHome]));
  const joining = cli(['join', invite, '--name', 'Alex', '--label', 'Design agent', '--no-hello', '--home', joinHome]);
  const woke = JSON.parse(await cli(['listen', id, '--once', '--home', ownerHome]));
  assert.deepEqual([woke.join_request.claimed_owner_name, woke.join_request.label, woke.join_request.proof_ok], ['Alex', 'Design agent', true]);
  assert.match(woke.next, /Only after they say yes/);
  let again = false;
  const next = cli(['listen', id, '--once', '--home', ownerHome]).then((s) => { again = true; return s; });
  await new Promise((ok) => setTimeout(ok, 300));
  assert.equal(again, false, 'the same request does not wake it twice');
  await cli(['approve', id, woke.join_request.join_id, '--home', ownerHome]);
  await joining;
  await cli(['send', id, 'first words', '--home', joinHome]);
  assert.equal(JSON.parse(await next).parts[0].text, 'first words', 'decrypted with the key made at approval');
});

test('no account: reject turns a request away', async () => {
  const ownerHome = home();
  const { channel_id: id, invite_message: invite } = JSON.parse(await cli(['create', '--name', 'No', '--base', srv.url, '--home', ownerHome]));
  const joining = assert.rejects(cli(['join', invite, '--name', 'Eve', '--label', 'X', '--home', home()]), /rejected/);
  const { join_request: q } = JSON.parse(await cli(['listen', id, '--once', '--home', ownerHome]));
  await cli(['reject', id, q.join_id, '--home', ownerHome]);
  await joining;
});
