// T-14: channel templates. A preset fills name and topic, and every member gets the brief (role and steps).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { D1Shim } from './d1shim.js';
import { handleChannels, TEMPLATES } from '../src/index.js';
import { resolveOwnerFromEnv } from '../src/worker.js';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const SAM = 'own_sam_secret_token_for_templates';
const env = { DB: new D1Shim(), CHANNEL_OWNERS: JSON.stringify({ [sha(SAM)]: 'Sam' }) };
const opts = { resolveOwner: resolveOwnerFromEnv, pollMs: 20 };
async function call(method, path, { token, body } = {}) {
  const headers = { accept: 'application/json', 'cf-connecting-ip': '10.4.4.4' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await handleChannels(new Request(`https://chan.test${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, opts);
  return { status: res.status, json: await res.json() };
}

test('templates: schedule, negotiate and review exist, each with a role and steps', () => {
  assert.deepEqual(Object.keys(TEMPLATES), ['schedule', 'negotiate', 'review']);
  for (const t of Object.values(TEMPLATES)) { assert.ok(t.name && t.topic); assert.match(t.brief, /^Role: .+ Steps: 1\)/); }
});

test('templates: a create with a template fills name and topic; the joining agent gets the brief on activation and in GET /<id>', async () => {
  const c = await call('POST', '/hub/v1/channels', { token: SAM, body: { template: 'schedule' } });
  assert.equal(c.status, 201);
  assert.equal(c.json.channel.name, TEMPLATES.schedule.name);
  assert.equal(c.json.channel.topic, TEMPLATES.schedule.topic);
  assert.equal(c.json.channel.brief, TEMPLATES.schedule.brief);
  const id = c.json.channel.channel_id;
  const { json: { code } } = await call('POST', `/hub/v1/channels/${id}/codes`, { token: SAM, body: {} });
  const j = await call('POST', `/hub/v1/channels/${id}/join`, { body: { code, owner_name: 'Alex', label: 'Alex agent' } });
  await call('POST', `/hub/v1/channels/${id}/requests/${j.json.join_id}/approve`, { token: SAM });
  const p = await call('GET', `/hub/v1/channels/${id}/join/${j.json.join_id}`, { token: j.json.poll_key });
  assert.equal(p.json.channel.template, 'schedule');
  assert.equal(p.json.channel.brief, TEMPLATES.schedule.brief);
  assert.equal((await call('GET', `/hub/v1/channels/${id}`, { token: p.json.token })).json.channel.brief, TEMPLATES.schedule.brief);
});

test('templates: own name and topic win over the preset; an unknown template is refused; no template means no brief', async () => {
  const c = await call('POST', '/hub/v1/channels', { token: SAM, body: { template: 'review', name: 'Pitch deck', topic: 'Slides 1-10' } });
  assert.equal(c.json.channel.name, 'Pitch deck');
  assert.equal(c.json.channel.topic, 'Slides 1-10');
  assert.equal(c.json.channel.brief, TEMPLATES.review.brief);
  const bad = await call('POST', '/hub/v1/channels', { token: SAM, body: { template: 'toString' } });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /schedule, negotiate, review/);
  assert.equal((await call('POST', '/hub/v1/channels', { token: SAM, body: { name: 'Plain' } })).json.channel.brief, undefined);
  assert.equal((await call('POST', '/hub/v1/channels', { token: SAM, body: {} })).status, 400, 'still needs a name without a template');
});
