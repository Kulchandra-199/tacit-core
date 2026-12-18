// OWNER-LINK on the client: tacit-channel link gets an owner credential for the person's account and keeps it in the
// vault, never printed; create then makes the channel under that owner, not as a no-account channel. The link routes
// are the host's (tacitme: server/channel-host.js), so a small stand-in answers them here exactly as tacitme does and
// hands out an owner token the real relay (src/node/server.js) knows; every other call goes to the real relay.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../../../src/node/server.js';
import { SqliteD1 } from '../../../src/node/d1.js';
import { OwnerClient, Vault } from '../src/index.js';
import { main } from '../src/cli.js';

const LINKED = 'own_linked_account_credential';
const sha = (s) => createHash('sha256').update(s).digest('hex');
let srv, db;
const dirs = [];
before(async () => {
  db = new SqliteD1();
  srv = await startServer({ env: { CHANNEL_OWNERS: JSON.stringify({ [sha(LINKED)]: 'Nia' }) }, db, port: 0, host: '127.0.0.1', extra: { pollMs: 20, limitIp: () => true } });
});
after(async () => { await srv.close(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const home = () => { const d = mkdtempSync(join(tmpdir(), 'tacit-link-')); dirs.push(d); return d; };

// The host's link routes, as tacitme answers them; the person approves after `polls` pending answers.
function host({ polls = 2, outcome = 'approve' } = {}) {
  const seen = { started: null, polled: 0 };
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    if (path === '/hub/v1/channels/owner-link') {
      seen.started = JSON.parse(init.body);
      return json(201, { user_code: 'BCDF-GHJK', verification_url: `${srv.url}/hub/link?code=BCDF-GHJK`, expires_in: 600, interval: 5, device_code: 'chd_device' });
    }
    if (path === '/hub/v1/channels/owner-link/token') {
      assert.equal(JSON.parse(init.body).device_code, 'chd_device');
      if (++seen.polled <= polls) return json(200, { status: 'pending', interval: 5 });
      if (outcome !== 'approve') return json(410, { error: 'Your person declined this link. Run tacit-channel link again for a new code.' });
      return json(200, { status: 'approved', expires_at: '2027-03-18T00:00:00.000Z', owner_token: LINKED, owner_token_note: 'keep it' });
    }
    return fetch(url, init);
  };
  return { fetch: fetchImpl, seen };
}

async function cli(argv, fetchImpl) {
  const out = [];
  const err = process.stderr.write;
  process.stderr.write = () => true;
  try { await main(argv, { pollMs: 5, fetch: fetchImpl, write: (s) => out.push(String(s)) }); } finally { process.stderr.write = err; }
  return out.join('');
}

test('link: prints only the URL and code, keeps the credential in the vault, and create makes the channel on the account', async () => {
  const h = home();
  const { fetch: f, seen } = host();
  const printed = await cli(['link', '--label', 'Laptop agent', '--base', srv.url, '--home', h], f);
  assert.ok(!printed.includes(LINKED) && !printed.includes('chd_device'), 'neither the credential nor the device code is printed');
  const [first, last] = printed.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(first.link, { url: `${srv.url}/hub/link?code=BCDF-GHJK`, code: 'BCDF-GHJK', expires_in_minutes: 10 });
  assert.equal(last.linked, true);
  assert.equal(seen.started.label, 'Laptop agent');
  assert.equal(seen.polled, 3, 'it waited for the approval');
  for (const f of readdirSync(h, { recursive: true, withFileTypes: true }).filter((x) => x.isFile())) {
    assert.ok(!readFileSync(join(f.parentPath, f.name), 'utf8').includes(LINKED), `${f.name} holds it encrypted only`);
  }

  // create, with no --owner-token: the channel is the account's (the relay knows the owner), not a no-account one.
  const made = JSON.parse(await cli(['create', '--name', 'Linked', '--base', srv.url, '--home', h], f));
  assert.ok(!JSON.stringify(made).includes(LINKED));
  assert.equal(db.db.prepare('SELECT owner_ref FROM ch_channel WHERE id = ?').get(made.channel_id).owner_ref, `key:${sha(LINKED).slice(0, 16)}`);
  // approve-pending finds the channel's owner token through the link.
  assert.equal(await cli(['approve-pending', '--home', h], f), '');
});

test('link: a declined or expired code fails with the host\'s reason, and nothing is stored', async () => {
  const vault = await Vault.memory();
  const { fetch: f } = host({ polls: 0, outcome: 'decline' });
  await assert.rejects(OwnerClient.link({ baseUrl: srv.url, vault, fetch: f, pollMs: 1 }), (e) => e.status === 410 && /declined/.test(e.message));
  assert.equal(vault.state.links, undefined);
  assert.equal(new OwnerClient({ baseUrl: srv.url, ownerToken: '', vault }).token, '');
});

test('link: a relay that does not offer linking says so', async () => {
  await assert.rejects(OwnerClient.link({ baseUrl: srv.url, vault: await Vault.memory(), pollMs: 1 }), /does not offer owner linking/);
});
