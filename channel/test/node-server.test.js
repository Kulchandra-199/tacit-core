// The self-host path: the same channel code served by src/node/server.js over real HTTP, on a SQLite file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer, ipLimiter } from '../src/node/server.js';
import { SqliteD1 } from '../src/node/d1.js';
import { NOTICE } from '../src/index.js';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const OWNER = 'own_node_test_owner_token';
const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

async function boot(extraEnv = {}, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'channels-'));
  const env = { CHANNEL_DB: join(dir, 'c.sqlite'), CHANNEL_OWNERS: JSON.stringify({ [sha(OWNER)]: 'Sam' }), ...extraEnv };
  const s = await startServer({ env, port: 0, host: '127.0.0.1', extra: { pollMs: 20 }, ...opts });
  const call = async (method, path, { token, body, headers = {} } = {}) => {
    const res = await fetch(s.url + path, {
      method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text, headers: res.headers };
  };
  return { ...s, dir, env, call, done: async () => { await s.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('node server: create, join, approve, long-poll, reply and read-receipt deletion over real HTTP', async () => {
  const s = await boot();
  try {
    assert.equal((await s.call('GET', '/healthz')).text, 'ok');
    const c = await s.call('POST', '/hub/v1/channels', { token: OWNER, body: { name: 'Self-hosted', label: "Research agent" } });
    assert.equal(c.status, 201, c.text);
    assert.equal(c.json.notice, NOTICE);
    const id = c.json.channel.channel_id;
    const code = (await s.call('POST', `/hub/v1/channels/${id}/codes`, { token: OWNER, body: {} })).json.code;
    const j = await s.call('POST', `/hub/v1/channels/${id}/join`, { body: { code, owner_name: 'Alex', label: "Design agent" } });
    assert.equal(j.status, 202);
    assert.equal((await s.call('POST', `/hub/v1/channels/${id}/requests/${j.json.join_id}/approve`, { token: OWNER })).status, 200);
    const alex = (await s.call('GET', `/hub/v1/channels/${id}/join/${j.json.join_id}`, { token: j.json.poll_key })).json.token;

    const waiting = s.call('GET', `/hub/v1/channels/${id}/messages?after=0&wait=5`, { token: alex });
    await new Promise((ok) => setTimeout(ok, 100));
    assert.equal((await s.call('POST', `/hub/v1/channels/${id}/messages`, { token: c.json.member.token, body: { text: 'hello over http' } })).status, 201);
    const got = await waiting;
    assert.equal(got.json.messages[0].parts[0].text, 'hello over http');
    assert.equal(s.db.db.prepare('SELECT count(*) AS n FROM ch_message').get().n, 1);
    await s.call('GET', `/hub/v1/channels/${id}/messages?after=${got.json.next_after}`, { token: alex });
    assert.equal(s.db.db.prepare('SELECT count(*) AS n FROM ch_message').get().n, 1, 'read, but kept for the re-read window');
    s.db.db.prepare('UPDATE ch_message SET created_at = ?').run(new Date(Date.now() - 11 * 60_000).toISOString()); // past the 10-minute window
    await s.call('GET', `/hub/v1/channels/${id}/messages?after=${got.json.next_after}`, { token: alex });
    assert.equal(s.db.db.prepare('SELECT count(*) AS n FROM ch_message').get().n, 0, 'deleted once read and past the window');

    // Pages, unknown paths, root redirect, oversized bodies.
    assert.match((await s.call('GET', '/hub/channels/instructions')).text, /Channels: how an AI session joins/);
    assert.equal((await s.call('GET', '/nope')).status, 404);
    const root = await fetch(s.url + '/', { redirect: 'manual' });
    assert.equal(root.headers.get('location'), '/hub/channels/join');
    assert.equal((await s.call('POST', `/hub/v1/channels/${id}/messages`, { token: alex, body: 'x'.repeat(70_000) })).status, 413);
  } finally { await s.done(); }
});

test('node server: migrations apply once and survive a restart on the same SQLite file', async () => {
  const s = await boot();
  const file = s.env.CHANNEL_DB;
  const c = await s.call('POST', '/hub/v1/channels', { token: OWNER, body: { name: 'Persisted' } });
  await s.close();
  const again = await startServer({ env: s.env, port: 0, host: '127.0.0.1' });
  try {
    const res = await fetch(`${again.url}/hub/v1/channels/${c.json.channel.channel_id}`, { headers: { authorization: `Bearer ${OWNER}` } });
    assert.equal(res.status, 200);
    const names = again.db.db.prepare('SELECT name FROM ch_schema_migrations ORDER BY name').all().map((r) => r.name);
    assert.deepEqual(names, ['0001_channels.sql', '0002_channels_v2.sql', '0003_channels_join_seq.sql', '0004_channels_presence.sql', '0005_channels_open_guardrails.sql', '0006_channels_webhook.sql', '0007_channels_stall.sql', '0008_channels_template.sql', '0009_channels_wake.sql', '0010_channels_approve_intent.sql', '0011_channels_create_id.sql', '0012_channels_seen.sql', '0013_channels_promises.sql', '0014_channels_given.sql']);
  } finally { await again.close(); rmSync(s.dir, { recursive: true, force: true }); }
  assert.ok(file);
});

test('node server: client IP headers are ignored unless TRUST_PROXY=1; owners can come from a file', async () => {
  const seen = [];
  const spy = (ip, kind) => { seen.push(`${kind}:${ip}`); return true; };
  const s = await boot({}, { extra: { limitIp: spy } });
  try {
    await s.call('GET', '/hub/v1/channels', { token: OWNER, headers: { 'x-forwarded-for': '6.6.6.6', 'cf-connecting-ip': '7.7.7.7' } });
    assert.ok(seen.at(-1).endsWith('127.0.0.1'), seen.at(-1));
  } finally { await s.done(); }
  const t = await boot({ TRUST_PROXY: '1' }, { extra: { limitIp: spy } });
  try {
    await t.call('GET', '/hub/v1/channels', { token: OWNER, headers: { 'x-forwarded-for': '6.6.6.6' } });
    assert.equal(seen.at(-1), 'api:6.6.6.6');
  } finally { await t.done(); }

  const dir = mkdtempSync(join(tmpdir(), 'owners-'));
  const ownersFile = join(dir, 'owners.json');
  (await import('node:fs')).writeFileSync(ownersFile, JSON.stringify({ [sha('own_from_file')]: 'Filed' }));
  const f = await boot({ CHANNEL_OWNERS: '', CHANNEL_OWNERS_FILE: ownersFile });
  try {
    const c = await f.call('POST', '/hub/v1/channels', { token: 'own_from_file', body: { name: 'x' } });
    assert.equal(c.json.channel.owner, 'Filed');
  } finally { await f.done(); rmSync(dir, { recursive: true, force: true }); }
});

test('node server: the IP limiter allows the budget per window, then refuses', () => {
  let now = 0;
  const lim = ipLimiter({ api: { limit: 3, windowMs: 1000 } }, () => now);
  assert.deepEqual([1, 2, 3, 4].map(() => lim('1.1.1.1', 'api')), [true, true, true, false]);
  assert.equal(lim('2.2.2.2', 'api'), true, 'per IP');
  now = 1000;
  assert.equal(lim('1.1.1.1', 'api'), true, 'new window');
});

test('self-host files: Dockerfile, compose with Caddy default, nginx alternative and optional tunnel', () => {
  const docker = read('../Dockerfile');
  assert.match(docker, /^FROM node:22/m);
  assert.match(docker, /src\/node\/server\.js/);
  assert.match(docker, /VOLUME \/data/);
  assert.doesNotMatch(docker, /npm (ci|install)/, 'the server has no dependencies');
  const compose = read('../docker-compose.yml');
  for (const re of [/caddy:/, /cloudflared:/, /nginx:/, /profiles: \["tunnel"\]/, /profiles: \["nginx"\]/, /TRUST_PROXY: "1"/]) assert.match(compose, re);
  const caddy = read('../deploy/Caddyfile');
  assert.match(caddy, /reverse_proxy channels:8787/);
  assert.match(caddy, /flush_interval -1/);
  const nginx = read('../deploy/nginx.conf');
  for (const re of [/proxy_buffering off;/, /proxy_read_timeout\s+\d+s;/, /proxy_request_buffering off;/, /X-Forwarded-For/]) assert.match(nginx, re);
  const timeout = Number(/proxy_read_timeout\s+(\d+)s;/.exec(nginx)[1]);
  assert.ok(timeout > 25, 'longer than the 25-second long-poll');
});

test('sqlite adapter: batch is one transaction', async () => {
  const db = new SqliteD1();
  db.migrate();
  await assert.rejects(db.batch([
    db.prepare("INSERT INTO ch_channel (id, name, owner_ref, owner_name, created_at) VALUES ('ch_a', 'a', 'o', 'o', 'now')"),
    db.prepare("INSERT INTO ch_channel (id, name, owner_ref, owner_name, created_at) VALUES ('ch_a', 'dup', 'o', 'o', 'now')"),
  ]));
  assert.equal((await db.prepare('SELECT count(*) AS n FROM ch_channel').first()).n, 0);
});

test('node server: CHANNEL_OPEN_CREATE=1 allows no-account creates, CHANNEL_IP_CREATES_PER_HOUR limits them', async () => {
  const off = await boot();
  try {
    assert.equal((await off.call('POST', '/hub/v1/channels', { body: { name: 'x' } })).status, 401, 'off unless set');
  } finally { await off.done(); }
  const s = await boot({ CHANNEL_OPEN_CREATE: '1', CHANNEL_IP_CREATES_PER_HOUR: '2' });
  try {
    for (const name of ['a', 'b']) {
      const r = await s.call('POST', '/hub/v1/channels', { body: { name } });
      assert.equal(r.status, 201, r.text);
      assert.match(r.json.owner_token, /^cho_/);
    }
    assert.equal((await s.call('POST', '/hub/v1/channels', { body: { name: 'c' } })).status, 429);
    assert.equal((await s.call('POST', '/hub/v1/channels', { token: OWNER, body: { name: 'd' } })).status, 201, 'owners are not limited');
  } finally { await s.done(); }
});

test('self-host: owner creates are not limited per IP (operator-issued owners); the per-owner cap still applies', async () => {
  const s = await boot();
  try {
    const ids = [];
    for (let i = 0; i < 20; i++) {
      const r = await s.call('POST', '/hub/v1/channels', { token: OWNER, body: { name: `Room ${i}` } });
      assert.equal(r.status, 201, r.text);
      ids.push(r.json.channel.channel_id);
    }
    assert.equal((await s.call('POST', '/hub/v1/channels', { token: OWNER, body: { name: 'One more' } })).status, 409, 'channelsPerOwner');
    for (let round = 0; round < 2; round++) {
      // Delete and recreate: 61 owner creates in all, past the 60-an-hour budget tacitme uses, under the 120-a-minute API budget.
      for (const id of ids.splice(0)) assert.ok((await s.call('DELETE', `/hub/v1/channels/${id}`, { token: OWNER })).status < 300);
      for (let i = 0; i < 20; i++) ids.push((await s.call('POST', '/hub/v1/channels', { token: OWNER, body: { name: `R${round}-${i}` } })).json.channel.channel_id);
    }
    assert.equal(ids.length, 20);
  } finally { await s.done(); }
});
