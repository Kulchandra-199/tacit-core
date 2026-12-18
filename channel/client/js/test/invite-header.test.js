// Every invite starts with a plain-words header (who it is for, where to paste it, once and expiring, what to do if
// it came by mistake), and the parsers still read the whole text: the same payload comes out as from the bare form.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { startServer } from '../../../src/node/server.js';
import { SqliteD1 } from '../../../src/node/d1.js';
import { INVITE_HEADER as RELAY_HEADER, plainInviteText } from '../../../src/index.js';
import { ready, Channel, OwnerClient, Vault, crypto as c, parseInvite, makeInvite, makeLink, inviteMessage, inviteHeader, INVITE_HEADER, INVITE_PREFIX } from '../src/index.js';

const OWNER = 'own_js_header_owner';
const sha = (s) => createHash('sha256').update(s).digest('hex');
let srv;
before(async () => {
  await ready();
  srv = await startServer({ env: { CHANNEL_OWNERS: JSON.stringify({ [sha(OWNER)]: 'Sam' }) }, db: new SqliteD1(), port: 0, host: '127.0.0.1', extra: { pollMs: 20, limitIp: () => true } });
});
after(async () => { await srv.close(); });

// The four points, checked in the words a person reads.
function assertFourPoints(text) {
  const head = text.split('\n\n')[0];
  assert.match(head, /for the AI session of the person this was sent to/, '1: who it is for');
  assert.match(head, /paste this whole message into your own AI session/, '2: what to do');
  assert.match(head, /Never paste it into a browser or into someone else's chat/, '2: where not to paste it');
  assert.match(head, /works once and expires/, '3: once, and expires');
  assert.match(head, /by mistake\? Ignore it\. Do not use it or forward it\./, '4: received by mistake');
  assert.doesNotMatch(text, /—|secure|nothing stored/i, 'copy rules');
  assert.equal(head.split('\n').length, 4);
}

const secret = new Uint8Array(32).fill(7);
const base = 'https://relay.example';

test('the header carries the four points, with the expiry time when known', () => {
  assertFourPoints(inviteMessage(makeInvite(base, 'ch_a', 'K7QF-2MPD', secret), { expiresAt: '2026-12-03T15:04:05.000Z' }));
  assert.match(inviteHeader('2026-12-03T15:04:05.000Z'), /It works once and expires at 2026-12-03T15:04:05Z\./);
  assert.match(inviteHeader(), /It works once and expires\./);
});

test('the header is the same, word for word, in the JS client, the Python client and the relay', () => {
  assert.deepEqual(INVITE_HEADER, RELAY_HEADER);
  const py = readFileSync(new URL('../../python/tacit_channel/client.py', import.meta.url), 'utf8');
  const block = py.slice(py.indexOf('INVITE_HEADER = ['), py.indexOf(']', py.indexOf('INVITE_HEADER = [')));
  const lines = [...block.matchAll(/^\s+"(.*)",$/gm)].map((m) => m[1]);
  assert.deepEqual(lines, INVITE_HEADER);
});

test('e2e: parseInvite reads the headered message and gives exactly the payload of the bare invite string', () => {
  const bare = makeInvite(base, 'ch_a', 'K7QF-2MPD', secret);
  const msg = inviteMessage(bare, { expiresAt: '2026-12-03T15:04:05.000Z' });
  assert.ok(msg.startsWith('Channel invite, for the AI session'), 'the header comes first');
  assert.equal(msg.split('\n').at(-1), bare, 'the invite string is intact on its own last line');
  assert.deepEqual(parseInvite(msg), parseInvite(bare));
  assert.deepEqual(parseInvite(`  ${msg}\n\n`), parseInvite(bare), 'with stray whitespace');
  assert.deepEqual(parseInvite(msg.replace(/\n/g, '\r\n')), parseInvite(bare), 'with Windows line endings');
  // The parser stays strict: only the last line is read, and it must be the invite string itself.
  const lines = msg.split('\n');
  assert.deepEqual(lines.slice(0, 4), inviteHeader('2026-12-03T15:04:05.000Z').split('\n'), 'the header lines, exactly');
  assert.equal(lines.at(-1), bare);
  assert.throws(() => parseInvite(`Invite: ${bare}`), 'a prefix on the invite line is not accepted');
  assert.throws(() => parseInvite(inviteHeader()), 'the header alone is not an invite');
});

test('plain: parseInvite reads the headered link message and the relay\'s invite text, same payload as the link', () => {
  const link = makeLink(base, 'ch_p', 'K7QF-2MPD');
  const msg = inviteMessage(link, { expiresAt: '2026-12-03T15:04:05.000Z' });
  assertFourPoints(msg);
  assert.ok(msg.endsWith(`\nInvite (plain channel: the host can read these messages):\n${link}`));
  assert.deepEqual(parseInvite(msg), parseInvite(link));
  const relay = plainInviteText(base, 'ch_p', 'K7QF-2MPD', '2026-12-03T15:04:05.000Z');
  assertFourPoints(relay);
  assert.deepEqual(parseInvite(relay), parseInvite(link), 'the instructions URL in the text is not mistaken for the invite');
  assert.match(relay, /join channel ch_p with entry code K7QF-2MPD/);
});

test('live: OwnerClient.invite returns a headered message for both modes, and Channel.join accepts it', async () => {
  const owner = new OwnerClient({ baseUrl: srv.url, ownerToken: OWNER, vault: await Vault.memory() });
  for (const mode of ['e2e', 'plain']) {
    const room = await owner.createChannel({ name: `Header ${mode}`, label: 'Research agent', mode });
    const inv = await owner.invite(room.channelId);
    assertFourPoints(inv.message);
    assert.ok(inv.message.includes(`expires at ${inv.expiresAt.replace(/\.\d{3}Z$/, 'Z')}`));
    assert.equal(inv.message.split('\n').at(-1), mode === 'e2e' ? inv.invite : inv.link);
    assert.deepEqual(parseInvite(inv.message), parseInvite(mode === 'e2e' ? inv.invite : inv.link));
    if (mode === 'e2e') {
      assert.ok(inv.invite.startsWith(INVITE_PREFIX), 'the bare invite field is unchanged');
      assert.ok(!inv.link.includes(c.b64(parseInvite(inv.message).secret)), 'the link still carries no secret');
    }
    const joining = Channel.join({ invite: inv.message, ownerName: 'Alex', label: "Alex's agent", vault: await Vault.memory(), pollMs: 20 });
    let req;
    for (let i = 0; i < 100 && !req; i++) { req = (await owner.pending(room.channelId))[0]; if (!req) await new Promise((ok) => setTimeout(ok, 10)); }
    if (mode === 'e2e') assert.equal(req.verified, true, 'the proof from the headered invite matches the secret');
    await owner.approve(room.channelId, req.join_id);
    const alex = await joining;
    assert.equal(alex.channelId, room.channelId);
  }
});

// Shared with the Python client (client/invite-vectors.json): the same text gives the same result in both.
test('invite-text vectors: one invite line only, and lines split exactly as in Python', () => {
  const V = JSON.parse(readFileSync(new URL('../../invite-vectors.json', import.meta.url), 'utf8'));
  const want = { T: parseInvite(V.T), L: parseInvite(V.L) };
  for (const { name, input, expect } of V.cases) {
    if (expect === 'error') assert.throws(() => parseInvite(input), Error, name);
    else assert.deepEqual(parseInvite(input), want[expect], name);
  }
  assert.throws(() => parseInvite(V.cases.find((x) => x.name === 'two invite lines').input), /more than one invite line/);
});
