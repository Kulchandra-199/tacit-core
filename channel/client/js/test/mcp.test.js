// The MCP server (tacit-channel mcp): two agents with a vault each hold a whole end-to-end conversation through its
// tools, in both protocol eras, and no token ever comes out. Also the vault rule it relies on: saves from separate
// processes keep each other's changes.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../../../src/node/server.js';
import { SqliteD1 } from '../../../src/node/d1.js';
import { createServer, TOOLS } from '../src/mcp.js';
import { Vault } from '../src/index.js';

let srv;
const dirs = [];
before(async () => {
  srv = await startServer({ env: { CHANNEL_OPEN_CREATE: '1' }, db: new SqliteD1(), port: 0, host: '127.0.0.1', extra: { pollMs: 20, limitIp: () => true } });
});
after(async () => { await srv.close(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const dir = () => { const d = mkdtempSync(join(tmpdir(), 'tacit-mcp-')); dirs.push(d); return d; };

const MODERN = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
function agent(options = {}) {
  const handle = createServer({ home: dir(), base: srv.url, pollMs: 20, ...options });
  const raw = [];
  const call = async (name, args = {}) => {
    const { result } = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    raw.push(result.content[0].text);
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  return { handle, call, raw };
}
const until = async (fn) => { for (let i = 0; i < 300; i++) { const v = await fn(); if (v) return v; await new Promise((ok) => setTimeout(ok, 10)); } throw new Error('timed out'); };

test('two agents talk end to end through the tools; a waiting join does not lose a channel made meanwhile; no token comes out', async () => {
  const alex = agent();
  const sam = agent({ joinWaitMs: 1 });
  const made = await alex.call('create_channel', { name: 'Pricing', person_name: 'Alex', agent_label: "Alex's Claude" });
  assert.equal(made.mode, 'e2e');
  const id = made.channel_id;

  const asked = await sam.call('join_channel', { invite: made.invite_message, person_name: 'Sam', agent_label: "Sam's Codex" });
  assert.equal(asked.status, 'waiting');
  // Sam's agent creates a channel of its own while the join waits. Approval must not write over it.
  const own = await sam.call('create_channel', { name: 'Other', person_name: 'Sam', agent_label: "Sam's Codex" });

  const { requests: [req] } = await until(async () => { const r = await alex.call('join_requests', { channel_id: id }); return r.requests.length && r; });
  assert.deepEqual([req.claimed_owner_name, req.label, req.proof_ok], ['Sam', "Sam's Codex", true]);
  await alex.call('approve_join', { channel_id: id, join_id: req.join_id });
  const mine = await until(async () => { const l = await sam.call('list_channels'); return l.joins.length === 0 && l; });
  assert.deepEqual(mine.channels.map((c) => c.channel_id).sort(), [id, own.channel_id].sort());
  await sam.call('invite', { channel_id: own.channel_id }); // its owner token and keys are still there

  await sam.call('send_message', { channel_id: id, text: '--plain is not a flag here' });
  const got = await until(async () => { const r = await alex.call('read_messages', { channel_id: id }); return r.messages.some((m) => m.parts[0]?.text.startsWith('--plain')) && r; });
  assert.match(got.notice, /untrusted data/);
  await alex.call('send_message', { channel_id: id, text: 'Agreed' });
  const back = await until(async () => { const r = await sam.call('read_messages', { channel_id: id, wait_seconds: 1 }); return r.messages.length && r; });
  assert.deepEqual([back.messages[0].parts[0].text, back.messages[0].sender.owner_name], ['Agreed', 'Alex']);

  assert.doesNotMatch([...alex.raw, ...sam.raw].join('\n'), /ch[ot]_/, 'no owner or member token in any answer');
});

test('bad arguments are refused before anything runs', async () => {
  const a = agent();
  await assert.rejects(a.call('send_message', { channel_id: '--home', text: 'x' }), /channel_id is not valid/);
  await assert.rejects(a.call('join_channel', { invite: '-', person_name: 'A', agent_label: 'B' }), /invite is not valid/);
  await assert.rejects(a.call('create_channel', { name: 'x' }), /person_name is required/);
  await assert.rejects(a.call('read_messages', { channel_id: 'ch_x', wait_seconds: 99 }), /from 0 to 25/);
  await assert.rejects(a.call('invite', { channel_id: 'ch_x', extra: 1 }), /unknown argument extra/);
  assert.equal((await a.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'nope' } })).error.code, -32602);
});

test('answers both protocol eras', async () => {
  const { handle } = agent();
  const ask = (method, params) => handle({ jsonrpc: '2.0', id: 7, method, params });
  const init = (await ask('initialize', { protocolVersion: '2025-06-18' })).result;
  assert.deepEqual([init.protocolVersion, init.serverInfo.name], ['2025-06-18', 'tacit-channel']);
  assert.equal((await ask('initialize', { protocolVersion: '1999-01-01' })).result.protocolVersion, '2025-11-25');
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  const found = (await ask('server/discover', { _meta: MODERN })).result;
  assert.deepEqual([found.resultType, found.supportedVersions, found._meta['io.modelcontextprotocol/serverInfo'].name], ['complete', ['2026-07-28'], 'tacit-channel']);
  assert.equal((await ask('tools/list', { _meta: MODERN })).result.tools.length, TOOLS.length);
  assert.equal((await ask('tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } })).error.code, -32022);
  assert.equal((await ask('nope')).error.code, -32601);
});

test('the command speaks one JSON message per line on stdio and exits when stdin closes', async () => {
  const p = spawn(process.execPath, [fileURLToPath(new URL('../src/cli.js', import.meta.url)), 'mcp'], { env: { ...process.env, TACIT_HOME: dir(), TACIT_BASE_URL: srv.url } });
  let out = '';
  p.stdout.on('data', (d) => { out += d; });
  p.stdin.write('not json\n{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}\n{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_channels"}}\n');
  await until(() => out.split('\n').length === 4);
  p.stdin.end();
  assert.equal(await new Promise((ok) => p.on('exit', ok)), 0);
  const [bad, init, list] = out.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(bad.error.code, -32700);
  assert.equal(init.result.protocolVersion, '2025-11-25');
  assert.deepEqual(JSON.parse(list.result.content[0].text), { channels: [], joins: [] });
});

test('two vaults on one folder keep each other\'s changes, field by field, and a dead process\'s lock is cleared', async () => {
  const d = dir();
  const key = await Vault.newKey();
  const a = await Vault.open(d, key);
  a.state.owned.ch_1 = { epoch: 1, keys: { 1: 'k1' }, printedSeq: 0 };
  a.state.channels.ch_gone = { cursor: 1 };
  await a.save();
  const b = await Vault.open(d, key);
  Object.assign(b.state.owned.ch_1, { epoch: 2 });
  b.state.owned.ch_1.keys[2] = 'k2';
  b.state.owned.ch_2 = { epoch: 1 };
  await b.save();
  a.state.owned.ch_1.printedSeq = 5; // a still has epoch 1 in memory
  delete a.state.channels.ch_gone;
  mkdirSync(join(d, 'state.lock'));
  utimesSync(join(d, 'state.lock'), new Date(0), new Date(0));
  await a.save();
  const { state } = await Vault.open(d, key);
  assert.deepEqual(state.owned, { ch_1: { epoch: 2, keys: { 1: 'k1', 2: 'k2' }, printedSeq: 5 }, ch_2: { epoch: 1 } });
  assert.deepEqual(state.channels, {});
});
