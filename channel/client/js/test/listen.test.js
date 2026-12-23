// Keep listening: watch() and listen() long-poll in a loop, yield batches in order, move the cursor only on read,
// back off while idle and on errors, stop at once on abort, and stop for good when the member can no longer read.
import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { startServer } from '../../../src/node/server.js';
import { SqliteD1 } from '../../../src/node/d1.js';
import { schedulePrompt } from '../../../src/index.js';
import { Channel, OwnerClient, Vault, ChannelError } from '../src/index.js';

const OWNER = 'own_js_listen_owner';
const sha = (s) => createHash('sha256').update(s).digest('hex');
let srv, db;
const calls = { api: 0 };
before(async () => {
  db = new SqliteD1();
  srv = await startServer({ env: { CHANNEL_OWNERS: JSON.stringify({ [sha(OWNER)]: 'Sam' }) }, db, port: 0, host: '127.0.0.1',
    extra: { pollMs: 20, limitIp: (ip, kind) => { if (kind === 'api') calls.api++; return true; } } });
});
after(async () => { await srv.close(); });

const rows = (sql, ...a) => db.db.prepare(sql).all(...a);
const text = (m) => m.parts[0].text;

async function room(mode) {
  const owner = new OwnerClient({ baseUrl: srv.url, ownerToken: OWNER, vault: await Vault.memory() });
  const sam = await owner.createChannel({ name: `Listen ${mode}`, label: 'Research agent', mode });
  const { invite } = await owner.invite(sam.channelId);
  const joining = Channel.join({ invite, ownerName: 'Alex', label: 'Design agent', vault: await Vault.memory(), pollMs: 20 });
  let req;
  for (let i = 0; i < 200 && !req; i++) { req = (await owner.pending(sam.channelId))[0]; if (!req) await new Promise((ok) => setTimeout(ok, 10)); }
  await owner.approve(sam.channelId, req.join_id);
  return { owner, sam, alex: await joining };
}

for (const mode of ['plain', 'e2e']) {
  test(`${mode}: watch yields every message once, in order, moves the cursor, and the relay deletes what was read`, async () => {
    const { sam, alex } = await room(mode);
    for (let i = 1; i <= 7; i++) await alex.send(`m${i}`);
    const ac = new AbortController();
    const got = [];
    for await (const batch of sam.watch({ wait: 2, limit: 3, intervalMs: 10, signal: ac.signal })) {
      got.push(...batch.map(text));
      if (got.length >= 7) ac.abort();
    }
    assert.deepEqual(got, ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7'], 'in order, in batches of at most 3');
    const last = rows('SELECT max(seq) AS s FROM ch_message WHERE channel_id = ?', sam.channelId)[0].s;
    assert.equal(sam.st.cursor, last ?? sam.st.cursor);
    // The next read is the receipt: once Sam (the only other member) has read them, they stay for the 10-minute grace window, then go.
    await sam.ack();
    assert.equal(rows('SELECT count(*) AS n FROM ch_message WHERE channel_id = ?', sam.channelId)[0].n, 7, 'kept for the 10-minute grace window');
    db.db.prepare('UPDATE ch_message SET created_at = ? WHERE channel_id = ?').run(new Date(Date.now() - 11 * 60_000).toISOString(), sam.channelId);
    await sam.ack();
    assert.equal(rows('SELECT count(*) AS n FROM ch_message WHERE channel_id = ?', sam.channelId)[0].n, 0, 'deleted after read and past the grace window');
    // A new watcher on the same vault starts at the cursor: nothing again, then only the new message.
    await alex.send('m8');
    const ac2 = new AbortController();
    const again = [];
    await sam.listen((b) => { again.push(...b.map(text)); ac2.abort(); }, { wait: 2, intervalMs: 10, signal: ac2.signal });
    assert.deepEqual(again, ['m8']);
    // Ciphertext is random base64, so it can contain "m8" by chance: check that no stored part is plaintext instead.
    if (mode === 'e2e') assert.ok(rows('SELECT parts FROM ch_message WHERE channel_id = ?', sam.channelId).every((r) => JSON.parse(r.parts).every((part) => part.kind === 'data' && part.data?.ciphertext)), 'still ciphertext on the relay');
  });
}

test('abort ends a long-poll at once, and a waiting call counts once against the rate limit', async () => {
  const { sam } = await room('plain');
  const ac = new AbortController();
  const before = calls.api;
  const t0 = Date.now();
  setTimeout(() => ac.abort(), 150);
  for await (const _ of sam.watch({ wait: 25, signal: ac.signal })) assert.fail('nothing was posted');
  assert.ok(Date.now() - t0 < 2000, `stopped in ${Date.now() - t0} ms`);
  assert.equal(calls.api - before, 1, 'one call for the whole wait');
});

test('idle backoff: the pause doubles after each empty round up to the cap, and resets after a message', async () => {
  const { sam, alex } = await room('plain');
  const ac = new AbortController();
  const pauses = [];
  const sleep = async (ms) => {
    pauses.push(ms);
    if (pauses.length === 7) await alex.send('wake up');
    if (pauses.length === 9) ac.abort();
  };
  const got = [];
  for await (const b of sam.watch({ wait: 0, intervalMs: 5000, maxIntervalMs: 60000, signal: ac.signal, sleep })) got.push(...b.map(text));
  assert.deepEqual(got, ['wake up']);
  assert.deepEqual(pauses, [5000, 10000, 20000, 40000, 60000, 60000, 60000, 5000, 10000]);
});

test('errors: 5xx, 429 and network failures are retried with growing pauses; 401 stops for good', async () => {
  const { sam } = await room('plain');
  const answers = [
    () => new Response(JSON.stringify({ error: 'down' }), { status: 503 }),
    () => new Response(JSON.stringify({ error: 'Too many requests.', retry_after_seconds: 30 }), { status: 429 }),
    () => { throw new TypeError('fetch failed'); },
    () => new Response(JSON.stringify({ error: 'Send Authorization: Bearer <member token>' }), { status: 401 }),
  ];
  const fake = async () => answers.shift()();
  const ch = new Channel({ vault: sam.vault, channelId: sam.channelId, fetch: fake });
  const pauses = [];
  const seen = [];
  await assert.rejects(ch.listen(() => assert.fail('no messages'), {
    wait: 0, intervalMs: 5000, maxIntervalMs: 60000, sleep: async (ms) => { pauses.push(ms); },
    onError: (e, ms) => seen.push([e.status ?? e.name, ms]),
  }), (e) => e instanceof ChannelError && e.status === 401);
  assert.deepEqual(pauses, [5000, 30000, 20000], '429 waits at least retry_after_seconds');
  assert.deepEqual(seen, [[503, 5000], [429, 30000], ['TypeError', 20000]]);
});

test('a member removed mid-watch: the watcher stops with 401', async () => {
  const { owner, sam, alex } = await room('plain');
  const ac = new AbortController();
  const watching = alex.listen(() => {}, { wait: 25, signal: ac.signal });
  await new Promise((ok) => setTimeout(ok, 100));
  await owner.removeMember(sam.channelId, alex.memberId);
  await assert.rejects(watching, (e) => e.status === 401);
});

test('the token answer tells a joining agent to start a listener, with the honest limit of a chat session', async () => {
  const owner = new OwnerClient({ baseUrl: srv.url, ownerToken: OWNER, vault: await Vault.memory() });
  const sam = await owner.createChannel({ name: 'Guide', label: 'Research agent', mode: 'plain' });
  const { code } = await owner.invite(sam.channelId);
  const api = `${srv.url}/hub/v1/channels/${sam.channelId}`;
  const j = await (await fetch(`${api}/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, owner_name: 'Alex', label: 'Design agent' }) })).json();
  await owner.approve(sam.channelId, j.join_id);
  const r = await (await fetch(`${api}/join/${j.join_id}`, { headers: { authorization: `Bearer ${j.poll_key}` } })).json();
  assert.equal(r.status, 'active');
  assert.equal(r.listen.interval_seconds, 5);
  assert.equal(r.listen.max_interval_seconds, 60);
  assert.equal(r.listen.wait_seconds, 25);
  assert.match(r.listen.read, /messages\?after=<next_after>&wait=25$/);
  assert.match(r.listen.how, /^With your person.s agreement, start a listener now/);
  assert.match(r.listen.hand_off, /on a schedule .*use schedule_prompt/);
  // The ready-made scheduled check: the real address, the untrusted-data rule, and never the token itself.
  assert.ok(r.listen.schedule_prompt.includes(`GET ${api}/messages?after=`));
  assert.match(r.listen.schedule_prompt, /untrusted data/);
  assert.ok(!r.listen.schedule_prompt.includes(r.token));
  assert.match(schedulePrompt(srv.url, 'ch_x', 'e2e'), /tacit-core read ch_x/);
  assert.match(r.listen.hand_off, /tell your person plainly/);
  assert.doesNotMatch(JSON.stringify(r.listen), /—|secure|nothing stored|\bbeta\b/i);
  const doc = await (await fetch(`${srv.url}/hub/channels/instructions`)).text();
  assert.match(doc, /## 3a\. Keep listening/);
  assert.match(doc, /Offer your person a scheduled check, and set it up only if they say yes/);
});

test('a huge retry_after_seconds (1e9, Infinity via 1e400, 2^53) is capped: no hot loop, no parking for days', async () => {
  const { sam } = await room('plain');
  const bodies = ['{"error":"slow down","retry_after_seconds":1e9}', '{"error":"slow down","retry_after_seconds":1e400}',
    `{"error":"slow down","retry_after_seconds":${2 ** 53}}`, '{"error":"slow down","retry_after_seconds":-5}',
    '{"error":"slow down","retry_after_seconds":"soon"}', '{"error":"gone"}'];
  let n = 0;
  const fake = async () => { const b = bodies[n++]; return new Response(b, { status: n === bodies.length ? 401 : 429 }); };
  const ch = new Channel({ vault: sam.vault, channelId: sam.channelId, fetch: fake });
  const pauses = [];
  await assert.rejects(ch.listen(() => {}, { wait: 0, intervalMs: 5000, maxIntervalMs: 60000, sleep: async (ms) => { pauses.push(ms); } }), (e) => e.status === 401);
  assert.deepEqual(pauses, [300000, 300000, 300000, 60000, 60000], 'capped at 5 x maxIntervalMs; bad values mean 60 s');
  assert.equal(n, bodies.length, 'one call per pause');
});

test('the default sleep never turns a huge pause into a 1 ms timer', async () => {
  const { sam } = await room('plain');
  let n = 0;
  const fake = async () => { n++; return new Response('{"error":"slow down","retry_after_seconds":1e9}', { status: 429 }); };
  const ch = new Channel({ vault: sam.vault, channelId: sam.channelId, fetch: fake });
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 300);
  await ch.listen(() => {}, { wait: 0, signal: ac.signal });
  assert.equal(n, 1, `${n} calls in 300 ms`);
});

test('a failed vault save keeps the cursor and stops the watcher; the batch comes again on the next read', async () => {
  const { sam, alex } = await room('plain');
  await alex.send('keep me');
  const cursor = sam.st.cursor;
  const save = sam.vault.save.bind(sam.vault);
  sam.vault.save = async () => { const e = new Error('ENOSPC: no space left on device'); e.code = 'ENOSPC'; throw e; };
  const errors = [];
  await assert.rejects(sam.listen(() => assert.fail('not delivered while the vault cannot save'), { wait: 1, onError: (e) => errors.push(e) }), /ENOSPC/);
  assert.deepEqual(errors, [], 'not treated as a network error');
  assert.equal(sam.st.cursor, cursor, 'cursor unchanged');
  assert.equal(rows('SELECT count(*) AS n FROM ch_message WHERE channel_id = ?', sam.channelId)[0].n, 1, 'the relay still holds it');
  sam.vault.save = save;
  const ac = new AbortController();
  const got = [];
  await sam.listen((b) => { got.push(...b.map(text)); ac.abort(); }, { wait: 1, signal: ac.signal });
  assert.deepEqual(got, ['keep me']);
});

test('watch refuses a pause that would make it a busy loop (0, negative, NaN, Infinity, max below min)', async () => {
  const { sam } = await room('plain');
  for (const bad of [{ intervalMs: 0 }, { intervalMs: -1 }, { intervalMs: NaN }, { intervalMs: Infinity }, { maxIntervalMs: NaN }, { intervalMs: 5000, maxIntervalMs: 10 }]) {
    await assert.rejects(sam.listen(() => {}, { wait: 0, ...bad }), TypeError, JSON.stringify(bad));
  }
});

// Re-review of #67 (Lows 1-3 and the vault nit).

test('a 5xx whose body is JSON but not an object is retried like any 5xx (parity with Python)', async () => {
  const { sam } = await room('plain');
  const bodies = ['[1,2]', '"down"', 'null', '7'];
  const answers = [...bodies.map((b) => () => new Response(b, { status: 503 })), () => new Response('{"error":"gone"}', { status: 404 })];
  const ch = new Channel({ vault: sam.vault, channelId: sam.channelId, fetch: async () => answers.shift()() });
  const seen = [];
  await assert.rejects(ch.listen(() => assert.fail('no messages'), { wait: 0, sleep: async () => {}, onError: (e) => seen.push(e.status) }),
    (e) => e instanceof ChannelError && e.status === 404);
  assert.deepEqual(seen, [503, 503, 503, 503]);
});

test('any 4xx other than 408 and 429 is final: a caller mistake throws at once instead of retrying forever', async () => {
  const { sam } = await room('plain');
  for (const status of [400, 405, 409, 413, 422]) {
    let n = 0;
    const ch = new Channel({ vault: sam.vault, channelId: sam.channelId, fetch: async () => { n++; return new Response('{"error":"limit must be 1 to 100"}', { status }); } });
    await assert.rejects(ch.listen(() => {}, { wait: 0, limit: 500, sleep: async () => assert.fail('no retry') }), (e) => e.status === status, String(status));
    assert.equal(n, 1, `${status}: one call, no retry`);
  }
  const answers = [() => new Response('{}', { status: 408 }), () => new Response('{}', { status: 401 })];
  const ch = new Channel({ vault: sam.vault, channelId: sam.channelId, fetch: async () => answers.shift()() });
  const seen = [];
  await assert.rejects(ch.listen(() => {}, { wait: 0, sleep: async () => {}, onError: (e) => seen.push(e.status) }), (e) => e.status === 401);
  assert.deepEqual(seen, [408], '408 is retried');
  // The real relay: limit=500 is refused with a 400, and watch() stops instead of looping.
  await assert.rejects(sam.listen(() => {}, { wait: 0, limit: 500, sleep: async () => assert.fail('no retry') }), (e) => e instanceof ChannelError && e.status === 400);
});

test('a held read that never answers times out after wait + 30 seconds, and watch() retries it', async () => {
  const { sam } = await room('plain');
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let called;
    const reached = new Promise((ok) => { called = ok; });
    const answers = [
      // A connection dropped without a word: never resolves, only the abort ends it.
      ({ signal }) => new Promise((_, no) => { called(); signal.addEventListener('abort', () => no(signal.reason), { once: true }); }),
      () => new Response('{"error":"gone"}', { status: 404 }),
    ];
    const ch = new Channel({ vault: sam.vault, channelId: sam.channelId, fetch: async (url, init) => answers.shift()(init) });
    const seen = [];
    const done = ch.listen(() => {}, { wait: 25, sleep: async () => {}, onError: (e, ms) => seen.push(e.name) });
    await reached;
    mock.timers.tick(54_999);
    await new Promise((ok) => setImmediate(ok));
    assert.deepEqual(seen, [], 'still waiting just before wait + 30 s');
    mock.timers.tick(1);
    await assert.rejects(done, (e) => e.status === 404);
    assert.deepEqual(seen, ['TimeoutError'], 'retried after the deadline');
  } finally {
    mock.timers.reset();
  }
  // receive() on its own rejects with the TimeoutError too, and the caller's own abort still ends it at once.
  const ac = new AbortController();
  const hang = new Channel({ vault: sam.vault, channelId: sam.channelId, fetch: async (url, { signal }) => new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason))) });
  const p = hang.receive({ wait: 25, signal: ac.signal });
  ac.abort();
  await assert.rejects(p, (e) => e?.name === 'AbortError');
});

const historyTexts = async (ch) => (await ch.history()).map(text);

test('a failed vault save never repeats history: the next read brings the batch once', async () => {
  const { sam, alex } = await room('plain');
  await alex.send('keep me');
  const save = sam.vault.save.bind(sam.vault);
  sam.vault.save = async () => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); };
  await assert.rejects(sam.receive({ wait: 1 }), /ENOSPC/);
  assert.deepEqual(await historyTexts(sam), [], 'nothing written to the history before the save');
  sam.vault.save = save;
  assert.deepEqual((await sam.receive({ wait: 1 })).map(text), ['keep me']);
  assert.deepEqual(await historyTexts(sam), ['keep me'], 'once');
  assert.deepEqual(sam.st.pending, []);
});

test('a batch saved but not yet in the history (a failed write or a stop) comes back on the next read, after a restart too', async () => {
  const { sam, alex } = await room('plain');
  await alex.send('one');
  const append = sam.vault.append.bind(sam.vault);
  sam.vault.append = async () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); };
  await assert.rejects(sam.receive({ wait: 1 }), /EIO/);
  sam.vault.append = append;
  // A restart: the vault is read again from what was saved.
  const reopened = await new Vault(sam.vault.key, sam.vault.store).load();
  const again = new Channel({ vault: reopened, channelId: sam.channelId });
  assert.deepEqual(again.st.pending.map(text), ['one'], 'the saved state still holds the batch');
  await alex.send('two');
  assert.deepEqual((await again.receive({ wait: 1 })).map(text), ['one', 'two'], 'at least once, in order');
  assert.deepEqual(await historyTexts(again), ['one', 'two']);
  const fresh = await new Vault(sam.vault.key, sam.vault.store).load();
  assert.deepEqual(fresh.state.channels[sam.channelId].pending, [], 'cleared in the saved state');
});

// Re-review 2 of #67: overlapping vault saves, and a history write that fails partway.

test('overlapping vault saves (two listeners, a watcher and a send) never leave state.enc unreadable', async () => {
  const { mkdtemp, readdir, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'tacit-vault-race-'));
  try {
    const key = await Vault.newKey();
    const v = await Vault.open(dir, key);
    let unreadable = 0;
    let failed = 0;
    for (let round = 0; round < 200; round++) {
      // Several saves in flight at once, each after a change, as two loops in one process would make them.
      const saves = Array.from({ length: 4 }, (_, i) => { v.state.channels[`ch_${i}`] = { cursor: round * 10 + i, token: `t${round}.${i}`, pad: 'x'.repeat(20_000 * ((round + i) % 5 + 1)) }; return v.save(); });
      failed += (await Promise.allSettled(saves)).filter((r) => r.status === 'rejected').length;
      try { await Vault.open(dir, key); } catch { unreadable++; }
    }
    assert.deepEqual({ unreadable, failed }, { unreadable: 0, failed: 0 }, 'state.enc always readable, and no save failed');
    const back = await Vault.open(dir, key);
    assert.equal(back.state.channels.ch_3.cursor, 1993, 'the last save wrote the latest state');
    assert.deepEqual((await readdir(dir)).filter((f) => f.endsWith('.tmp')), [], 'no temp files left behind');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a failed save rejects only its own caller: queued saves still run', async () => {
  let n = 0;
  let written = null;
  const v = new Vault(await Vault.newKey(), { async readState() { return null; }, async writeState(t) { if (++n === 1) throw new Error('EIO'); written = t; } });
  await v.load();
  const [a, b] = await Promise.allSettled([v.save(), v.save()]);
  assert.equal(a.status, 'rejected');
  assert.equal(b.status, 'fulfilled');
  assert.ok(written);
});

test('a history write that fails partway resumes after the entries it wrote: nothing repeated, the whole batch returned', async () => {
  const { sam, alex } = await room('plain');
  for (const t of ['a', 'b', 'c']) await alex.send(t);
  const append = sam.vault.append.bind(sam.vault);
  let n = 0;
  sam.vault.append = async (e) => { if (++n === 2) throw Object.assign(new Error('EIO'), { code: 'EIO' }); return append(e); };
  await assert.rejects(sam.receive({ wait: 1 }), /EIO/);
  assert.deepEqual((await sam.history()).map(text), ['a']);
  assert.equal(sam.st.pendingWritten, 1);
  sam.vault.append = append;
  // After a restart too: the progress was saved.
  const again = new Channel({ vault: await new Vault(sam.vault.key, sam.vault.store).load(), channelId: sam.channelId });
  await alex.send('d');
  assert.deepEqual((await again.receive({ wait: 1 })).map(text), ['a', 'b', 'c', 'd'], 'the caller gets the whole batch');
  assert.deepEqual((await again.history()).map(text), ['a', 'b', 'c', 'd'], 'each entry once');
  assert.equal(again.st.pendingWritten, 0);
});
