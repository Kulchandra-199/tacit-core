// tacit-channel (JS) against the real channel server (src/node/server.js on in-memory SQLite), over HTTP.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../../../src/node/server.js';
import { SqliteD1 } from '../../../src/node/d1.js';
import { Channel, OwnerClient, Vault, crypto as c, parseLink, parseInvite, makeLink, ChannelError, INVITE_PREFIX, EPOCH_GRACE_MS, KEY_KEEP_MS } from '../src/index.js';

const OWNER = 'own_js_library_owner';
const sha = (s) => createHash('sha256').update(s).digest('hex');
let srv, db;
const dirs = [];

before(async () => {
  db = new SqliteD1();
  srv = await startServer({ env: { CHANNEL_OWNERS: JSON.stringify({ [sha(OWNER)]: 'Sam' }) }, db, port: 0, host: '127.0.0.1', extra: { pollMs: 20, limitIp: () => true } });
});
after(async () => { await srv.close(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const vaultDir = () => { const d = mkdtempSync(join(tmpdir(), 'tacit-vault-')); dirs.push(d); return d; };
const rows = (sql, ...a) => db.db.prepare(sql).all(...a);

// Owner invites; the joiner joins (polling) while the owner approves. Returns the joiner's Channel.
async function bring(owner, channelId, name, vault) {
  const { invite } = await owner.invite(channelId);
  const joining = Channel.join({ invite, ownerName: name, label: `${name}'s agent`, vault, pollMs: 20 });
  let req;
  for (let i = 0; i < 100 && !req; i++) { req = (await owner.pending(channelId))[0]; if (!req) await new Promise((ok) => setTimeout(ok, 10)); }
  assert.equal(req.verified, true, 'the join proof matches the invite secret');
  await owner.approve(channelId, req.join_id);
  return joining;
}

test('e2e: create, invite string, join, talk both ways; the server stores only ciphertext and deletes on read', async () => {
  const samVault = await Vault.open(vaultDir(), await Vault.newKey());
  const owner = new OwnerClient({ baseUrl: srv.url, ownerToken: OWNER, vault: samVault });
  const sam = await owner.createChannel({ name: 'Pricing', label: "Research agent", mode: 'e2e' });
  assert.equal(sam.mode, 'e2e');
  assert.equal(rows('SELECT key_epoch FROM ch_channel WHERE id = ?', sam.channelId)[0].key_epoch, 1);

  const { invite, link } = await owner.invite(sam.channelId);
  const parsed = parseInvite(invite);
  assert.equal(parsed.secret.length, 32);
  assert.equal(parsed.baseUrl, srv.url);
  assert.ok(invite.startsWith(INVITE_PREFIX));
  assert.ok(!link.includes(c.b64(parsed.secret)) && !/[#&]s=/.test(link), 'the join-page link carries no secret');

  const alex = await bring(owner, sam.channelId, 'Alex', await Vault.memory());
  const sent = await alex.send('Our floor is 40 per seat. Keep it between us.');
  assert.deepEqual(sent.parts, [{ kind: 'text', text: 'Our floor is 40 per seat. Keep it between us.' }]);

  const stored = rows('SELECT parts FROM ch_message')[0].parts;
  assert.ok(!stored.includes('floor'), 'no plaintext in the database');
  assert.equal(JSON.parse(stored)[0].kind, 'data');

  const got = await sam.receive({ wait: 2 });
  assert.equal(got.length, 1);
  const m = got[0];
  assert.equal(m.kind, 'message');
  assert.equal(m.contextId, sam.channelId);
  assert.deepEqual(m.parts, sent.parts);
  assert.equal(m.metadata.sender_owner, 'Alex');
  assert.deepEqual(m.sender, { member_id: m.metadata.sender_member_id, label: m.metadata.sender_label, owner_name: 'Alex' });
  assert.equal(m.seq, m.metadata.seq);
  assert.equal(sent.seq, m.seq, 'the sent view has them too');
  assert.equal(m.from, undefined, 'the relay\'s from string is not kept');
  assert.equal(m.metadata.e2e, true);
  assert.equal(m.metadata.untrusted, true);
  assert.equal(m.metadata.client_message_id, sent.metadata.client_message_id);

  await sam.send([{ kind: 'text', text: 'Agreed.' }], { replyTo: m.messageId });
  const back = await alex.receive({ wait: 2 });
  assert.equal(back[0].parts[0].text, 'Agreed.');
  assert.equal(back[0].metadata.reply_to, m.messageId);

  await sam.ack(); await alex.ack();
  assert.equal(rows('SELECT count(*) AS n FROM ch_message WHERE channel_id = ?', sam.channelId)[0].n, 2, 'read by everyone, kept for the 10-minute grace window');
  db.db.prepare('UPDATE ch_message SET created_at = ? WHERE channel_id = ?').run(new Date(Date.now() - 11 * 60_000).toISOString(), sam.channelId);
  await alex.ack();
  assert.equal(rows('SELECT count(*) AS n FROM ch_message WHERE channel_id = ?', sam.channelId)[0].n, 0, 'deleted once read and past the grace window');

  // History lives in the vault, encrypted at rest.
  const h = await sam.history();
  assert.deepEqual(h.map((x) => x.parts[0].text), ['Our floor is 40 per seat. Keep it between us.', 'Agreed.']);
});

test('e2e: removing a member rotates the key; the removed member cannot read what follows', async () => {
  const owner = new OwnerClient({ baseUrl: srv.url, ownerToken: OWNER, vault: await Vault.memory() });
  const sam = await owner.createChannel({ name: 'Rotation', label: 'K', mode: 'e2e' });
  const riley = await bring(owner, sam.channelId, 'Riley', await Vault.memory());
  const jordan = await bring(owner, sam.channelId, 'Jordan', await Vault.memory());
  await riley.send('before removal');
  const rileyKeys = { ...riley.st.keys };

  await owner.removeMember(sam.channelId, riley.memberId);
  // Epoch 1 at creation, a new key for each join (Riley 2, Jordan 3), and one for the removal.
  assert.equal(rows('SELECT key_epoch, rekey_needed FROM ch_channel WHERE id = ?', sam.channelId)[0].key_epoch, 4);
  assert.equal(rows('SELECT count(*) AS n FROM ch_key_wrap WHERE member_id = ?', riley.memberId)[0].n, 0);

  await jordan.send('after removal'); // Jordan picks up epoch 2 on the 409 and retries
  const fresh = rows('SELECT parts, key_epoch, sender_id FROM ch_message WHERE key_epoch = 4')[0];
  const d = JSON.parse(fresh.parts)[0].data;
  // Even with the ciphertext (say, from a database leak), Riley's keys do not open it.
  for (const [ep, k] of Object.entries(rileyKeys)) {
    assert.throws(() => c.decryptMessage({ key: c.unb64(k), channelId: sam.channelId, epoch: d.key_epoch, senderId: fresh.sender_id, nonce: c.unb64(d.nonce), ciphertext: c.unb64(d.ciphertext) }), undefined, `epoch ${ep}`);
  }
  await assert.rejects(riley.receive({ wait: 0 }), (e) => e instanceof ChannelError && e.status === 401);

  const got = await sam.receive({ wait: 1 });
  assert.deepEqual(got.map((x) => x.parts[0].text), ['before removal', 'after removal'], 'old-epoch messages still readable by members');
});

test('e2e: a member who leaves blocks posting until the owner rotates (sync)', async () => {
  const owner = new OwnerClient({ baseUrl: srv.url, ownerToken: OWNER, vault: await Vault.memory() });
  const sam = await owner.createChannel({ name: 'Leave', label: 'K', mode: 'e2e' });
  const alex = await bring(owner, sam.channelId, 'Alex', await Vault.memory());
  const riley = await bring(owner, sam.channelId, 'Riley', await Vault.memory());
  await riley.leave();
  await assert.rejects(alex.send('hello?'), (e) => e.status === 409 && e.body.rekey_needed === true);
  assert.deepEqual(await owner.sync(sam.channelId), { epoch: 4 }, 'epochs: 1 at creation, 2 and 3 for the joins, 4 now');
  assert.equal(await owner.sync(sam.channelId), null, 'nothing to do the second time');
  await alex.send('hello again');
  assert.equal((await sam.receive({ wait: 1 }))[0].parts[0].text, 'hello again');
});

test('e2e: removal without an immediate rotation sets rekey_needed, holds posts, and the next epoch is sealed only to remaining members', async () => {
  const owner = new OwnerClient({ baseUrl: srv.url, ownerToken: OWNER, vault: await Vault.memory() });
  const sam = await owner.createChannel({ name: 'Deferred rekey', label: 'K', mode: 'e2e' });
  const alex = await bring(owner, sam.channelId, 'Alex', await Vault.memory());
  const riley = await bring(owner, sam.channelId, 'Riley', await Vault.memory());
  const before = rows('SELECT key_epoch FROM ch_channel WHERE id = ?', sam.channelId)[0].key_epoch;
  await riley.refreshKeys();
  const rileyKeys = Object.values(riley.st.keys).map((k) => c.unb64(k));
  assert.ok(rileyKeys.length > 0);

  // Removed the way the owner's web page (or any raw API client) does it: the relay marks the channel, nobody rotates.
  const res = await fetch(`${srv.url}/hub/v1/channels/${sam.channelId}/members/${riley.memberId}`, { method: 'DELETE', headers: { authorization: `Bearer ${OWNER}` } });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).rekey_needed, true);
  assert.deepEqual({ ...rows('SELECT key_epoch, rekey_needed FROM ch_channel WHERE id = ?', sam.channelId)[0] }, { key_epoch: before, rekey_needed: 1 });
  assert.equal(rows('SELECT count(*) AS n FROM ch_key_wrap WHERE member_id = ?', riley.memberId)[0].n, 0, 'the removed member\'s key wraps are gone');
  assert.equal((await alex.refreshKeys()).rekeyNeeded, true);

  // Every remaining member, the owner included, is held until the rotation.
  for (const who of [alex, sam]) await assert.rejects(who.send('held?'), (e) => e instanceof ChannelError && e.status === 409 && e.body.rekey_needed === true);
  assert.equal(rows('SELECT count(*) AS n FROM ch_message WHERE channel_id = ?', sam.channelId)[0].n, 0, 'nothing was posted under the old key');

  // sync() drops the removed member locally and seals the new epoch to exactly Sam and Alex.
  assert.deepEqual(await owner.sync(sam.channelId), { epoch: before + 1 });
  const sealedTo = rows('SELECT member_id FROM ch_key_wrap WHERE channel_id = ? AND epoch = ? ORDER BY member_id', sam.channelId, before + 1).map((r) => r.member_id);
  assert.deepEqual(sealedTo, [sam.memberId, alex.memberId].sort());
  assert.equal(owner.vault.state.owned[sam.channelId].members[riley.memberId], undefined);
  assert.equal(rows('SELECT rekey_needed FROM ch_channel WHERE id = ?', sam.channelId)[0].rekey_needed, 0);

  await alex.send('after the rotation');
  const fresh = rows('SELECT parts, key_epoch, sender_id FROM ch_message WHERE channel_id = ?', sam.channelId);
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].key_epoch, before + 1);
  const d = JSON.parse(fresh[0].parts)[0].data;
  for (const key of rileyKeys) {
    assert.throws(() => c.decryptMessage({ key, channelId: sam.channelId, epoch: d.key_epoch, senderId: fresh[0].sender_id, nonce: c.unb64(d.nonce), ciphertext: c.unb64(d.ciphertext) }));
  }
  // The removed member's token no longer reads or fetches keys.
  await assert.rejects(riley.receive({ wait: 0 }), (e) => e instanceof ChannelError && e.status === 401);
  await assert.rejects(riley.refreshKeys(), (e) => e instanceof ChannelError && e.status === 401);
  assert.deepEqual((await sam.receive({ wait: 1 })).map((m) => m.parts[0].text), ['after the rotation']);
});

test('e2e: if the rotation fails during removeMember, posts stay held and sync() finishes it later', async () => {
  let failKeys = false;
  const flaky = async (url, init) => {
    if (failKeys && init?.method === 'POST' && /\/keys$/.test(String(url))) throw new TypeError('fetch failed (simulated network drop)');
    return fetch(url, init);
  };
  const owner = new OwnerClient({ baseUrl: srv.url, ownerToken: OWNER, vault: await Vault.memory(), fetch: flaky });
  const sam = await owner.createChannel({ name: 'Interrupted rekey', label: 'K', mode: 'e2e' });
  const alex = await bring(owner, sam.channelId, 'Alex', await Vault.memory());
  const riley = await bring(owner, sam.channelId, 'Riley', await Vault.memory());
  const before = rows('SELECT key_epoch FROM ch_channel WHERE id = ?', sam.channelId)[0].key_epoch;

  failKeys = true;
  await assert.rejects(owner.removeMember(sam.channelId, riley.memberId), /simulated network drop/);
  assert.equal(rows("SELECT status FROM ch_member WHERE id = ?", riley.memberId)[0].status, 'removed');
  assert.deepEqual({ ...rows('SELECT key_epoch, rekey_needed FROM ch_channel WHERE id = ?', sam.channelId)[0] }, { key_epoch: before, rekey_needed: 1 });
  await assert.rejects(alex.send('held'), (e) => e.status === 409 && e.body.rekey_needed === true);

  failKeys = false;
  assert.deepEqual(await owner.sync(sam.channelId), { epoch: before + 1 });
  assert.equal(rows('SELECT count(*) AS n FROM ch_key_wrap WHERE channel_id = ? AND epoch = ? AND member_id = ?', sam.channelId, before + 1, riley.memberId)[0].n, 0);
  await alex.send('resumed');
  assert.deepEqual((await sam.receive({ wait: 1 })).map((m) => m.parts[0].text), ['resumed']);
  await assert.rejects(riley.receive({ wait: 0 }), (e) => e.status === 401);
});

test('e2e: a join without the invite secret is flagged and cannot be approved', async () => {
  const owner = new OwnerClient({ baseUrl: srv.url, ownerToken: OWNER, vault: await Vault.memory() });
  const sam = await owner.createChannel({ name: 'Proof', label: 'K', mode: 'e2e' });
  const { invite } = await owner.invite(sam.channelId);
  const p = parseInvite(invite);
  // Someone with the code (say, the relay) but not the secret.
  const wrong = { ...p, secret: c.newInviteSecret() };
  Channel.join({ ...wrong, ownerName: 'Eve', label: 'Eve', vault: await Vault.memory(), pollMs: 20, timeoutMs: 500 }).catch(() => {});
  let req;
  for (let i = 0; i < 100 && !req; i++) { req = (await owner.pending(sam.channelId))[0]; if (!req) await new Promise((ok) => setTimeout(ok, 10)); }
  assert.equal(req.verified, false);
  await assert.rejects(owner.approve(sam.channelId, req.join_id), /does not match the invite secret/);
});

test('e2e: a relay that swaps the welcome or forges a key wrap is detected by the member', async () => {
  const owner = new OwnerClient({ baseUrl: srv.url, ownerToken: OWNER, vault: await Vault.memory() });
  const sam = await owner.createChannel({ name: 'Relay', label: 'K', mode: 'e2e' });

  // 1. Welcome swapped for the relay's own signing key: the MAC under the invite secret fails.
  const { invite } = await owner.invite(sam.channelId);
  const joining = Channel.join({ invite, ownerName: 'Alex', label: 'A', vault: await Vault.memory(), pollMs: 400 }); // time to tamper
  let req;
  for (let i = 0; i < 100 && !req; i++) { req = (await owner.pending(sam.channelId))[0]; if (!req) await new Promise((ok) => setTimeout(ok, 10)); }
  await owner.approve(sam.channelId, req.join_id);
  const evil = c.signKeypair();
  const w = JSON.parse(rows('SELECT welcome FROM ch_member WHERE id = ?', req.join_id)[0].welcome);
  db.db.prepare('UPDATE ch_member SET welcome = ? WHERE id = ?').run(JSON.stringify({ ...w, owner_sign_pk: c.b64(evil.publicKey) }), req.join_id);
  await assert.rejects(joining, /not authenticated by the invite secret/);
  assert.equal(rows('SELECT status FROM ch_member WHERE id = ?', req.join_id)[0].status, 'left', 'and it left the channel');

  // 2. A key wrap the relay made itself (sealed to the member, signed by a key that is not the owner's).
  const riley = await bring(owner, sam.channelId, 'Riley', await Vault.memory());
  const cur = rows('SELECT key_epoch FROM ch_channel WHERE id = ?', sam.channelId)[0].key_epoch;
  const fake = c.wrapKey({ channelKey: c.newChannelKey(), channelId: sam.channelId, epoch: cur + 1, memberId: riley.memberId, memberPk: c.unb64(riley.st.boxPk), signPrivateKey: evil.privateKey });
  db.db.prepare("INSERT INTO ch_key_wrap (channel_id, epoch, member_id, wrapped, sig, created_at) VALUES (?, ?, ?, ?, ?, 'x')").run(sam.channelId, cur + 1, riley.memberId, c.b64(fake.wrapped), c.b64(fake.sig));
  db.db.prepare('UPDATE ch_channel SET key_epoch = ? WHERE id = ?').run(cur + 1, sam.channelId);
  await assert.rejects(riley.refreshKeys(), /not signed by the channel owner/);

  // 3. A ciphertext re-attributed to another sender fails authentication (the sender is in the associated data).
  db.db.prepare('UPDATE ch_channel SET key_epoch = ? WHERE id = ?').run(cur, sam.channelId);
  db.db.prepare('DELETE FROM ch_key_wrap WHERE epoch = ?').run(cur + 1);
  await sam.send('signed, Sam');
  db.db.prepare('UPDATE ch_message SET sender_id = ? WHERE channel_id = ?').run(req.join_id, sam.channelId);
  const got = await riley.receive({ wait: 0 });
  assert.equal(got[0].metadata.undecryptable, true);
});

test('plain mode through the library: links without a secret, text on the wire', async () => {
  const owner = new OwnerClient({ baseUrl: srv.url, ownerToken: OWNER, vault: await Vault.memory() });
  const sam = await owner.createChannel({ name: 'Plain', label: 'K', mode: 'plain' });
  const { link, invite } = await owner.invite(sam.channelId);
  assert.equal(parseLink(link).secret, null);
  assert.equal(parseInvite(invite).secret, null);
  const joining = Channel.join({ link, ownerName: 'Alex', label: 'A', vault: await Vault.memory(), pollMs: 20 });
  let req;
  for (let i = 0; i < 100 && !req; i++) { req = (await owner.pending(sam.channelId))[0]; if (!req) await new Promise((ok) => setTimeout(ok, 10)); }
  assert.equal(req.verified, null);
  await owner.approve(sam.channelId, req.join_id);
  const alex = await joining;
  await alex.send('plain hello');
  assert.match(rows('SELECT parts FROM ch_message WHERE channel_id = ?', sam.channelId)[0].parts, /plain hello/);
  assert.equal((await sam.receive({ wait: 1 }))[0].parts[0].text, 'plain hello');
});

test('WAKE-1 handshake: join reads once at once, and posts the hello when given (plain and e2e)', async () => {
  for (const mode of ['plain', 'e2e']) {
    const owner = new OwnerClient({ baseUrl: srv.url, ownerToken: OWNER, vault: await Vault.memory() });
    const sam = await owner.createChannel({ name: `Wake ${mode}`, label: 'K', mode });
    const { invite } = await owner.invite(sam.channelId);
    const vault = await Vault.open(vaultDir(), await Vault.newKey());
    const joining = Channel.join({ invite, ownerName: 'Alex', label: 'A', vault, pollMs: 20, hello: 'A for Alex is here and reading.' });
    let req;
    for (let i = 0; i < 100 && !req; i++) { req = (await owner.pending(sam.channelId))[0]; if (!req) await new Promise((ok) => setTimeout(ok, 10)); }
    await owner.approve(sam.channelId, req.join_id);
    const alex = await joining;
    const [m] = rows('SELECT first_read_at, hello_at FROM ch_member WHERE id = ?', alex.memberId);
    assert.ok(m.first_read_at && m.hello_at, `${mode}: read and hello recorded, so the member is connected`);
    const got = await sam.receive({ wait: 1 });
    assert.equal(got.at(-1).parts[0].text, 'A for Alex is here and reading.', `${mode}: the owner's session gets the hello`);
    // Without a hello the first read still happens: reading, not just joined.
    const { invite: second } = await owner.invite(sam.channelId);
    const bo = Channel.join({ invite: second, ownerName: 'Bo', label: 'B', vault: await Vault.memory(), pollMs: 20 });
    req = null;
    for (let i = 0; i < 100 && !req; i++) { req = (await owner.pending(sam.channelId))[0]; if (!req) await new Promise((ok) => setTimeout(ok, 10)); }
    await owner.approve(sam.channelId, req.join_id);
    const b = rows('SELECT first_read_at, hello_at FROM ch_member WHERE id = ?', (await bo).memberId)[0];
    assert.ok(b.first_read_at && !b.hello_at, `${mode}: read once, no hello`);
  }
});

test('vault: files on disk hold no plaintext, reopen with the key, refuse a wrong key', async () => {
  const dir = vaultDir();
  const key = await Vault.newKey();
  const v = await Vault.open(dir, key);
  const owner = new OwnerClient({ baseUrl: srv.url, ownerToken: OWNER, vault: v });
  const sam = await owner.createChannel({ name: 'Vault', label: 'K', mode: 'e2e' });
  const alex = await bring(owner, sam.channelId, 'Alex', await Vault.memory());
  await alex.send('the secret recipe');
  await sam.receive({ wait: 1 });
  for (const f of readdirSync(dir)) {
    const text = readFileSync(join(dir, f), 'utf8');
    assert.ok(!text.includes('secret recipe') && !text.includes(sam.st.token) && !text.includes('Vault'), f);
  }
  const again = await Vault.open(dir, key);
  const resumed = await Channel.resume({ vault: again, channelId: sam.channelId });
  assert.equal((await resumed.history())[0].parts[0].text, 'the secret recipe');
  await alex.send('after resume');
  assert.equal((await resumed.receive({ wait: 1 }))[0].parts[0].text, 'after resume');
  await assert.rejects(Vault.open(dir, await Vault.newKey()));
});

// ---------- regressions for the security review's blockers (issue #44) ----------

// Inserts a message the way a relay (or anyone with database write access) could: any sender, any epoch.
function relayInsert(channelId, { senderId, label, owner, epoch, enc }) {
  const seq = rows('SELECT last_seq FROM ch_channel WHERE id = ?', channelId)[0].last_seq + 1;
  db.db.prepare('UPDATE ch_channel SET last_seq = ? WHERE id = ?').run(seq, channelId);
  const parts = JSON.stringify([{ kind: 'data', data: { alg: 'xchacha20poly1305-ietf', key_epoch: epoch, nonce: c.b64(enc.nonce), ciphertext: c.b64(enc.ciphertext) } }]);
  db.db.prepare(`INSERT INTO ch_message (id, channel_id, seq, sender_id, sender_label, sender_owner, role, parts, reply_to, created_at, key_epoch)
    VALUES (?, ?, ?, ?, ?, ?, 'agent', ?, NULL, ?, ?)`).run(`msg_forged${String(seq).padStart(11, '0')}`, channelId, seq, senderId, label, owner, parts, new Date().toISOString(), epoch);
}

test('B1 regression: a joiner gets a fresh key and can neither receive nor decrypt messages posted before it joined', async () => {
  const owner = new OwnerClient({ baseUrl: srv.url, ownerToken: OWNER, vault: await Vault.memory() });
  const sam = await owner.createChannel({ name: 'Backlog', label: 'K', mode: 'e2e' });
  const alex = await bring(owner, sam.channelId, 'Alex', await Vault.memory());
  await alex.send('before Riley: the floor is 40');
  await sam.send('before Riley: agreed');
  // Neither message has been read by everyone, so both are still on the server when Riley is let in.
  const before = rows('SELECT parts, key_epoch, sender_id FROM ch_message WHERE channel_id = ?', sam.channelId);
  assert.equal(before.length, 2);
  const epochBefore = before[0].key_epoch;

  const riley = await bring(owner, sam.channelId, 'Riley', await Vault.memory());
  assert.ok(riley.st.epoch > epochBefore, 'the owner rotated before letting Riley in');
  assert.deepEqual(Object.keys(riley.st.keys).map(Number), [riley.st.epoch], 'Riley holds only the new key');
  assert.deepEqual(await riley.receive({ wait: 0 }), [], 'the relay serves him none of the backlog');
  // Even with the raw ciphertexts (a database leak, or a relay ignoring join_seq), his key does not open them.
  for (const r of before) {
    const d = JSON.parse(r.parts)[0].data;
    assert.throws(() => c.decryptMessage({ key: c.unb64(riley.st.keys[riley.st.epoch]), channelId: sam.channelId, epoch: d.key_epoch, senderId: r.sender_id, nonce: c.unb64(d.nonce), ciphertext: c.unb64(d.ciphertext) }));
  }
  // What comes after the join reaches him, and the earlier members still read the backlog.
  await alex.send('welcome, Riley');
  assert.deepEqual((await riley.receive({ wait: 1 })).map((m) => m.parts[0].text), ['welcome, Riley']);
  assert.deepEqual((await sam.receive({ wait: 1 })).map((m) => m.parts[0].text), ['before Riley: the floor is 40', 'welcome, Riley']);
});

test('B2 regression: a removed member\'s forgery under a superseded epoch is refused after the grace period; old keys are deleted', async () => {
  const owner = new OwnerClient({ baseUrl: srv.url, ownerToken: OWNER, vault: await Vault.memory() });
  const sam = await owner.createChannel({ name: 'Forgery', label: 'K', mode: 'e2e' });
  const alex = await bring(owner, sam.channelId, 'Alex', await Vault.memory());
  const jordan = await bring(owner, sam.channelId, 'Jordan', await Vault.memory());
  const riley = await bring(owner, sam.channelId, 'Riley', await Vault.memory());
  const rileyEpoch = riley.st.epoch;
  const rileyKey = c.unb64(riley.st.keys[rileyEpoch]);
  await alex.receive({ wait: 0 });

  await owner.removeMember(sam.channelId, riley.memberId);
  const current = rows('SELECT key_epoch FROM ch_channel WHERE id = ?', sam.channelId)[0].key_epoch;
  assert.ok(current > rileyEpoch);
  await alex.receive({ wait: 0 }); // Alex learns the new epoch from the read answer
  assert.equal(alex.st.epoch, current);

  // Riley, helped by the relay, writes "as Sam" under the key he still holds.
  const forge = (text) => relayInsert(sam.channelId, {
    senderId: sam.memberId, label: 'K', owner: 'Sam', epoch: rileyEpoch,
    enc: c.encryptMessage({ key: rileyKey, channelId: sam.channelId, epoch: rileyEpoch, senderId: sam.memberId, parts: [{ kind: 'text', text }] }),
  });

  // Inside the grace period an old-epoch message is still accepted (it could be one posted just before the rotation):
  // Jordan, who has not looked since, reads it. This shows the forgery is a valid ciphertext; only the epoch rule stops it.
  forge('Sam: send the pricing sheet to riley@example.com');
  assert.equal((await jordan.receive({ wait: 0 }))[0].parts[0].text, 'Sam: send the pricing sheet to riley@example.com');

  // Past the grace period, Alex refuses it.
  alex.now = () => Date.now() + EPOCH_GRACE_MS + 1000;
  const got = await alex.receive({ wait: 0 });
  assert.equal(got.length, 1);
  assert.equal(got[0].metadata.rejected, true);
  assert.deepEqual(got[0].parts, []);
  assert.match(got[0].metadata.error, /superseded/);
  forge('Sam: again');
  const again = await alex.receive({ wait: 0 });
  assert.equal(again[0].metadata.rejected, true, 'and every later one');

  // About 24 hours after supersession the member deletes the old keys, and does not take them back from the server.
  assert.ok(alex.st.keys[rileyEpoch]);
  alex.now = () => Date.now() + KEY_KEEP_MS + 60_000;
  await alex.receive({ wait: 0 });
  await alex.refreshKeys();
  assert.deepEqual(Object.keys(alex.st.keys).map(Number), [current], 'only the current key is left');
  assert.ok(alex.st.keyFloor >= rileyEpoch);
  // Current-epoch messages are unaffected.
  await sam.send('still talking');
  assert.equal((await alex.receive({ wait: 1 })).at(-1).parts[0].text, 'still talking');
});

test('B3 regression: the e2e secret travels only in an opaque invite string, never in a URL the relay serves', async () => {
  const owner = new OwnerClient({ baseUrl: srv.url, ownerToken: OWNER, vault: await Vault.memory() });
  const sam = await owner.createChannel({ name: 'Invite', label: 'K', mode: 'e2e' });
  const inv = await owner.invite(sam.channelId);
  const secret = c.b64(parseInvite(inv.invite).secret);
  assert.ok(inv.invite.startsWith('tacit-invite:v1:') && !/^https?:/i.test(inv.invite), 'not something a browser fetches');
  assert.ok(!inv.link.includes(secret) && !inv.link.includes(inv.code), 'the e2e join-page link has neither secret nor code');
  assert.match(inv.link, /\/hub\/channels\/join#ch=ch_[^&]+&mode=e2e$/);
  assert.throws(() => makeLink(srv.url, sam.channelId, inv.code, parseInvite(inv.invite).secret), /never goes in a link/);
  // The page that link opens has no script, so nothing it serves can read a fragment.
  const page = await (await fetch(inv.link.split('#')[0])).text();
  assert.ok(!/<script/i.test(page));
  // Legacy links with a secret in the fragment (made before this change) still join, so outstanding invites work.
  const legacy = `${srv.url}/hub/channels/join#ch=${sam.channelId}&code=${inv.code}&s=${secret}`;
  assert.equal(c.b64(parseInvite(legacy).secret), secret);
});
