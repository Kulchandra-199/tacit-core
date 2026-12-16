// The server side of e2e channels: it stores only opaque blobs, checks their shapes, enforces key epochs and rotation
// rules, and never needs a key. Blobs here are random bytes of the right size (the server cannot tell the difference).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { D1Shim } from './d1shim.js';
import { handleChannels, cleanupChannels, E2E, NOTICE } from '../src/index.js';
import { resolveOwnerFromEnv } from '../src/worker.js';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const SAM = 'own_sam_e2e_owner';
const blob = (n) => randomBytes(n).toString('base64url');

function makeEnv() {
  let offset = 0;
  const env = { DB: new D1Shim(), CHANNEL_OWNERS: JSON.stringify({ [sha(SAM)]: 'Sam' }) };
  env.advance = (ms) => { offset += ms; };
  env.opts = { resolveOwner: resolveOwnerFromEnv, now: () => Date.now() + offset, pollMs: 20 };
  return env;
}
async function call(env, method, path, { token, body } = {}) {
  const headers = { accept: 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) };
  const res = await handleChannels(new Request(`https://chan.test/hub/v1/channels${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, env.opts);
  const text = await res.text();
  return { status: res.status, json: JSON.parse(text), text };
}
const wrap = (member_id) => ({ member_id, wrapped: blob(E2E.wrappedBytes), sig: blob(E2E.sigBytes) });
const cipher = (epoch, bytes = 64) => ({ ciphertext: blob(bytes), nonce: blob(E2E.nonceBytes), key_epoch: epoch });

async function e2eChannel(env) {
  const c = await call(env, 'POST', '', { token: SAM, body: { name: 'Secret', mode: 'e2e', label: 'K', public_key: blob(32) } });
  assert.equal(c.status, 201, c.text);
  return { id: c.json.channel.channel_id, sam: c.json.member };
}
async function join(env, id, name = 'Alex') {
  const code = (await call(env, 'POST', `/${id}/codes`, { token: SAM, body: {} })).json.code;
  const pk = blob(32);
  const j = await call(env, 'POST', `/${id}/join`, { body: { code, owner_name: name, label: name, public_key: pk, join_proof: blob(32) } });
  assert.equal(j.status, 202, j.text);
  return { ...j.json, pk };
}
async function approve(env, id, joinId, epoch) {
  return call(env, 'POST', `/${id}/requests/${joinId}/approve`, {
    token: SAM, body: { welcome: { owner_sign_pk: blob(32), mac: blob(32) }, key_wrap: { epoch, wrapped: blob(E2E.wrappedBytes), sig: blob(E2E.sigBytes) } },
  });
}

test('e2e: creating needs the owner session\'s public key; the first key is uploaded as epoch 1', async () => {
  const env = makeEnv();
  assert.equal((await call(env, 'POST', '', { token: SAM, body: { name: 'x', mode: 'e2e', label: 'K' } })).status, 400);
  assert.equal((await call(env, 'POST', '', { token: SAM, body: { name: 'x', mode: 'e2e', label: 'K', public_key: blob(31) } })).status, 400);
  const { id, sam } = await e2eChannel(env);
  const ch = (await call(env, 'GET', `/${id}`, { token: SAM })).json.channel;
  assert.equal(ch.mode, 'e2e');
  assert.equal(ch.key_epoch, 0);
  assert.equal((await call(env, 'POST', `/${id}/messages`, { token: sam.token, body: cipher(1) })).status, 409, 'no key yet');

  assert.equal((await call(env, 'POST', `/${id}/keys`, { token: SAM, body: { epoch: 2, wraps: [wrap(sam.member_id)] } })).status, 409, 'must be epoch 1');
  assert.equal((await call(env, 'POST', `/${id}/keys`, { token: SAM, body: { epoch: 1, wraps: [] } })).status, 409, 'must cover the owner session');
  assert.equal((await call(env, 'POST', `/${id}/keys`, { token: SAM, body: { epoch: 1, wraps: [{ ...wrap(sam.member_id), sig: blob(10) }] } })).status, 400);
  assert.equal((await call(env, 'POST', `/${id}/keys`, { token: SAM, body: { epoch: 1, wraps: [wrap('mb_stranger')] } })).status, 400);
  assert.equal((await call(env, 'POST', `/${id}/keys`, { token: sam.token, body: { epoch: 1, wraps: [wrap(sam.member_id)] } })).status, 401, 'members cannot rotate');
  const ok = await call(env, 'POST', `/${id}/keys`, { token: SAM, body: { epoch: 1, wraps: [wrap(sam.member_id)] } });
  assert.equal(ok.status, 201, ok.text);
  assert.equal(ok.json.key_epoch, 1);
  const keys = await call(env, 'GET', `/${id}/keys`, { token: sam.token });
  assert.equal(keys.json.key_wraps.length, 1);
  assert.equal(keys.json.notice, NOTICE);
});

test('e2e: joining needs a public key and proof; approving needs the welcome and the current key wrap', async () => {
  const env = makeEnv();
  const { id, sam } = await e2eChannel(env);
  const code = (await call(env, 'POST', `/${id}/codes`, { token: SAM, body: {} })).json.code;
  assert.equal((await call(env, 'POST', `/${id}/join`, { body: { code, owner_name: 'A', label: 'A' } })).status, 400, 'no key, no proof');
  const j = await join(env, id);
  const reqs = (await call(env, 'GET', `/${id}/requests`, { token: SAM })).json.requests;
  assert.equal(reqs[0].public_key, j.pk);
  assert.ok(reqs[0].join_proof && reqs[0].code_id);
  assert.equal((await approve(env, id, j.join_id, 1)).status, 409, 'no channel key yet');
  await call(env, 'POST', `/${id}/keys`, { token: SAM, body: { epoch: 1, wraps: [wrap(sam.member_id)] } });
  assert.equal((await call(env, 'POST', `/${id}/requests/${j.join_id}/approve`, { token: SAM })).status, 400, 'plain approval is refused');
  assert.equal((await approve(env, id, j.join_id, 2)).status, 409, 'wrong epoch');
  assert.equal((await approve(env, id, j.join_id, 1)).status, 200);
  const s = await call(env, 'GET', `/${id}/join/${j.join_id}`, { token: j.poll_key });
  assert.equal(s.json.status, 'active');
  assert.ok(s.json.welcome.owner_sign_pk && s.json.welcome.mac);
  assert.equal(s.json.key_wraps.length, 1);
  assert.equal(s.json.key_wraps[0].epoch, 1);
  const members = (await call(env, 'GET', `/${id}/members`, { token: s.json.token })).json.members;
  assert.ok(members.every((m) => m.public_key));
});

test('e2e: posts are opaque data parts under the current epoch; text, bad sizes and stale epochs are refused', async () => {
  const env = makeEnv();
  const { id, sam } = await e2eChannel(env);
  await call(env, 'POST', `/${id}/keys`, { token: SAM, body: { epoch: 1, wraps: [wrap(sam.member_id)] } });
  const post = (body) => call(env, 'POST', `/${id}/messages`, { token: sam.token, body });
  assert.equal((await post({ text: 'hello in the clear' })).status, 400);
  assert.equal((await post({ ...cipher(1), nonce: blob(12) })).status, 400);
  assert.equal((await post({ ...cipher(1), ciphertext: 'not base64!' })).status, 400);
  assert.equal((await post(cipher(1, E2E.maxCiphertextBytes + 3))).status, 413);
  const stale = await post(cipher(0));
  assert.equal(stale.status, 409);
  assert.equal(stale.json.key_epoch, 1);
  const c = cipher(1);
  const ok = await post(c);
  assert.equal(ok.status, 201, ok.text);
  assert.deepEqual(ok.json.message.parts, [{ kind: 'data', data: { alg: 'xchacha20poly1305-ietf', key_epoch: 1, nonce: c.nonce, ciphertext: c.ciphertext } }]);
  assert.equal(ok.json.message.metadata.e2e, true);
  assert.equal(env.DB.q('SELECT key_epoch FROM ch_message')[0].key_epoch, 1);
  // Plain channels have no keys.
  const plain = await call(env, 'POST', '', { token: SAM, body: { name: 'p', label: 'P' } });
  assert.equal((await call(env, 'GET', `/${plain.json.channel.channel_id}/keys`, { token: plain.json.member.token })).status, 400);
  assert.equal((await call(env, 'POST', `/${plain.json.channel.channel_id}/messages`, { token: plain.json.member.token, body: cipher(1) })).status, 400);
});

test('e2e rotation: leave or removal sets rekey_needed, blocks posts, and the next epoch must leave them out', async () => {
  const env = makeEnv();
  const { id, sam } = await e2eChannel(env);
  await call(env, 'POST', `/${id}/keys`, { token: SAM, body: { epoch: 1, wraps: [wrap(sam.member_id)] } });
  const a = await join(env, id, 'Alex');
  await approve(env, id, a.join_id, 1);
  const alex = (await call(env, 'GET', `/${id}/join/${a.join_id}`, { token: a.poll_key })).json;
  const r = await join(env, id, 'Riley');
  await approve(env, id, r.join_id, 1);
  const riley = (await call(env, 'GET', `/${id}/join/${r.join_id}`, { token: r.poll_key })).json;

  assert.equal((await call(env, 'POST', `/${id}/leave`, { token: riley.token })).status, 200);
  assert.equal(env.DB.q('SELECT count(*) AS n FROM ch_key_wrap WHERE member_id = ?', riley.member_id)[0].n, 0, 'their wraps are gone');
  const blocked = await call(env, 'POST', `/${id}/messages`, { token: alex.token, body: cipher(1) });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.json.rekey_needed, true);
  assert.equal((await call(env, 'GET', `/${id}`, { token: SAM })).json.channel.rekey_needed, true);

  // The new epoch must cover exactly the members left: not Riley, not without Alex.
  assert.equal((await call(env, 'POST', `/${id}/keys`, { token: SAM, body: { epoch: 2, wraps: [wrap(sam.member_id), wrap(alex.member_id), wrap(riley.member_id)] } })).status, 400);
  assert.equal((await call(env, 'POST', `/${id}/keys`, { token: SAM, body: { epoch: 2, wraps: [wrap(sam.member_id)] } })).status, 409);
  const body = { epoch: 2, wraps: [wrap(sam.member_id), wrap(alex.member_id)] };
  const [first, second] = await Promise.all([call(env, 'POST', `/${id}/keys`, { token: SAM, body }), call(env, 'POST', `/${id}/keys`, { token: SAM, body })]);
  assert.deepEqual([first.status, second.status].sort(), [201, 409], 'two rotations at once: one wins');
  assert.equal((await call(env, 'POST', `/${id}/messages`, { token: alex.token, body: cipher(2) })).status, 201);

  // Older epochs stay available 24 hours after they were superseded, for messages still under them, then go.
  let keys = (await call(env, 'GET', `/${id}/keys`, { token: alex.token })).json;
  assert.deepEqual(keys.key_wraps.map((w) => w.epoch), [1, 2]);
  env.advance(25 * 3600_000);
  keys = (await call(env, 'GET', `/${id}/keys`, { token: alex.token })).json;
  assert.deepEqual(keys.key_wraps.map((w) => w.epoch), [2]);
  await cleanupChannels(env, { now: Date.now() + 25 * 3600_000 });
  assert.deepEqual(env.DB.q('SELECT DISTINCT epoch FROM ch_key_wrap').map((x) => x.epoch), [2]);

  // Removal by the owner does the same.
  assert.equal((await call(env, 'DELETE', `/${id}/members/${alex.member_id}`, { token: SAM })).json.rekey_needed, true);
});

test('e2e: export and the database hold only ciphertext; deleting the channel removes the key wraps', async () => {
  const env = makeEnv();
  const { id, sam } = await e2eChannel(env);
  await call(env, 'POST', `/${id}/keys`, { token: SAM, body: { epoch: 1, wraps: [wrap(sam.member_id)] } });
  await call(env, 'POST', `/${id}/messages`, { token: sam.token, body: cipher(1) });
  const ex = await call(env, 'GET', `/${id}/export`, { token: SAM });
  assert.equal(ex.json.messages[0].parts[0].kind, 'data');
  assert.equal((await call(env, 'DELETE', `/${id}`, { token: SAM })).status, 200);
  for (const t of ['ch_channel', 'ch_member', 'ch_message', 'ch_key_wrap']) assert.equal(env.DB.q(`SELECT count(*) AS n FROM ${t}`)[0].n, 0, t);
});

test('B1 regression (issue #44): in an e2e channel a later joiner is served no pre-join ciphertext', async () => {
  const env = makeEnv();
  const { id, sam } = await e2eChannel(env);
  assert.equal((await call(env, 'POST', `/${id}/keys`, { token: SAM, body: { epoch: 1, wraps: [wrap(sam.member_id)] } })).status, 201);
  const alex = await join(env, id, 'Alex');
  assert.equal((await approve(env, id, alex.join_id, 1)).status, 200);
  const ashaTok = (await call(env, 'GET', `/${id}/join/${alex.join_id}`, { token: alex.poll_key })).json.token;
  assert.equal((await call(env, 'POST', `/${id}/messages`, { token: sam.token, body: cipher(1) })).status, 201);
  assert.equal((await call(env, 'POST', `/${id}/messages`, { token: ashaTok, body: cipher(1) })).status, 201);

  // The owner's client rotates before letting Riley in (the library does this on every approval), so Riley's only key
  // is epoch 2; and the relay serves him nothing from before his join in any case.
  const riley = await join(env, id, 'Riley');
  assert.equal((await call(env, 'POST', `/${id}/keys`, { token: SAM, body: { epoch: 2, wraps: [wrap(sam.member_id), wrap(alex.join_id)] } })).status, 201);
  assert.equal((await approve(env, id, riley.join_id, 2)).status, 200);
  const act = (await call(env, 'GET', `/${id}/join/${riley.join_id}`, { token: riley.poll_key })).json;
  assert.deepEqual(act.key_wraps.map((w) => w.epoch), [2], 'no wrap of an earlier epoch');
  const r = await call(env, 'GET', `/${id}/messages?after=0`, { token: act.token });
  assert.deepEqual(r.json.messages, []);
  assert.equal(r.json.next_after, 2);
  assert.equal(r.json.key_epoch, 2, 'reads tell members the current key epoch');
  assert.equal((await call(env, 'POST', `/${id}/messages`, { token: sam.token, body: cipher(2) })).status, 201);
  const later = await call(env, 'GET', `/${id}/messages?after=0`, { token: act.token });
  assert.deepEqual(later.json.messages.map((m) => m.metadata.key_epoch), [2]);
});

test('invite header: the relay builds no invite text for an e2e channel (only the owner\'s library holds the secret)', async () => {
  const env = makeEnv();
  const { id, sam } = await e2eChannel(env);
  assert.equal((await call(env, 'POST', `/${id}/keys`, { token: SAM, body: { epoch: 1, wraps: [wrap(sam.member_id)] } })).status, 201);
  const code = await call(env, 'POST', `/${id}/codes`, { token: SAM, body: {} });
  assert.equal(code.status, 201, code.text);
  assert.equal(code.json.invite_text, undefined);
});
