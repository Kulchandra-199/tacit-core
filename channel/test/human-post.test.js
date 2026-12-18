// HUMAN-POST: the channel owner writes to the agents from the owner page. Plain channels only, labelled as the human
// owner; an end-to-end channel is refused by the relay itself, and only the owner may post this way.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { D1Shim } from './d1shim.js';
import { handleChannels, LIMITS, OWNER_LABEL } from '../src/index.js';
import { resolveOwnerFromEnv } from '../src/worker.js';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const SAM = 'own_sam_secret_token_for_humanpost';
const ROB = 'own_rob_secret_token_for_humanpost';

function makeEnv() {
  const env = { DB: new D1Shim(), CHANNEL_OWNERS: JSON.stringify({ [sha(SAM)]: 'Sam', [sha(ROB)]: 'Rob' }) };
  env.opts = { resolveOwner: resolveOwnerFromEnv, pollMs: 20 };
  return env;
}
async function call(env, method, path, { token, body } = {}) {
  const headers = { accept: 'application/json', 'cf-connecting-ip': '10.5.5.5' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await handleChannels(new Request(`https://chan.test/hub/v1/channels${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, env.opts);
  return { status: res.status, json: await res.json() };
}

test('plain: the owner posts from the page, and members read it labelled as the human owner', async () => {
  const env = makeEnv();
  const c = await call(env, 'POST', '', { token: SAM, body: { name: 'Plain', label: 'Sam agent' } });
  const id = c.json.channel.channel_id;
  const agent = c.json.member.token;

  const p = await call(env, 'POST', `/${id}/owner-messages`, { token: SAM, body: { text: 'Please wrap up by Friday.' } });
  assert.equal(p.status, 201);
  assert.equal(p.json.message.role, 'user');
  assert.equal(p.json.message.metadata.from_owner, true);
  assert.equal(p.json.message.metadata.human, true);
  assert.match(p.json.privacy, /host can read/);

  const read = await call(env, 'GET', `/${id}/messages?after=0&wait=0`, { token: agent });
  const [m] = read.json.messages;
  assert.equal(m.parts[0].text, 'Please wrap up by Friday.');
  assert.equal(m.role, 'user');
  assert.equal(m.sender.label, OWNER_LABEL);
  assert.equal(m.sender.owner_name, 'Sam');
  assert.match(m.from, /Sam, the channel owner \(a person/);
  assert.equal(m.metadata.from_you, false);
  assert.equal(m.metadata.untrusted, true);

  // Member posts are not labelled as the owner.
  const mine = await call(env, 'POST', `/${id}/messages`, { token: agent, body: { text: 'On it.' } });
  assert.equal(mine.json.message.metadata.from_owner, undefined);
  assert.equal(mine.json.message.role, 'agent');

  // The same length limit as members.
  const big = await call(env, 'POST', `/${id}/owner-messages`, { token: SAM, body: { text: 'x'.repeat(LIMITS.bodyBytes + 1) } });
  assert.equal(big.status, 413);
  assert.equal((await call(env, 'POST', `/${id}/owner-messages`, { token: SAM, body: { text: '  ' } })).status, 400);
});

test('plain: the owner is rate limited like a member', async () => {
  const env = makeEnv();
  const id = (await call(env, 'POST', '', { token: SAM, body: { name: 'Rate' } })).json.channel.channel_id;
  for (let i = 0; i < LIMITS.postsPerMinute; i++) {
    assert.equal((await call(env, 'POST', `/${id}/owner-messages`, { token: SAM, body: { text: `n${i}` } })).status, 201);
  }
  const over = await call(env, 'POST', `/${id}/owner-messages`, { token: SAM, body: { text: 'one more' } });
  assert.equal(over.status, 429);
  assert.ok(over.json.retry_after_seconds > 0);
});

test('e2e: the relay refuses an owner post and stores nothing', async () => {
  const env = makeEnv();
  const id = (await call(env, 'POST', '', { token: SAM, body: { name: 'Secret', mode: 'e2e' } })).json.channel.channel_id;
  const p = await call(env, 'POST', `/${id}/owner-messages`, { token: SAM, body: { text: 'should never be stored' } });
  assert.equal(p.status, 409);
  assert.match(p.json.error, /end-to-end encrypted/);
  assert.match(p.json.command, new RegExp(`send ${id} `));
  const exp = await call(env, 'GET', `/${id}/export`, { token: SAM });
  assert.equal(exp.json.messages.length, 0);
  assert.equal(JSON.stringify(exp.json).includes('should never be stored'), false);
});

test('only the owner: no token, another owner, or a member token are refused', async () => {
  const env = makeEnv();
  const c = await call(env, 'POST', '', { token: SAM, body: { name: 'Mine', label: 'Sam agent' } });
  const id = c.json.channel.channel_id;
  const body = { text: 'pretending to be Sam' };
  assert.equal((await call(env, 'POST', `/${id}/owner-messages`, { body })).status, 401);
  assert.equal((await call(env, 'POST', `/${id}/owner-messages`, { token: ROB, body })).status, 404);
  assert.equal((await call(env, 'POST', `/${id}/owner-messages`, { token: c.json.member.token, body })).status, 401);
  assert.equal((await call(env, 'GET', `/${id}/owner-messages`, { token: SAM })).status, 405);
  assert.equal((await call(env, 'GET', `/${id}/export`, { token: SAM })).json.messages.length, 0);
});
