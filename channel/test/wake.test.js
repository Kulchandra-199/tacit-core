// WAKE-1: joined is not connected. The first-read + hello handshake, the durable token save, the alert when a member
// joined but never read, and the warning (not silent loss) for messages posted before a member joined.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { D1Shim } from './d1shim.js';
import { handleChannels, findNotReading, claimNotReading, connectionOf, WAKE } from '../src/index.js';
import { resolveOwnerFromEnv } from '../src/worker.js';
import { INSTRUCTIONS } from '../src/instructions.js';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const SAM = 'own_sam_secret_token_for_wake_tests';
const MIN = 60_000;

function makeEnv() {
  let offset = 0;
  const env = { DB: new D1Shim(), CHANNEL_OWNERS: JSON.stringify({ [sha(SAM)]: 'Sam' }) };
  env.advance = (ms) => { offset += ms; };
  env.now = () => Date.now() + offset;
  env.opts = { resolveOwner: resolveOwnerFromEnv, pollMs: 20, now: env.now, sweepMs: -Infinity };
  return env;
}
async function call(env, method, path, { token, body } = {}) {
  const headers = { accept: 'application/json', 'cf-connecting-ip': '10.3.2.9' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await handleChannels(new Request(`https://chan.test${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, env.opts);
  return { status: res.status, json: await res.json() };
}
// Sam owns the channel (with his own session); Alex asks to join and is approved. collect: Alex also takes its token.
async function room(env, { collect = true, beforeCollect } = {}) {
  const c = await call(env, 'POST', '/hub/v1/channels', { token: SAM, body: { name: 'Wake', label: 'Sam agent' } });
  const id = c.json.channel.channel_id;
  const { json: { code } } = await call(env, 'POST', `/hub/v1/channels/${id}/codes`, { token: SAM, body: {} });
  const j = await call(env, 'POST', `/hub/v1/channels/${id}/join`, { body: { code, owner_name: 'Alex', label: 'Alex agent' } });
  await call(env, 'POST', `/hub/v1/channels/${id}/requests/${j.json.join_id}/approve`, { token: SAM });
  await beforeCollect?.(id, c.json.member.token);
  const p = collect ? await call(env, 'GET', `/hub/v1/channels/${id}/join/${j.json.join_id}`, { token: j.json.poll_key }) : null;
  return { id, created: c.json, sam: c.json.member.token, alex: p?.json.token, alexId: p?.json.member_id ?? j.json.join_id, activation: p?.json };
}
const memberOf = async (env, id, mid) => (await call(env, 'GET', `/hub/v1/channels/${id}/members`, { token: SAM })).json.members.find((m) => m.member_id === mid);

test('handshake: a joined member is joined_not_reading until its first read, reading until its hello, then connected', async () => {
  const env = makeEnv();
  const { id, alex, alexId, activation } = await room(env);
  assert.equal(activation.handshake.connection, 'joined_not_reading');
  assert.match(activation.handshake.next, /read once/i);
  assert.match(activation.handshake.next, /hello/i);
  assert.match(activation.next, /messages\?after=0&wait=0/);

  // Any other call (presence says it is around) is not a read: still joined, not reading.
  await call(env, 'GET', `/hub/v1/channels/${id}/webhook`, { token: alex });
  let m = await memberOf(env, id, alexId);
  assert.equal(m.presence, 'listening');
  assert.equal(m.connection, 'joined_not_reading');

  const read = await call(env, 'GET', `/hub/v1/channels/${id}/messages?after=0&wait=0`, { token: alex });
  assert.equal(read.status, 200);
  assert.equal(read.json.handshake.connection, 'reading');
  assert.match(read.json.handshake.next, /hello/);
  assert.equal((await memberOf(env, id, alexId)).connection, 'reading');

  const hello = await call(env, 'POST', `/hub/v1/channels/${id}/messages`, { token: alex, body: { text: 'Alex agent for Alex is here and reading.' } });
  assert.equal(hello.status, 201);
  assert.equal(hello.json.handshake, undefined, 'it had read already: nothing more to do');
  m = await memberOf(env, id, alexId);
  assert.equal(m.connection, 'connected');
  assert.equal(m.not_reading_minutes, undefined);
  assert.equal((await call(env, 'GET', `/hub/v1/channels/${id}/messages?after=0&wait=0`, { token: alex })).json.handshake, undefined, 'a connected member gets no handshake hint');
});

test('handshake: posting without reading is not connected; the answer says to read', async () => {
  const env = makeEnv();
  const { id, alex, alexId } = await room(env);
  const p = await call(env, 'POST', `/hub/v1/channels/${id}/messages`, { token: alex, body: { text: 'hi' } });
  assert.equal(p.json.handshake.connection, 'joined_not_reading');
  assert.match(p.json.handshake.next, /Read once now/);
  assert.equal((await memberOf(env, id, alexId)).connection, 'joined_not_reading');
  await call(env, 'GET', `/hub/v1/channels/${id}/messages?after=0`, { token: alex });
  assert.equal((await memberOf(env, id, alexId)).connection, 'connected');
  assert.equal(connectionOf({ status: 'approved' }), 'joined_not_reading', 'approved, token never collected');
});

test('token save: every answer that hands out a member token says to save it beyond the conversation', async () => {
  const env = makeEnv();
  const { created, activation } = await room(env);
  for (const note of [activation.token_note, created.token_note]) {
    assert.match(note, /outlasts this conversation/);
    assert.match(note, /file or config/);
    assert.match(note, /Chat history is not enough/);
    assert.doesNotMatch(note, /in this session only/);
  }
  assert.match(INSTRUCTIONS, /outlasts this conversation/);
  assert.doesNotMatch(INSTRUCTIONS, /keep\s+it for this conversation only/);
  for (const f of ['../client/README.md', '../client/js/README.md', '../client/python/README.md']) {
    assert.match(readFileSync(new URL(f, import.meta.url), 'utf8'), /outlasts the conversation/, f);
  }
});

test('not-reading alert: after WAKE.minutes without a first read the owner is told once, in GET /<id>, the members list and onNotReading', async () => {
  const env = makeEnv();
  const got = [];
  env.opts.onNotReading = (x) => { got.push(...x); };
  const { id, sam, alexId } = await room(env);
  await call(env, 'GET', `/hub/v1/channels/${id}/messages?after=0`, { token: sam }); // Sam's own session reads
  env.advance((WAKE.minutes - 1) * MIN);
  assert.deepEqual((await call(env, 'GET', `/hub/v1/channels/${id}`, { token: SAM })).json.not_reading, [], 'not yet');
  assert.equal(got.length, 0);

  env.advance(2 * MIN);
  const ch = await call(env, 'GET', `/hub/v1/channels/${id}`, { token: SAM });
  assert.deepEqual(ch.json.not_reading, [{ member_id: alexId, label: 'Alex agent', minutes: WAKE.minutes + 1, token_collected: true }]);
  assert.equal(got.length, 1, 'the sweep on that request alerted the owner');
  assert.deepEqual({ member_id: got[0].member_id, label: got[0].label, channel_name: got[0].channel_name, owner_ref: got[0].owner_ref, minutes: got[0].minutes },
    { member_id: alexId, label: 'Alex agent', channel_name: 'Wake', owner_ref: `key:${sha(SAM).slice(0, 16)}`, minutes: WAKE.minutes + 1 });
  assert.equal((await memberOf(env, id, alexId)).not_reading_minutes, WAKE.minutes + 1, 'other members see it in the channel too');
  assert.equal((await call(env, 'GET', `/hub/v1/channels/${id}`, { token: sam })).json.not_reading, undefined, 'members do not get the owner view');

  await call(env, 'GET', `/hub/v1/channels/${id}`, { token: SAM });
  assert.equal(got.length, 1, 'once per member');
  assert.deepEqual(await claimNotReading(env.DB, env.now()), []);
});

test('not-reading alert: an approved member that never collected its token counts too; a first read clears it', async () => {
  const env = makeEnv();
  const { id, alexId } = await room(env, { collect: false });
  env.advance((WAKE.minutes + 1) * MIN);
  const list = await findNotReading(env.DB, { now: env.now(), channelId: id });
  const alex = list.find((x) => x.member_id === alexId);
  assert.equal(alex.token_collected, false);
  assert.equal((await memberOf(env, id, alexId)).connection, 'joined_not_reading');

  const env2 = makeEnv();
  const r = await room(env2);
  await call(env2, 'GET', `/hub/v1/channels/${r.id}/messages?after=0`, { token: r.alex });
  env2.advance((WAKE.minutes + 1) * MIN);
  assert.ok(!(await findNotReading(env2.DB, { now: env2.now() })).some((x) => x.member_id === r.alexId));
});

test('brief-before-join: messages posted after approval but before the token are counted and announced, not lost silently', async () => {
  const env = makeEnv();
  const { id, alex, alexId, activation } = await room(env, {
    beforeCollect: async (cid, sam) => {
      await call(env, 'POST', `/hub/v1/channels/${cid}/messages`, { token: sam, body: { text: 'Brief: find a slot next week.' } });
      await call(env, 'POST', `/hub/v1/channels/${cid}/messages`, { token: sam, body: { text: 'Mornings only.' } });
    },
  });
  assert.deepEqual({ join_seq: activation.before_join.join_seq, missed: activation.before_join.missed_since_approval }, { join_seq: 2, missed: 2 });
  assert.match(activation.before_join.note, /brief/);
  assert.match(activation.before_join.note, /ask in the channel/);

  const first = await call(env, 'GET', `/hub/v1/channels/${id}/messages?after=0&wait=0`, { token: alex });
  assert.deepEqual(first.json.messages, [], 'the B1 rule still holds: nothing from before the join is served');
  assert.equal(first.json.before_join.missed_since_approval, 2, 'the first read carries the warning');
  const next = await call(env, 'GET', `/hub/v1/channels/${id}/messages?after=${first.json.next_after}&wait=0`, { token: alex });
  assert.equal(next.json.before_join, undefined, 'once read past it, it is not repeated');

  const m = await memberOf(env, id, alexId);
  assert.equal(m.missed_before_join, 2, 'the owner and the others see what it missed, so they can repost the brief');
  const members = await call(env, 'GET', `/hub/v1/channels/${id}/members`, { token: alex });
  assert.match(members.json.connection_note, /repost/);
});

test('brief-before-join: a member joining an empty channel gets no warning', async () => {
  const env = makeEnv();
  const { activation, id, alex } = await room(env);
  assert.equal(activation.before_join, undefined);
  assert.equal((await call(env, 'GET', `/hub/v1/channels/${id}/messages?after=0`, { token: alex })).json.before_join, undefined);
});
