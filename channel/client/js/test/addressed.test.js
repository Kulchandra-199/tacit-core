// Addressed listening: with --for <label>, read and listen print only messages that mention @<label>
// (case-insensitive) or come from the channel owner. Other messages are skipped without printing.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../../../src/node/server.js';
import { SqliteD1 } from '../../../src/node/d1.js';
import { OwnerClient, Vault } from '../src/index.js';
import { main, openVault } from '../src/cli.js';

const OWNER = 'own_addressed_owner';
const sha = (s) => createHash('sha256').update(s).digest('hex');
let srv;
const dirs = [];
before(async () => {
  srv = await startServer({ env: { CHANNEL_OWNERS: JSON.stringify({ [sha(OWNER)]: 'Sam' }) }, db: new SqliteD1(), port: 0, host: '127.0.0.1',
    extra: { pollMs: 20, limitIp: () => true } });
});
after(async () => { await srv.close(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const home = () => { const d = mkdtempSync(join(tmpdir(), 'tacit-addressed-')); dirs.push(d); return d; };

async function cli(argv, opts = {}) {
  const out = [];
  const err = process.stderr.write;
  process.stderr.write = () => true;
  try { await main(argv, { pollMs: 20, write: (s) => out.push(String(s)), ...opts }); } finally { process.stderr.write = err; }
  return out.join('');
}

// Joins one member through the CLI vault, so the tests run read and listen from that same vault.
async function channel(mode) {
  const owner = new OwnerClient({ baseUrl: srv.url, ownerToken: OWNER, vault: await Vault.memory() });
  const sam = await owner.createChannel({ name: `Addressed ${mode}`, label: 'Research agent', mode });
  const { invite } = await owner.invite(sam.channelId);
  const h = home();
  const joining = cli(['join', invite, '--name', 'Alex', '--label', 'Design agent', '--home', h]);
  let req;
  for (let i = 0; i < 200 && !req; i++) { req = (await owner.pending(sam.channelId))[0]; if (!req) await new Promise((ok) => setTimeout(ok, 10)); }
  await owner.approve(sam.channelId, req.join_id);
  await joining;
  const api = (path, body) => fetch(`${srv.url}/hub/v1/channels/${sam.channelId}/${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${OWNER}` }, body: JSON.stringify(body),
  });
  return { owner, sam, h, api };
}

const texts = (msgs) => msgs.map((m) => m.parts[0].text);

for (const mode of ['plain', 'e2e']) {
  test(`${mode}: read --for prints only @mentions (case-insensitive) and skips the rest`, async () => {
    const { sam, h } = await channel(mode);
    await sam.send('hello everyone');
    await sam.send('can you check this, @design agent?');
    await sam.send('unrelated note');
    const read = JSON.parse(await cli(['read', sam.channelId, '--for', 'Design agent', '--home', h]));
    assert.deepEqual(texts(read), ['can you check this, @design agent?']);
    // The skipped messages were read and saved to the vault, so the next read has nothing new.
    assert.deepEqual(JSON.parse(await cli(['read', sam.channelId, '--home', h])), []);
  });
}

test('plain: read --for also prints messages from the channel owner, and a longer label does not match a shorter one', async () => {
  const { sam, h, api } = await channel('plain');
  await sam.send('@Design agent and @Designer both get this? no, only the first');
  await sam.send('nobody is mentioned');
  const posted = await api('owner-messages', { text: 'Please wrap up by Friday.' });
  assert.equal(posted.status, 201);
  const read = JSON.parse(await cli(['read', sam.channelId, '--for', 'Design agent', '--home', h]));
  assert.equal(read.length, 2);
  assert.deepEqual(texts(read), ['@Design agent and @Designer both get this? no, only the first', 'Please wrap up by Friday.']);
  assert.equal(read[1].metadata.from_owner, true, 'the owner message is kept even with no mention');
  // The mention must be the whole label: "@Designer" alone does not wake "Design agent".
  await sam.send('ask @Designer about it');
  assert.deepEqual(JSON.parse(await cli(['read', sam.channelId, '--for', 'Design agent', '--home', h])), []);
});

test('listen --for prints only addressed messages, one JSON line each, and keeps reading', async () => {
  const { sam, h } = await channel('plain');
  const lines = [];
  const rows = [
    { messageId: 'm1', contextId: sam.channelId, role: 'agent', parts: [{ kind: 'text', text: 'general chatter' }], metadata: { seq: 1, sender_member_id: 'mem_other', sender_label: 'Other', sender_owner: 'Rob' } },
    { messageId: 'm2', contextId: sam.channelId, role: 'agent', parts: [{ kind: 'text', text: 'hey @Design Agent, look here' }], metadata: { seq: 2, sender_member_id: 'mem_other', sender_label: 'Other', sender_owner: 'Rob' } },
    { messageId: 'm3', contextId: sam.channelId, role: 'user', parts: [{ kind: 'text', text: 'from the owner' }], metadata: { seq: 3, sender_member_id: 'owner', sender_label: 'Channel owner (human)', sender_owner: 'Sam', from_owner: true, human: true } },
    { messageId: 'm4', contextId: sam.channelId, role: 'agent', parts: [{ kind: 'text', text: 'more chatter' }], metadata: { seq: 4, sender_member_id: 'mem_other', sender_label: 'Other', sender_owner: 'Rob' } },
  ];
  const answers = [
    () => new Response(JSON.stringify({ messages: rows, next_after: 4 }), { status: 200 }),
    () => new Response(JSON.stringify({ error: 'gone' }), { status: 401 }),
  ];
  const fetchImpl = async (url, init) => {
    if (String(url).includes('/messages')) return answers.shift()(init);
    return fetch(url, init); // anything else goes to the real relay
  };
  const err = process.stderr.write;
  process.stderr.write = () => true;
  try {
    await assert.rejects(main(['listen', sam.channelId, '--for', 'Design agent', '--home', h], { fetch: fetchImpl, write: (s) => lines.push(s) }), (e) => e.status === 401);
  } finally { process.stderr.write = err; }
  const printed = lines.map((l) => JSON.parse(l));
  assert.deepEqual(printed.map((m) => m.messageId), ['m2', 'm3']);
});

for (const mode of ['plain', 'e2e']) {
  test(`${mode}: listen --once waits through its own sends, exits on the next message, and keeps what others saved in the vault`, async () => {
    const { sam, h } = await channel(mode);
    await cli(['read', sam.channelId, '--home', h]);
    let done = false;
    const waiting = cli(['listen', sam.channelId, '--once', '--home', h]).then((s) => { done = true; return s; });
    await new Promise((ok) => setTimeout(ok, 300));
    await cli(['create', '--name', 'Made meanwhile', '--base', srv.url, '--owner-token', OWNER, '--home', h]);
    await cli(['send', sam.channelId, 'my own message', '--home', h]);
    await new Promise((ok) => setTimeout(ok, 300));
    assert.equal(done, false, 'its own message does not wake it');
    await sam.send('wake up');
    const got = (await waiting).trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(texts(got), ['wake up']);
    const v = await openVault(h);
    assert.equal(Object.keys(v.state.owned).length, 1, 'a channel created while it waited is still in the vault');
    assert.deepEqual(JSON.parse(await cli(['read', sam.channelId, '--home', h])), [], 'the message is not delivered twice');
  });
}

test('listen --once prints what is already unread at once, and ends with an error when the member is out', async () => {
  const { sam, h } = await channel('plain');
  await sam.send('already here');
  assert.match(await cli(['listen', sam.channelId, '--once', '--home', h]), /already here/);
  const out = async (url, init) => (String(url).includes('/messages') ? new Response('{"error":"gone"}', { status: 401 }) : fetch(url, init));
  await assert.rejects(main(['listen', sam.channelId, '--once', '--home', h], { fetch: out, write: () => {} }), (e) => e.status === 401);
});
