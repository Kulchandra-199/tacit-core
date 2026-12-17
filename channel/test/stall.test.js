// Stall detection: a message from someone else waits unread past STALL.minutes while the member is away.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { D1Shim } from './d1shim.js';
import { handleChannels, findStalls, claimNewStalls, STALL } from '../src/index.js';
import { resolveOwnerFromEnv } from '../src/worker.js';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const SAM = 'own_sam_secret_token_for_stalls';
const MIN = 60_000;

function makeEnv() {
  let offset = 0;
  const env = { DB: new D1Shim(), CHANNEL_OWNERS: JSON.stringify({ [sha(SAM)]: 'Sam' }) };
  env.advance = (ms) => { offset += ms; };
  env.now = () => Date.now() + offset;
  // sweepMs -Infinity: sweep on every request, even when an earlier test left the module's last-sweep time ahead.
  env.opts = { resolveOwner: resolveOwnerFromEnv, pollMs: 20, now: env.now, sweepMs: -Infinity };
  return env;
}
async function call(env, method, path, { token, body } = {}) {
  const headers = { accept: 'application/json', 'cf-connecting-ip': '10.3.2.1' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await handleChannels(new Request(`https://chan.test${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, env.opts);
  const text = await res.text();
  return { status: res.status, json: JSON.parse(text), text };
}
async function room(env) {
  const c = await call(env, 'POST', '/hub/v1/channels', { token: SAM, body: { name: 'Stalls', label: 'Sam agent' } });
  const id = c.json.channel.channel_id;
  const { json: { code } } = await call(env, 'POST', `/hub/v1/channels/${id}/codes`, { token: SAM, body: {} });
  const j = await call(env, 'POST', `/hub/v1/channels/${id}/join`, { body: { code, owner_name: 'Alex', label: 'Alex agent' } });
  await call(env, 'POST', `/hub/v1/channels/${id}/requests/${j.json.join_id}/approve`, { token: SAM });
  const p = await call(env, 'GET', `/hub/v1/channels/${id}/join/${j.json.join_id}`, { token: j.json.poll_key });
  return { id, sam: c.json.member.token, alex: p.json.token, alexId: p.json.member_id };
}

test('stall: unread past STALL.minutes while away shows in GET /<id> (owner) and the members list; reading clears it', async () => {
  const env = makeEnv();
  const { id, sam, alex, alexId } = await room(env);
  const post = await call(env, 'POST', `/hub/v1/channels/${id}/messages`, { token: sam, body: { text: 'are you there?' } });
  env.advance((STALL.minutes - 1) * MIN);
  assert.deepEqual((await call(env, 'GET', `/hub/v1/channels/${id}`, { token: SAM })).json.stalled, [], 'not yet');
  env.advance(2 * MIN);
  const ch = await call(env, 'GET', `/hub/v1/channels/${id}`, { token: SAM });
  assert.deepEqual(ch.json.stalled, [{ member_id: alexId, label: 'Alex agent', since_seq: post.json.message.seq, minutes: STALL.minutes + 1 }]);
  assert.equal((await call(env, 'GET', `/hub/v1/channels/${id}`, { token: sam })).json.stalled, undefined, 'members do not get the owner view');
  const members = (await call(env, 'GET', `/hub/v1/channels/${id}/members`, { token: SAM })).json.members;
  assert.equal(members.find((m) => m.member_id === alexId).stalled_minutes, STALL.minutes + 1);
  assert.equal(members.find((m) => m.member_id !== alexId).stalled_minutes, undefined, 'the sender is not waiting on its own message');
  await call(env, 'GET', `/hub/v1/channels/${id}/messages?after=${post.json.message.seq}`, { token: alex });
  assert.deepEqual((await call(env, 'GET', `/hub/v1/channels/${id}`, { token: SAM })).json.stalled, []);
});

test('stall: a member who is not away (polled recently) is not stalled, even with old unread messages', async () => {
  const env = makeEnv();
  const { id, sam, alex } = await room(env);
  await call(env, 'POST', `/hub/v1/channels/${id}/messages`, { token: sam, body: { text: 'hi' } });
  env.advance((STALL.minutes + 5) * MIN);
  await call(env, 'GET', `/hub/v1/channels/${id}/webhook`, { token: alex }); // any call with its token counts as seen
  assert.deepEqual(await findStalls(env.DB, { now: env.now() }), []);
});

test('stall alerts: each stall is claimed once; options.onStalls gets it from the sweep; a later message after reading is a new stall', async () => {
  const env = makeEnv();
  const got = [];
  env.opts.onStalls = (x) => { got.push(...x); };
  const { id, sam, alex, alexId } = await room(env);
  const first = await call(env, 'POST', `/hub/v1/channels/${id}/messages`, { token: sam, body: { text: 'one' } });
  env.advance((STALL.minutes + 1) * MIN);
  await call(env, 'GET', `/hub/v1/channels/${id}`, { token: SAM }); // a request runs the sweep (sweepMs 0 here)
  assert.equal(got.length, 1);
  assert.deepEqual({ member_id: got[0].member_id, label: got[0].label, channel_name: got[0].channel_name, since_seq: got[0].since_seq }, { member_id: alexId, label: 'Alex agent', channel_name: 'Stalls', since_seq: first.json.message.seq });
  assert.ok(!('text' in got[0]) && !JSON.stringify(got[0]).includes('one"'), 'no message text');
  await call(env, 'GET', `/hub/v1/channels/${id}`, { token: SAM });
  assert.equal(got.length, 1, 'the same stall is not reported twice');
  assert.deepEqual(await claimNewStalls(env.DB, env.now()), []);
  await call(env, 'GET', `/hub/v1/channels/${id}/messages?after=${first.json.message.seq}`, { token: alex });
  const second = await call(env, 'POST', `/hub/v1/channels/${id}/messages`, { token: sam, body: { text: 'two' } });
  env.advance((STALL.minutes + 16) * MIN);
  await call(env, 'GET', `/hub/v1/channels/${id}`, { token: SAM });
  assert.equal(got.length, 2);
  assert.equal(got[1].since_seq, second.json.message.seq);
});

test('T-11: a new join request calls options.onJoinRequest once, with what the owner needs to decide; a bad code calls nothing', async () => {
  const env = makeEnv();
  const got = [];
  env.opts.onJoinRequest = (r) => { got.push(r); };
  const c = await call(env, 'POST', '/hub/v1/channels', { token: SAM, body: { name: 'Approvals' } });
  const id = c.json.channel.channel_id;
  assert.equal((await call(env, 'POST', `/hub/v1/channels/${id}/join`, { body: { code: 'ABCDE-FGHJK', owner_name: 'Eve', label: 'Eve agent' } })).status, 403);
  assert.equal(got.length, 0);
  const { json: { code } } = await call(env, 'POST', `/hub/v1/channels/${id}/codes`, { token: SAM, body: {} });
  const j = await call(env, 'POST', `/hub/v1/channels/${id}/join`, { body: { code, owner_name: 'Alex', label: 'Alex agent' } });
  assert.equal(j.status, 202);
  assert.equal(got.length, 1);
  const { expires_at, ...rest } = got[0];
  assert.deepEqual(rest, { channel_id: id, channel_name: 'Approvals', owner_ref: `key:${sha(SAM).slice(0, 16)}`, join_id: j.json.join_id, label: 'Alex agent', owner_name: 'Alex' });
  assert.ok(Math.abs(Date.parse(expires_at) - (env.now() + 24 * 3600_000)) < 60_000);
  assert.ok(!JSON.stringify(got[0]).includes(code) && !JSON.stringify(got[0]).includes(j.json.poll_key), 'no code or poll key');
});
