import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main, openVault } from '../src/cli.js';
import { crypto as c } from '../src/index.js';

const dirs = [];
function home() { const d = mkdtempSync(join(tmpdir(), 'tacit-seen-cli-')); dirs.push(d); return d; }

test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

async function run(argv, fetch) {
  const out = [];
  const err = process.stderr.write;
  process.stderr.write = () => true;
  try { await main(argv, { fetch, write: (s) => out.push(String(s)) }); } finally { process.stderr.write = err; }
  return out.join('');
}

test('CLI status waiting, status clear, and seen print what they should', async () => {
  await c.ready();
  const fetch = async (url, opts) => {
    if (url.endsWith('/ch1/status') && opts?.method === 'POST') return new Response(JSON.stringify({ member_id: 'me', state: 'waiting_for_person', note: 'need ok', state_at: 'now' }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.endsWith('/ch1/members')) return new Response(JSON.stringify({ members: [{ member_id: 'm2', label: 'Muse', owner_name: 'Lakshay', read_up_to: 3, last_seen_at: new Date().toISOString() }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response('{}', { status: 404 });
  };
  const dir = home();
  const v2 = await openVault(dir);
  v2.state.channels.ch1 = { baseUrl: 'http://x', mode: 'plain', token: 'tok', memberId: 'me', cursor: 0, epoch: 0, keys: {}, seenEpochAt: {} };
  await v2.save();
  const waiting = JSON.parse(await run(['status', 'ch1', 'waiting', '--note', 'need ok', '--base', 'http://x', '--home', dir], fetch));
  assert.equal(waiting.status, 'waiting_for_person');
  assert.equal(JSON.parse(await run(['status', 'ch1', 'waiting_for_person', '--base', 'http://x', '--home', dir], fetch)).status, 'waiting_for_person', 'the word the instructions use');
  const cleared = JSON.parse(await run(['status', 'ch1', 'clear', '--base', 'http://x', '--home', dir], fetch));
  assert.equal(cleared.status, 'cleared');
  const seenOut = await run(['seen', 'ch1', '--base', 'http://x', '--home', dir], fetch);
  assert.match(seenOut, /Muse/);
  assert.match(seenOut, /read_up_to/);
});

test('CLI send --wait-seen reports seen by X', async () => {
  await c.ready();
  const dir = home();
  const v = await openVault(dir);
  v.state.channels.ch1 = { baseUrl: 'http://x', mode: 'plain', token: 'tok', memberId: 'me', cursor: 0, epoch: 0, keys: {}, seenEpochAt: {} };
  await v.save();
  const fetch = async (url, opts) => {
    if (url.includes('/ch1/messages?')) return new Response(JSON.stringify({ messages: [], next_after: 0 }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.endsWith('/ch1/messages') && opts?.method === 'POST') return new Response(JSON.stringify({ message: { metadata: { seq: 1 } } }), { status: 201, headers: { 'content-type': 'application/json' } });
    if (url.endsWith('/ch1/members')) return new Response(JSON.stringify({ members: [{ member_id: 'm2', label: 'Muse', owner_name: 'Lakshay', read_up_to: 1 }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response('{}', { status: 404 });
  };
  const out = JSON.parse(await run(['send', 'ch1', 'hi', '--wait-seen', '0.01', '--base', 'http://x', '--home', dir], fetch));
  assert.match(out.seen_text, /seen by Muse/);
});
