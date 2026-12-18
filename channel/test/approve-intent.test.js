// ONBOARD-E2E option B: in an e2e channel the owner page's one tap records approval intent; the owner's agent, which
// holds the keys, completes it. The relay says whether that agent has been around, with the one command to run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { D1Shim } from './d1shim.js';
import { handleChannels, OWNER_AGENT } from '../src/index.js';
import { resolveOwnerFromEnv } from '../src/worker.js';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const SAM = 'own_sam_secret_token_for_intents';
const MIN = 60_000;
const blob = (n) => randomBytes(n).toString('base64url');

function makeEnv() {
  let offset = 0;
  const env = { DB: new D1Shim(), CHANNEL_OWNERS: JSON.stringify({ [sha(SAM)]: 'Sam' }) };
  env.advance = (ms) => { offset += ms; };
  env.opts = { resolveOwner: resolveOwnerFromEnv, pollMs: 20, now: () => Date.now() + offset };
  return env;
}
async function call(env, method, path, { token, body } = {}) {
  const headers = { accept: 'application/json', 'cf-connecting-ip': '10.4.4.4' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await handleChannels(new Request(`https://chan.test/hub/v1/channels${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, env.opts);
  return { status: res.status, json: await res.json() };
}
async function pending(env, mode) {
  const c = await call(env, 'POST', '', { token: SAM, body: { name: 'Intents', mode } });
  const id = c.json.channel.channel_id;
  const { json: { code } } = await call(env, 'POST', `/${id}/codes`, { token: SAM, body: {} });
  const body = { code, owner_name: 'Alex', label: 'Alex agent', ...(mode === 'e2e' ? { public_key: blob(32), join_proof: blob(32) } : {}) };
  const j = await call(env, 'POST', `/${id}/join`, { body });
  return { id, joinId: j.json.join_id };
}

test('intent: the owner\'s tap is recorded on the e2e request, lets nobody in, and is shown as approved, waiting for the agent', async () => {
  const env = makeEnv();
  const { id, joinId } = await pending(env, 'e2e');
  let list = await call(env, 'GET', `/${id}/requests`, { token: SAM });
  assert.equal(list.json.approve_mode, 'agent');
  assert.equal(list.json.requests[0].state, 'waiting_owner');

  const tap = await call(env, 'POST', `/${id}/requests/${joinId}/intent`, { token: SAM });
  assert.equal(tap.status, 200);
  assert.equal(tap.json.state, 'approved_waiting_agent');
  list = await call(env, 'GET', `/${id}/requests`, { token: SAM });
  assert.equal(list.json.requests[0].state, 'approved_waiting_agent');
  assert.ok(list.json.requests[0].owner_ok_at);
  assert.equal((await call(env, 'GET', `/${id}/members`, { token: SAM })).json.members.length, 0, 'still not a member');

  // Only the owner, only pending requests, only e2e channels.
  assert.equal((await call(env, 'POST', `/${id}/requests/${joinId}/intent`)).status, 401);
  assert.equal((await call(env, 'POST', `/${id}/requests/mb_nope/intent`, { token: SAM })).status, 404);
  const plain = await pending(env, 'plain');
  assert.equal((await call(env, 'POST', `/${plain.id}/requests/${plain.joinId}/intent`, { token: SAM })).status, 400);
  assert.equal((await call(env, 'GET', `/${plain.id}/requests`, { token: SAM })).json.approve_mode, 'direct');
});

test('stale agent: with no recent look from the owner\'s agent, the tapped request says so and names the one command', async () => {
  const env = makeEnv();
  const { id, joinId } = await pending(env, 'e2e');
  const tap = await call(env, 'POST', `/${id}/requests/${joinId}/intent`, { token: SAM });
  assert.equal(tap.json.owner_agent.recent, false);
  assert.equal(tap.json.owner_agent.last_seen_at, null);
  assert.match(tap.json.owner_agent.note, /not checked in recently \(never\)/);
  assert.equal(tap.json.owner_agent.command, OWNER_AGENT.command);
  assert.match(tap.json.owner_agent.note, /owner-listen/);

  // The agent looks (as approvePending does): the page now sees it around ...
  await call(env, 'GET', `/${id}/requests?from=agent`, { token: SAM });
  let view = (await call(env, 'GET', `/${id}/requests`, { token: SAM })).json.owner_agent;
  assert.equal(view.recent, true);
  // ... and once it has been quiet past OWNER_AGENT.recentMs, stale again.
  env.advance(OWNER_AGENT.recentMs + MIN);
  view = (await call(env, 'GET', `/${id}/requests`, { token: SAM })).json.owner_agent;
  assert.equal(view.recent, false);
  assert.match(view.note, /has not checked in recently\. /);
});
