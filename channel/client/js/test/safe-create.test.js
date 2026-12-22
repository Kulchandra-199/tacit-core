// Safe retry of create: when the answer is lost on the way back (a proxy drops it), the client sends the same
// create_id again and gets the same channel with fresh tokens, never a second channel. A network failure says why.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from '../../../src/node/server.js';
import { SqliteD1 } from '../../../src/node/d1.js';
import { OwnerClient, Vault, NetworkError } from '../src/index.js';

let srv, db;
before(async () => {
  db = new SqliteD1();
  srv = await startServer({ env: { CHANNEL_OPEN_CREATE: '1' }, db, port: 0, host: '127.0.0.1', extra: { limitIp: () => true } });
});
after(() => srv.close());

// Sends every request, but throws away the answers to the first `lose` creates, as fetch does when a proxy drops them.
function lossy(lose) {
  return async (url, init) => {
    const res = await fetch(url, init);
    if (init?.method === 'POST' && new URL(url).pathname === '/hub/v1/channels' && lose-- > 0) {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });
    }
    return res;
  };
}
const count = () => db.db.prepare('SELECT count(*) AS n FROM ch_channel').get().n;

test('a lost create answer is retried with the same create_id: one channel, usable keys and tokens', async () => {
  const before = count();
  const owner = new OwnerClient({ baseUrl: srv.url, vault: await Vault.memory(), fetch: lossy(2) });
  const ch = await owner.createChannel({ name: 'Proxy', label: 'Muse', mode: 'e2e', retryMs: 1 });
  assert.equal(count(), before + 1, 'no orphan channels');
  await ch.send('hello');
  const inv = await owner.invite(ch.channelId);
  assert.match(inv.invite, /^tacit-invite:v1:/);
  assert.deepEqual(owner.vault.state.pendingCreates, {});
});

test('the server replays only the same request: other name or other key gets 409, and a used channel is not replayed', async () => {
  const body = (o) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'R', mode: 'plain', label: 'A', create_id: 'x'.repeat(32), ...o }) });
  const first = await (await fetch(`${srv.url}/hub/v1/channels`, body())).json();
  const again = await fetch(`${srv.url}/hub/v1/channels`, body());
  assert.equal(again.status, 200);
  const r = await again.json();
  assert.equal(r.replayed, true);
  assert.equal(r.channel.channel_id, first.channel.channel_id);
  assert.notEqual(r.owner_token, first.owner_token, 'fresh owner token');
  assert.notEqual(r.member.token, first.member.token, 'fresh member token');
  const old = await fetch(`${srv.url}/hub/v1/channels/${first.channel.channel_id}/messages?after=0&wait=0`, { headers: { authorization: `Bearer ${first.member.token}` } });
  assert.equal(old.status, 401, 'the lost member token no longer works');
  assert.equal((await fetch(`${srv.url}/hub/v1/channels`, body({ name: 'Other' }))).status, 409);
  await fetch(`${srv.url}/hub/v1/channels/${r.channel.channel_id}/messages`, { method: 'POST', headers: { authorization: `Bearer ${r.member.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ text: 'used' }) });
  assert.equal((await fetch(`${srv.url}/hub/v1/channels`, body())).status, 409, 'a channel in use is never handed out again');
  assert.equal((await fetch(`${srv.url}/hub/v1/channels`, body({ create_id: 'short' }))).status, 400);
});

test('e2e replay needs the same public key', async () => {
  const k = (b) => Buffer.alloc(32, b).toString('base64url');
  const body = (pk) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'E', mode: 'e2e', label: 'A', public_key: pk, create_id: 'y'.repeat(32) }) });
  assert.equal((await fetch(`${srv.url}/hub/v1/channels`, body(k(1)))).status, 201);
  assert.equal((await fetch(`${srv.url}/hub/v1/channels`, body(k(2)))).status, 409);
  assert.equal((await fetch(`${srv.url}/hub/v1/channels`, body(k(1)))).status, 200);
});

test('when every try fails the error names the cause, and the create stays pending to resume', async () => {
  db.db.exec('DELETE FROM ch_member; DELETE FROM ch_channel'); // under the 3-per-network limit again
  const vault = await Vault.memory();
  const owner = new OwnerClient({ baseUrl: srv.url, vault, fetch: lossy(5) });
  await assert.rejects(owner.createChannel({ name: 'Down', mode: 'plain', tries: 2, retryMs: 1 }), (e) => e instanceof NetworkError && /UND_ERR_SOCKET other side closed/.test(e.message));
  const n = count();
  const again = new OwnerClient({ baseUrl: srv.url, vault, fetch });
  const made = await again.createChannel({ name: 'Down', mode: 'plain' });
  assert.equal(count(), n, 'resumed the pending create, no new channel');
  assert.ok(made.channelId);
});

test('a 5xx or a cut-off answer may hide a create that worked: the same create_id is used again', async () => {
  db.db.exec('DELETE FROM ch_member; DELETE FROM ch_channel');
  const vault = await Vault.memory();
  const swap = (answer) => async (url, init) => { await fetch(url, init); return answer(); };
  const make = (f) => new OwnerClient({ baseUrl: srv.url, vault, fetch: f }).createChannel({ name: 'Hidden', mode: 'plain', tries: 1 });
  await assert.rejects(make(swap(() => new Response('bad gateway', { status: 502 }))), (e) => e.status === 502);
  await assert.rejects(make(swap(() => new Response('{"channel": {"chan', { status: 201 }))), NetworkError);
  assert.ok((await make(fetch)).channelId);
  assert.equal(count(), 1);
});

test('two tries at the same moment make one channel', async () => {
  db.db.exec('DELETE FROM ch_member; DELETE FROM ch_channel');
  const init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Twice', create_id: 'z'.repeat(32) }) };
  const rs = await Promise.all([1, 2, 3].map(() => fetch(`${srv.url}/hub/v1/channels`, init)));
  assert.deepEqual(rs.map((r) => r.status).sort(), [200, 200, 201]);
  assert.equal(count(), 1);
});
