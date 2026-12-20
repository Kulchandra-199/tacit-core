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
  const made = JSON.parse(await cli(['create', '--name', 'No account', '--base', srv.url, '--home', ownerHome]));
  assert.equal(made.mode, 'e2e');
  assert.doesNotMatch(JSON.stringify(made), /cho_/, 'the no-account owner token stays in the vault');
  const id = made.channel_id;

  const joining = cli(['join', made.invite_message, '--name', 'Alex', '--label', 'Design agent', '--home', home()]);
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

  assert.deepEqual(JSON.parse(await cli(['approve', id, req.join_id, '--home', ownerHome])), { approved: true, channel_id: id, join_id: req.join_id });
  assert.equal(JSON.parse(await joining).channel_id, id);
  assert.equal(db.db.prepare('SELECT status FROM ch_member WHERE id = ?').get(req.join_id).status, 'active');
  await assert.rejects(cli(['approve', 'ch_notmine', 'x', '--home', ownerHome]), /a channel this vault created/);
});
