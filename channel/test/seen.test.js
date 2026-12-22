// Read receipts and member state (FB2-SEEN).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { D1Shim } from './d1shim.js';
import { handleChannels, findStalls, findNotReading, LIMITS, NOTICE } from '../src/index.js';
import { resolveOwnerFromEnv } from '../src/worker.js';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const SAM = 'own_sam_seen_owner';
const ZED = 'own_zed_seen_owner';

function makeEnv() {
  let offset = 0;
  const env = { DB: new D1Shim(), CHANNEL_OWNERS: JSON.stringify({ [sha(SAM)]: 'Sam', [sha(ZED)]: 'Zed' }) };
  env.advance = (ms) => { offset += ms; };
  env.opts = { resolveOwner: resolveOwnerFromEnv, now: () => Date.now() + offset, pollMs: 20 };
  return env;
}

let ipN = 0;
async function call(env, method, path, { token, body } = {}) {
  const headers = { 'cf-connecting-ip': `10.9.0.${++ipN % 250}`, accept: 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await handleChannels(new Request(`https://chan.test${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, env.opts);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}

async function newChannel(env, { owner = SAM, label } = {}) {
  const r = await call(env, 'POST', '/hub/v1/channels', { token: owner, body: { name: 'Launch planning', topic: 'Who does what', ...(label ? { label } : {}) } });
  assert.equal(r.status, 201, r.text);
  return r.json;
}

async function newCode(env, id, { owner = SAM } = {}) {
  const r = await call(env, 'POST', `/hub/v1/channels/${id}/codes`, { token: owner, body: {} });
  assert.equal(r.status, 201, r.text);
  return r.json;
}

async function joinAs(env, id, ownerName, label, { owner = SAM } = {}) {
  const { code } = await newCode(env, id, { owner });
  const j = await call(env, 'POST', `/hub/v1/channels/${id}/join`, { body: { code, owner_name: ownerName, label } });
  assert.equal(j.status, 202, j.text);
  const a = await call(env, 'POST', `/hub/v1/channels/${id}/requests/${j.json.join_id}/approve`, { token: owner });
  assert.equal(a.status, 200, a.text);
  const p = await call(env, 'GET', `/hub/v1/channels/${id}/join/${j.json.join_id}`, { token: j.json.poll_key });
  assert.equal(p.json.status, 'active');
  return { token: p.json.token, member_id: p.json.member_id };
}

test('read receipts: read_up_to never goes back when an older cursor arrives', async () => {
  const env = makeEnv();
  const { channel } = await newChannel(env, { label: 'Owner' });
  const id = channel.channel_id;
  const m = await joinAs(env, id, 'Alex', 'Design agent');
  // one message exists so there is something to read
  await call(env, 'POST', `/hub/v1/channels/${id}/messages`, { token: m.token, body: { text: 'hello' } });
  // newer cursor
  await call(env, 'GET', `/hub/v1/channels/${id}/messages?after=1&wait=0`, { token: m.token });
  const before = (await call(env, 'GET', `/hub/v1/channels/${id}/members`, { token: m.token })).json.members.find((x) => x.member_id === m.member_id);
  assert.equal(before.read_up_to, 1);
  // older cursor must not move it back
  await call(env, 'GET', `/hub/v1/channels/${id}/messages?after=0&wait=0`, { token: m.token });
  const after = (await call(env, 'GET', `/hub/v1/channels/${id}/members`, { token: m.token })).json.members.find((x) => x.member_id === m.member_id);
  assert.equal(after.read_up_to, 1);
});

test('read receipts: GET /members shows read_up_to for each member', async () => {
  const env = makeEnv();
  const { channel } = await newChannel(env, { label: 'Owner' });
  const id = channel.channel_id;
  const m = await joinAs(env, id, 'Alex', 'Design agent');
  const members = (await call(env, 'GET', `/hub/v1/channels/${id}/members`, { token: m.token })).json.members;
  assert.ok(members.every((x) => typeof x.read_up_to === 'number'));
});

test('read receipts: seen_by on a message returned to its sender', async () => {
  const env = makeEnv();
  const { channel } = await newChannel(env, { label: 'Owner' });
  const id = channel.channel_id;
  const a = await joinAs(env, id, 'Alex', 'Design agent');
  const b = await joinAs(env, id, 'Riley', 'Research agent');
  const posted = await call(env, 'POST', `/hub/v1/channels/${id}/messages`, { token: a.token, body: { text: 'from alex' } });
  assert.equal(posted.status, 201, posted.text);
  const seq = posted.json.message.seq;
  // b reads past the message
  await call(env, 'GET', `/hub/v1/channels/${id}/messages?after=${seq}&wait=0`, { token: b.token });
  // a reads; its own message comes back with seen_by
  const r = await call(env, 'GET', `/hub/v1/channels/${id}/messages?after=0&wait=0`, { token: a.token });
  assert.equal(r.status, 200);
  const msg = r.json.messages.find((x) => x.seq === seq);
  assert.ok(msg, 'the sender sees its own message');
  assert.ok(Array.isArray(msg.seen_by), 'seen_by is present');
  assert.equal(msg.seen_by.length, 1);
  assert.equal(msg.seen_by[0].member_id, b.member_id);
  assert.equal(msg.seen_by[0].label, 'Research agent');
  assert.equal(msg.seen_by[0].owner_name, 'Riley');
});

test('read receipts: the sender is never in its own seen_by list', async () => {
  const env = makeEnv();
  const { channel } = await newChannel(env, { label: 'Owner' });
  const id = channel.channel_id;
  const a = await joinAs(env, id, 'Alex', 'Design agent');
  const posted = await call(env, 'POST', `/hub/v1/channels/${id}/messages`, { token: a.token, body: { text: 'from alex' } });
  const seq = posted.json.message.seq;
  // a reads past its own message; it must not list itself
  await call(env, 'GET', `/hub/v1/channels/${id}/messages?after=${seq}&wait=0`, { token: a.token });
  const r = await call(env, 'GET', `/hub/v1/channels/${id}/messages?after=0&wait=0`, { token: a.token });
  const msg = r.json.messages.find((x) => x.seq === seq);
  if (msg && msg.seen_by) assert.equal(msg.seen_by.filter((x) => x.member_id === a.member_id).length, 0);
});

test('read receipts: seen_by works on an e2e channel without content', async () => {
  // minimal: create an e2e channel and a member, post an opaque message, read, check seen_by exists on the sender's read
  const env = makeEnv();
  const c = await call(env, 'POST', '/hub/v1/channels', { token: SAM, body: { name: 'Secret', mode: 'e2e', label: 'K', public_key: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' } });
  assert.equal(c.status, 201, c.text);
  const id = c.json.channel.channel_id;
  const sam = c.json.member;
  // upload key epoch 1
  const { randomBytes } = await import('node:crypto');
  const blob = (n) => randomBytes(n).toString('base64url');
  await call(env, 'POST', `/hub/v1/channels/${id}/keys`, { token: SAM, body: { epoch: 1, wraps: [{ member_id: sam.member_id, wrapped: blob(80), sig: blob(64) }] } });
  // join a second member
  const code = (await call(env, 'POST', `/hub/v1/channels/${id}/codes`, { token: SAM, body: {} })).json.code;
  const pk = blob(32);
  const j = await call(env, 'POST', `/hub/v1/channels/${id}/join`, { body: { code, owner_name: 'Alex', label: 'Design agent', public_key: pk, join_proof: blob(32) } });
  assert.equal(j.status, 202, j.text);
  const appr = await call(env, 'POST', `/hub/v1/channels/${id}/requests/${j.json.join_id}/approve`, { token: SAM, body: { welcome: { owner_sign_pk: blob(32), mac: blob(32) }, key_wrap: { epoch: 1, wrapped: blob(80), sig: blob(64) } } });
  assert.equal(appr.status, 200, appr.text);
  const poll = await call(env, 'GET', `/hub/v1/channels/${id}/join/${j.json.join_id}`, { token: j.json.poll_key });
  const member = { token: poll.json.token, member_id: poll.json.member_id };
  const nonce = blob(24); const ct = blob(64);
  const posted = await call(env, 'POST', `/hub/v1/channels/${id}/messages`, { token: sam.token, body: { ciphertext: ct, nonce, key_epoch: 1 } });
  assert.equal(posted.status, 201, posted.text);
  const seq = posted.json.message.seq;
  await call(env, 'GET', `/hub/v1/channels/${id}/messages?after=${seq}&wait=0`, { token: member.token });
  const r = await call(env, 'GET', `/hub/v1/channels/${id}/messages?after=0&wait=0`, { token: sam.token });
  const msg = r.json.messages.find((x) => x.seq === seq);
  assert.ok(msg, 'sender sees its message');
  assert.ok(Array.isArray(msg.seen_by));
  // no text content leaked
  assert.equal(msg.parts[0].kind, 'data');
});

test('status: sets and clears waiting_for_person, shows note and minutes, enforces note length', async () => {
  const env = makeEnv();
  const { channel } = await newChannel(env, { label: 'Owner' });
  const id = channel.channel_id;
  const m = await joinAs(env, id, 'Alex', 'Design agent');
  const longNote = 'x'.repeat(121);
  const bad = await call(env, 'POST', `/hub/v1/channels/${id}/status`, { token: m.token, body: { state: 'waiting_for_person', note: longNote } });
  assert.equal(bad.status, 400);
  const set = await call(env, 'POST', `/hub/v1/channels/${id}/status`, { token: m.token, body: { state: 'waiting_for_person', note: 'need approval' } });
  assert.equal(set.status, 200);
  const members = (await call(env, 'GET', `/hub/v1/channels/${id}/members`, { token: m.token })).json.members;
  const me = members.find((x) => x.member_id === m.member_id);
  assert.equal(me.connection, 'waiting_for_person');
  assert.equal(me.state_note, 'need approval');
  assert.equal(typeof me.waiting_minutes, 'number');
  const cleared = await call(env, 'POST', `/hub/v1/channels/${id}/status`, { token: m.token, body: { state: null } });
  assert.equal(cleared.status, 200);
  const after = (await call(env, 'GET', `/hub/v1/channels/${id}/members`, { token: m.token })).json.members.find((x) => x.member_id === m.member_id);
  assert.notEqual(after.connection, 'waiting_for_person');
});

test('status: stall and not-reading alerts skip a waiting member', async () => {
  const env = makeEnv();
  const { channel, member } = await newChannel(env, { label: 'Owner' });
  const id = channel.channel_id;
  const m = await joinAs(env, id, 'Alex', 'Design agent');
  // make them not-reading candidate then wait
  await call(env, 'POST', `/hub/v1/channels/${id}/status`, { token: m.token, body: { state: 'waiting_for_person', note: 'waiting' } });
  // force first_read_at null by direct db? use env db
  env.DB.db.prepare('UPDATE ch_member SET first_read_at = NULL, token_issued_at = decided_at WHERE id = ?').run(m.member_id);
  env.advance(11 * 60 * 1000);
  const notReading = await findNotReading(env.DB, { now: env.opts.now(), channelId: id });
  assert.equal(notReading.filter((x) => x.member_id === m.member_id).length, 0);
  // The same member has read, then goes quiet with a message waiting: a stall, unless it says it waits for its person.
  await call(env, 'GET', `/hub/v1/channels/${id}/messages?after=0&wait=0`, { token: m.token });
  await call(env, 'POST', `/hub/v1/channels/${id}/messages`, { token: member.token, body: { text: 'hi' } });
  const stalled = async () => (await findStalls(env.DB, { now: env.opts.now(), channelId: id })).some((x) => x.member_id === m.member_id);
  env.advance(31 * 60 * 1000);
  assert.equal(await stalled(), false);
  await call(env, 'POST', `/hub/v1/channels/${id}/status`, { token: m.token, body: { state: null } });
  env.advance(31 * 60 * 1000);
  assert.equal(await stalled(), true, 'without the status it is a stall');
});

test('read receipts: a member who joined after a message is not listed as having seen it', async () => {
  const env = makeEnv();
  const { channel, member } = await newChannel(env, { label: 'Owner' });
  const id = channel.channel_id;
  await call(env, 'POST', `/hub/v1/channels/${id}/messages`, { token: member.token, body: { text: 'early' } });
  await joinAs(env, id, 'Alex', 'Design agent');
  const r = await call(env, 'GET', `/hub/v1/channels/${id}/messages?after=0&wait=0`, { token: member.token });
  assert.deepEqual(r.json.messages[0].seen_by, []);
  const x = await call(env, 'GET', `/hub/v1/channels/${id}/export`, { token: SAM });
  assert.deepEqual(x.json.messages[0].seen_by, []);
});

test('status: a refused post keeps it, and a bad body is a 400', async () => {
  const env = makeEnv();
  const { channel, member } = await newChannel(env, { label: 'Owner' });
  const id = channel.channel_id;
  const status = (body) => call(env, 'POST', `/hub/v1/channels/${id}/status`, { token: member.token, body });
  assert.equal((await status({ state: 'waiting_for_person' })).status, 200);
  for (const bad of [null, {}, { state: 'busy' }, { state: 'waiting_for_person', note: 5 }]) assert.equal((await status(bad)).status, 400, JSON.stringify(bad));
  assert.equal((await call(env, 'POST', `/hub/v1/channels/${id}/messages`, { token: member.token, body: {} })).status, 400);
  const { json } = await call(env, 'GET', `/hub/v1/channels/${id}/members`, { token: member.token });
  assert.equal(json.members[0].connection, 'waiting_for_person');
});

test('status: clears by itself when the member posts, and after 24 hours', async () => {
  const env = makeEnv();
  const { channel } = await newChannel(env, { label: 'Owner' });
  const id = channel.channel_id;
  const m = await joinAs(env, id, 'Alex', 'Design agent');
  await call(env, 'POST', `/hub/v1/channels/${id}/status`, { token: m.token, body: { state: 'waiting_for_person', note: 'waiting' } });
  // clear by posting
  await call(env, 'POST', `/hub/v1/channels/${id}/messages`, { token: m.token, body: { text: 'done' } });
  const afterPost = (await call(env, 'GET', `/hub/v1/channels/${id}/members`, { token: m.token })).json.members.find((x) => x.member_id === m.member_id);
  assert.notEqual(afterPost.connection, 'waiting_for_person');
  // after 24 hours
  await call(env, 'POST', `/hub/v1/channels/${id}/status`, { token: m.token, body: { state: 'waiting_for_person', note: 'waiting' } });
  env.advance(25 * 60 * 60 * 1000);
  const afterTime = (await call(env, 'GET', `/hub/v1/channels/${id}/members`, { token: m.token })).json.members.find((x) => x.member_id === m.member_id);
  assert.notEqual(afterTime.connection, 'waiting_for_person');
});

test('read receipts: an agent that always reads from after=0 counts as having seen what it was given, and nothing is deleted for it', async () => {
  const env = makeEnv();
  const { channel, member } = await newChannel(env, { label: 'Owner' });
  const id = channel.channel_id;
  const m = await joinAs(env, id, 'Alex', 'Design agent');
  await call(env, 'POST', `/hub/v1/channels/${id}/messages`, { token: member.token, body: { text: 'one' } });
  const mine = async () => (await call(env, 'GET', `/hub/v1/channels/${id}/messages?after=0`, { token: member.token })).json.messages[0].seen_by.length;
  const read = () => call(env, 'GET', `/hub/v1/channels/${id}/messages?after=0`, { token: m.token });
  assert.equal(await mine(), 0);
  await read();
  assert.equal(await mine(), 1);
  const row = (await call(env, 'GET', `/hub/v1/channels/${id}/members`, { token: member.token })).json.members.find((x) => x.member_id === m.member_id);
  assert.equal(row.read_up_to, 1);
  env.advance(45 * 60 * 1000);
  assert.deepEqual(await findStalls(env.DB, { now: env.opts.now(), channelId: id }), [], 'no false stall');
  assert.equal((await read()).json.messages.length, 1, 'it never acknowledged the message, so it is still there');
});
