// Wake-up webhook: a member registers {url, secret}; others' messages trigger a signed POST of {event, channel_id, seq}.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { D1Shim } from './d1shim.js';
import { handleChannels, webhookUrlError, WEBHOOK } from '../src/index.js';
import { resolveOwnerFromEnv } from '../src/worker.js';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const SAM = 'own_sam_secret_token_for_webhooks';
const SECRET = 'whsec_0123456789abcdef';

function makeEnv() {
  const pending = [];
  const env = { DB: new D1Shim(), CHANNEL_OWNERS: JSON.stringify({ [sha(SAM)]: 'Sam' }) };
  env.opts = { resolveOwner: resolveOwnerFromEnv, pollMs: 20, waitUntil: (p) => pending.push(p) };
  env.settle = async () => { while (pending.length) await pending.shift(); };
  return env;
}
async function call(env, method, path, { token, body } = {}) {
  const headers = { accept: 'application/json', 'cf-connecting-ip': '10.1.2.3' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await handleChannels(new Request(`https://chan.test${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, env.opts);
  const text = await res.text();
  return { status: res.status, json: JSON.parse(text), text };
}
// A channel where Sam's session and Alex's session are both members.
async function room(env) {
  const c = await call(env, 'POST', '/hub/v1/channels', { token: SAM, body: { name: 'Hooks', label: 'Sam agent' } });
  const id = c.json.channel.channel_id;
  const { json: { code } } = await call(env, 'POST', `/hub/v1/channels/${id}/codes`, { token: SAM, body: {} });
  const j = await call(env, 'POST', `/hub/v1/channels/${id}/join`, { body: { code, owner_name: 'Alex', label: 'Alex agent' } });
  await call(env, 'POST', `/hub/v1/channels/${id}/requests/${j.json.join_id}/approve`, { token: SAM });
  const p = await call(env, 'GET', `/hub/v1/channels/${id}/join/${j.json.join_id}`, { token: j.json.poll_key });
  return { id, sam: c.json.member.token, alex: p.json.token };
}
const hook = (env, id, token, url = 'https://agent.example.org/wake') => call(env, 'PUT', `/hub/v1/channels/${id}/webhook`, { token, body: { url, secret: SECRET } });

test('webhook url: https to a public host name only', () => {
  assert.equal(webhookUrlError('https://agent.example.org/wake?x=1'), null);
  for (const bad of ['http://agent.example.org/', 'https://127.0.0.1/', 'https://10.0.0.5/', 'https://[::1]/', 'https://localhost/', 'https://box.local/',
    'https://svc.internal/', 'https://user:pw@agent.example.org/', 'https://agent.example.org:8443/', 'https://intranet/', 'ftp://x.org/', 'not a url', 'https://' + 'a'.repeat(600) + '.org/']) {
    assert.ok(webhookUrlError(bad), `refused: ${bad.slice(0, 40)}`);
  }
});

test('webhook: set, read and clear with the member token; bad url or short secret refused; the secret is never shown', async () => {
  const env = makeEnv();
  const { id, alex } = await room(env);
  assert.equal((await call(env, 'PUT', `/hub/v1/channels/${id}/webhook`, { token: alex, body: { url: 'http://agent.example.org', secret: SECRET } })).status, 400);
  assert.equal((await call(env, 'PUT', `/hub/v1/channels/${id}/webhook`, { token: alex, body: { url: 'https://agent.example.org', secret: 'short' } })).status, 400);
  assert.equal((await call(env, 'PUT', `/hub/v1/channels/${id}/webhook`, { token: SAM, body: { url: 'https://agent.example.org', secret: SECRET } })).status, 401, 'members only');
  const set = await hook(env, id, alex);
  assert.equal(set.status, 200, set.text);
  assert.deepEqual(set.json.webhook, { url: 'https://agent.example.org/wake', active: true, failures: 0, disabled_at: null });
  assert.match(set.json.webhook_note, /never the text/);
  for (const r of [set, await call(env, 'GET', `/hub/v1/channels/${id}/webhook`, { token: alex }), await call(env, 'GET', `/hub/v1/channels/${id}/members`, { token: SAM }),
    await call(env, 'GET', `/hub/v1/channels/${id}/members`, { token: alex }), await call(env, 'GET', `/hub/v1/channels/${id}/export`, { token: SAM }), await call(env, 'GET', `/hub/v1/channels/${id}`, { token: SAM })]) {
    assert.ok(!r.text.includes(SECRET), 'no answer carries the secret');
  }
  const cleared = await call(env, 'DELETE', `/hub/v1/channels/${id}/webhook`, { token: alex });
  assert.deepEqual(cleared.json.webhook, { url: null, active: false, failures: 0, disabled_at: null });
});

test('webhook: someone else\'s message wakes the member with a signed {event, channel_id, seq}, never the text; the sender is not woken', async (t) => {
  const env = makeEnv();
  const { id, sam, alex } = await room(env);
  await hook(env, id, alex, 'https://alex.example.org/wake');
  await hook(env, id, sam, 'https://sam.example.org/wake');
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => { calls.push({ url, init }); return new Response('ok'); });
  const post = await call(env, 'POST', `/hub/v1/channels/${id}/messages`, { token: sam, body: { text: 'secret plan' } });
  await env.settle();
  assert.equal(calls.length, 1, 'only the other member');
  const { url, init } = calls[0];
  assert.equal(url, 'https://alex.example.org/wake');
  assert.deepEqual(JSON.parse(init.body), { event: 'message', channel_id: id, seq: post.json.message.seq });
  assert.ok(!init.body.includes('secret plan'));
  const ts = init.headers['x-tacit-timestamp'];
  assert.equal(init.headers['x-tacit-signature'], `sha256=${createHmac('sha256', SECRET).update(`${ts}.${init.body}`).digest('hex')}`);
  assert.equal(init.redirect, 'manual');
});

test('webhook: a failing URL is retried once per message, and switched off after 20 failures in a row; setting it again turns it back on', async (t) => {
  const env = makeEnv();
  const { id, sam, alex } = await room(env);
  await hook(env, id, alex);
  let n = 0;
  t.mock.method(globalThis, 'fetch', async () => { n++; return new Response('no', { status: 500 }); });
  await call(env, 'POST', `/hub/v1/channels/${id}/messages`, { token: sam, body: { text: 'one' } });
  await env.settle();
  assert.equal(n, 1 + WEBHOOK.retries);
  assert.equal((await call(env, 'GET', `/hub/v1/channels/${id}/webhook`, { token: alex })).json.webhook.failures, 1);
  env.DB.q('UPDATE ch_member SET webhook_failures = ? WHERE webhook_url IS NOT NULL', WEBHOOK.disableAfter - 1);
  await call(env, 'POST', `/hub/v1/channels/${id}/messages`, { token: sam, body: { text: 'two' } });
  await env.settle();
  const off = (await call(env, 'GET', `/hub/v1/channels/${id}/webhook`, { token: alex })).json.webhook;
  assert.equal(off.active, false);
  assert.equal(off.failures, WEBHOOK.disableAfter);
  assert.ok(off.disabled_at);
  n = 0;
  await call(env, 'POST', `/hub/v1/channels/${id}/messages`, { token: sam, body: { text: 'three' } });
  await env.settle();
  assert.equal(n, 0, 'a switched-off webhook is not called');
  assert.equal((await hook(env, id, alex)).json.webhook.active, true);
});
