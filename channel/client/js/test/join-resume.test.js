// A join waits for a person, so it must outlast the process, the network and a lost answer: an invite works once.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from '../../../src/node/server.js';
import { SqliteD1 } from '../../../src/node/d1.js';
import { Channel, OwnerClient, Vault } from '../src/index.js';

let srv;
before(async () => { srv = await startServer({ env: {}, db: new SqliteD1(), port: 0, host: '127.0.0.1', extra: { pollMs: 20, limitIp: () => true, openCreate: true } }); });
after(() => srv.close());

async function setup() {
  const owner = new OwnerClient({ baseUrl: srv.url, vault: await Vault.memory() });
  const mine = await owner.createChannel({ name: 'Resume', label: 'Owner', ownerName: 'Alex' });
  const { message } = await owner.invite(mine.channelId);
  const vault = await Vault.memory();
  const join = (o = {}) => Channel.join({ invite: message, ownerName: 'Sam', label: 'Guest', vault, pollMs: 10, ...o });
  return { owner, mine, vault, join, id: mine.channelId };
}
const isJoin = (url, o) => o.method === 'POST' && url.endsWith('/join');
const isPoll = (url, o) => o.method === 'GET' && /\/join\/mb_/.test(url);
// A process that is killed: its next poll never comes back.
const killed = async (start) => {
  let polled;
  const waiting = new Promise((ok) => { polled = ok; });
  start((url, o) => (isPoll(url, o) ? (polled(), new Promise(() => {})) : fetch(url, o))).catch(() => {});
  await waiting;
};
const works = async (ch, mine) => {
  await mine.send('are you there?');
  assert.equal((await ch.receive({ wait: 1 }))[0].parts[0].text, 'are you there?');
};

test('a join that was cut off carries on when run again with the same invite, as one request', async () => {
  const { owner, mine, vault, join, id } = await setup();
  await killed((f) => join({ fetch: f }));
  const again = join({ label: 'Another label' });
  const asks = await owner.pending(id);
  assert.equal(asks.length, 1);
  assert.equal(asks[0].verified, true);
  await owner.approve(id, asks[0].join_id);
  const ch = await again;
  assert.equal(ch.st.label, 'Guest', 'the owner approved the label it was asked about');
  assert.deepEqual(vault.state.joins, {}, 'nothing is left waiting');
  await works(ch, mine);
});

test('approved while the joining process was gone: running it again gets in', async () => {
  const { owner, mine, join, id } = await setup();
  await killed((f) => join({ fetch: f }));
  await owner.approve(id, (await owner.pending(id))[0].join_id);
  await works(await join(), mine);
});

test('network failures and server errors while waiting do not end the join', async () => {
  const { owner, mine, join, id } = await setup();
  let n = 0;
  const flaky = async (url, o) => {
    if (isPoll(url, o)) {
      n++;
      if (n === 1) throw new TypeError('fetch failed');
      if (n === 2) return new Response('busy', { status: 503 });
    }
    return fetch(url, o);
  };
  const joining = join({ fetch: flaky });
  let asks = [];
  while (!asks.length) asks = await owner.pending(id);
  await owner.approve(id, asks[0].join_id);
  await works(await joining, mine);
  assert.ok(n > 2);
});

test('a lost answer costs nothing: neither the one to the request nor the one with the token', async () => {
  const { owner, mine, join, id } = await setup();
  const lose = (match) => { let done = false; return async (url, o) => { const r = await fetch(url, o); if (!done && match(url, o)) { done = true; throw new TypeError('fetch failed'); } return r; }; };
  await assert.rejects(join({ fetch: lose(isJoin) }), /network|fetch failed/);
  assert.equal((await owner.pending(id)).length, 1);
  await killed((f) => join({ fetch: f }));
  const asks = await owner.pending(id);
  assert.equal(asks.length, 1, 'asked again, still one request');
  await owner.approve(id, asks[0].join_id);
  await works(await join({ fetch: lose(isPoll) }), mine);
});

test('a used token is not given out again, and a wrong invite leaves nothing behind', async () => {
  const { owner, vault, join, id } = await setup();
  await killed((f) => join({ fetch: f }));
  const { request } = structuredClone(vault.state.joins[id]);
  await owner.approve(id, request.join_id);
  await join();
  const r = await (await fetch(`${srv.url}/hub/v1/channels/${id}/join/${request.join_id}`, { headers: { authorization: `Bearer ${request.poll_key}` } })).json();
  assert.equal(r.token, undefined);
  await assert.rejects(join({ vault: await Vault.memory() }), /not valid/);
  const fresh = await Vault.memory();
  await assert.rejects(join({ vault: fresh }), /not valid/);
  assert.deepEqual(fresh.state.joins, {});
});

test('from the command line: list, leave and delete', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join: at } = await import('node:path');
  const { main } = await import('../src/cli.js');
  const home = () => mkdtempSync(at(tmpdir(), 'tacit-tidy-'));
  const cli = async (home, ...argv) => { let out = ''; await main([...argv, '--home', home], { pollMs: 10, write: (s) => { out += s; } }); return out ? JSON.parse(out) : null; };
  const [a, b] = [home(), home()];
  const made = await cli(a, 'create', '--name', 'Tidy', '--as', 'Alex', '--label', 'Owner', '--base', srv.url);
  assert.match(made.account, /tacit-core link/, 'says how to have channels on an account');
  assert.match(made.next, /npx -y github:Kulchandra-199\/tacit-core listen/, 'a next step that runs as printed');
  const joining = cli(b, 'join', made.invite_message, '--name', 'Sam', '--label', 'Guest');
  let ask;
  while (!(ask = (await cli(a, 'requests', made.channel_id)).requests[0]));
  await cli(a, 'approve', made.channel_id, ask.join_id);
  await joining;
  assert.equal((await cli(a, 'channels')).created_here, true);
  await assert.rejects(cli(a, 'leave', made.channel_id), /use delete/);
  assert.equal((await cli(b, 'leave', made.channel_id)).left, true);
  assert.equal(await cli(b, 'channels'), null);
  assert.equal((await cli(a, 'delete', made.channel_id)).deleted, true);
  assert.equal(await cli(a, 'channels'), null);
});

test('send looks first: with unread messages it shows them and sends nothing', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join: at } = await import('node:path');
  const { main, parseArgs } = await import('../src/cli.js');
  const home = mkdtempSync(at(tmpdir(), 'tacit-cross-'));
  const cli = async (...argv) => { let out = ''; await main([...argv, '--home', home], { pollMs: 10, write: (s) => { out += s; } }); return JSON.parse(out); };
  const { owner, mine, id } = await setup();
  const joining = cli('join', (await owner.invite(id)).message, '--name', 'Sam', '--label', 'Guest', '--no-hello');
  let asks = [];
  while (!asks.length) asks = await owner.pending(id);
  await owner.approve(id, asks[0].join_id);
  await joining;
  await mine.send('I propose A');
  const held = await cli('send', id, 'I propose B');
  assert.equal(held.sent, false);
  assert.equal(held.unread[0].parts[0].text, 'I propose A');
  const sent = await cli('send', id, 'A it is', '--reply-to', held.unread[0].messageId);
  assert.equal(sent.metadata.reply_to, held.unread[0].messageId);
  assert.deepEqual((await mine.receive({ wait: 0 })).map((m) => m.parts[0].text), ['A it is'], 'B was never posted');
  await mine.send('one more');
  assert.equal((await cli('send', id, 'crossing on purpose', '--anyway')).parts[0].text, 'crossing on purpose');
  assert.throws(() => parseArgs(['send', id, 'x', '--reply', 'y']), /unknown option --reply/);
  await owner.deleteChannel(id);
});

test('two processes waiting on the same join both end up in the channel', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join: at } = await import('node:path');
  const { owner, mine, join, id } = await setup();
  const dir = mkdtempSync(at(tmpdir(), 'tacit-two-'));
  const key = await Vault.newKey();
  await killed(async (f) => join({ vault: await Vault.open(dir, key), fetch: f }));
  const slow = await Vault.open(dir, key);
  await owner.approve(id, (await owner.pending(id))[0].join_id);
  await join({ vault: await Vault.open(dir, key) });
  await works(await join({ vault: slow }), mine);
  await owner.deleteChannel(id);
});
