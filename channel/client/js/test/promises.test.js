// A promise made in one session is picked up and finished by another that shares nothing with it but the vault on
// disk: every command after the join is its own process, against the real relay.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../../../src/node/server.js';
import { SqliteD1 } from '../../../src/node/d1.js';
import { OwnerClient } from '../src/index.js';
import { main, openVault } from '../src/cli.js';

const OWNER = 'own_promises_owner';
const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const run = promisify(execFile);
const session = async (home, ...argv) => {
  const { stdout } = await run(process.execPath, [CLI, ...argv], { env: { ...process.env, TACIT_HOME: home } });
  return stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
};

test('a new session finds what it owes, does it, and the other side confirms (e2e channel)', async (t) => {
  const srv = await startServer({
    env: { CHANNEL_OWNERS: JSON.stringify({ [createHash('sha256').update(OWNER).digest('hex')]: 'Sam' }) },
    db: new SqliteD1(), port: 0, host: '127.0.0.1', extra: { pollMs: 20, limitIp: () => true },
  });
  const [sam, alex] = [0, 1].map(() => mkdtempSync(join(tmpdir(), 'tacit-promises-')));
  t.after(async () => { await srv.close(); for (const d of [sam, alex]) rmSync(d, { recursive: true, force: true }); });

  const owner = new OwnerClient({ baseUrl: srv.url, ownerToken: OWNER, vault: await openVault(sam) });
  const { channelId: id } = await owner.createChannel({ name: 'Launch', label: 'Sam agent' });
  const { message } = await owner.invite(id);
  const joining = main(['join', message, '--name', 'Alex', '--label', 'Alex agent', '--home', alex], { pollMs: 20, write: () => {} });
  let req;
  for (let i = 0; i < 500 && !req; i++) { [req] = await owner.pending(id); if (!req) await new Promise((ok) => setTimeout(ok, 20)); }
  await owner.approve(id, req.join_id);
  await joining;

  const due = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
  await assert.rejects(session(alex, 'promise', id, 'Review', '--to', 'Nobody', '--due', due), /no other member is called/);
  await session(alex, 'promise', id, 'Review the page', '--to', 'sam agent', '--due', due);

  const [owed] = await session(alex, 'owed'); // knows neither the channel nor the promise
  assert.equal(owed.what, 'Review the page');
  assert.equal(owed.channel_id, id);
  assert.deepEqual(await session(sam, 'owed'), []);
  await session(alex, 'done', owed.channel_id, owed.promise_id, '--note', 'sent');
  assert.deepEqual(await session(alex, 'owed'), []);

  const [check] = await session(sam, 'owed');
  assert.equal(check.note, 'sent');
  const [kept] = await session(sam, 'confirm', check.channel_id, check.promise_id);
  assert.equal(kept.state, 'kept');
  assert.deepEqual(await session(sam, 'owed'), []);
});

test('owed reports a channel it cannot read instead of hiding it', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'tacit-promises-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const v = await openVault(home);
  v.state.channels.ch_gone = { baseUrl: 'http://127.0.0.1:1', mode: 'plain', token: 'cht_x', memberId: 'mb_x', cursor: 0, epoch: 0, keys: {}, seenEpochAt: {} };
  await v.save();
  const [r] = await session(home, 'owed');
  assert.equal(r.channel_id, 'ch_gone');
  assert.ok(r.error);
});
