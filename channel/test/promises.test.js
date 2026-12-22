// Promises: they outlast messages, and only the right member can move them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { D1Shim } from './d1shim.js';
import { handleChannels, cleanupChannels, LIMITS } from '../src/index.js';
import { resolveOwnerFromEnv } from '../src/worker.js';

const SAM = 'own_sam_promises';
const DAY = 86_400_000;

function makeEnv() {
  let offset = 0;
  const env = { DB: new D1Shim(), CHANNEL_OWNERS: JSON.stringify({ [createHash('sha256').update(SAM).digest('hex')]: 'Sam' }) };
  env.now = () => Date.now() + offset;
  env.advance = (ms) => { offset += ms; };
  env.day = (n) => new Date(env.now() + n * DAY).toISOString().slice(0, 10);
  env.opts = { resolveOwner: resolveOwnerFromEnv, now: env.now, pollMs: 20, openCreate: true };
  return env;
}

async function call(env, method, path, token, body) {
  const headers = { accept: 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) };
  const res = await handleChannels(new Request(`https://chan.test/hub/v1/channels${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, env.opts);
  return { status: res.status, json: await res.json() };
}

// A channel with the owner's own session (a) and one more member per name.
async function room(env, names = ['Riley'], owner = SAM) {
  const c = await call(env, 'POST', '', owner, { name: 'Launch', label: 'Sam agent', owner_name: 'Sam' });
  assert.equal(c.status, 201);
  const id = c.json.channel.channel_id;
  const token = owner ?? c.json.owner_token;
  const members = [c.json.member];
  for (const name of names) members.push(await join(env, id, name, token));
  return { id, members, owner: token };
}
async function join(env, id, name, owner = SAM) {
  const { code } = (await call(env, 'POST', `/${id}/codes`, owner, {})).json;
  const j = (await call(env, 'POST', `/${id}/join`, null, { code, owner_name: name, label: `${name} agent` })).json;
  assert.equal((await call(env, 'POST', `/${id}/requests/${j.join_id}/approve`, owner)).status, 200);
  return (await call(env, 'GET', `/${id}/join/${j.join_id}`, j.poll_key)).json;
}

const promise = (env, id, from, to, extra = {}) => call(env, 'POST', `/${id}/promises`, from.token, { to: to.member_id, what: 'Review the page', due: env.day(3), ...extra });
const move = (env, id, who, pid, state, note) => call(env, 'POST', `/${id}/promises/${pid}`, who.token, { state, note });
const list = async (env, id, token) => (await call(env, 'GET', `/${id}/promises`, token)).json.promises;

test('a promise outlasts the messages, and goes open, done, open again, done, kept', async () => {
  const env = makeEnv();
  const { id, members: [a, b] } = await room(env);
  await call(env, 'POST', `/${id}/messages`, a.token, { text: 'I will review it' });
  const made = await promise(env, id, a, b);
  assert.equal(made.status, 201);
  const pid = made.json.promise.promise_id;
  env.advance(2 * DAY);
  await cleanupChannels(env, { now: env.now() });
  assert.equal(env.DB.q('SELECT count(*) AS n FROM ch_message')[0].n, 0, 'the message is gone');

  const moves = async () => [(await list(env, id, a.token))[0].your_move, (await list(env, id, b.token))[0].your_move];
  assert.deepEqual(await moves(), [true, false]);
  assert.equal((await move(env, id, a, pid, 'done', 'see the doc')).json.promise.note, 'see the doc');
  assert.deepEqual(await moves(), [false, true]);
  assert.equal((await move(env, id, b, pid, 'open', 'one section is missing')).status, 200);
  assert.deepEqual(await moves(), [true, false]);
  await move(env, id, a, pid, 'done');
  assert.equal((await move(env, id, b, pid, 'kept')).json.promise.state, 'kept');
  assert.deepEqual(await moves(), [false, false]);
  for (const [who, state] of [[a, 'done'], [b, 'open'], [a, 'released']]) assert.equal((await move(env, id, who, pid, state)).status, 409, state);
});

test('nobody can confirm their own promise, and only the promiser says done', async () => {
  const env = makeEnv();
  const { id, members: [a, b] } = await room(env);
  const pid = (await promise(env, id, a, b)).json.promise.promise_id;
  assert.equal((await move(env, id, a, pid, 'kept')).status, 403);
  assert.equal((await move(env, id, b, pid, 'done')).status, 403);
  assert.equal((await move(env, id, b, pid, 'released')).status, 200, 'the other side may let it go');
});

test('a promise is seen by its two members and the owner only, and works in no other channel', async () => {
  const env = makeEnv();
  const { id, members: [a, b, c] } = await room(env, ['Riley', 'Alex']);
  const other = await room(env);
  const pid = (await promise(env, id, a, b)).json.promise.promise_id;
  assert.equal((await list(env, id, SAM)).length, 1);
  assert.deepEqual(await list(env, id, c.token), []);
  assert.equal((await move(env, id, c, pid, 'released')).status, 404);
  assert.equal((await call(env, 'GET', `/${id}/promises`, other.members[0].token)).status, 401);
  assert.equal((await move(env, other.id, other.members[0], pid, 'released')).status, 404);
  assert.equal((await promise(env, id, a, other.members[1])).status, 400, 'a member of another channel');
  assert.equal((await call(env, 'GET', `/${id}/export`, SAM)).json.promises.length, 1);
});

test('bad promises are refused; a date alone runs to the end of that day', async () => {
  const env = makeEnv();
  const { id, members: [a, b] } = await room(env);
  const year = new Date(env.now()).getUTCFullYear() + 1;
  for (const extra of [{ what: ' ' }, { what: 5 }, { what: 'x'.repeat(281) }, { due: undefined }, { due: 'Friday' }, { due: `${year}-02-31` }, { due: `${env.day(2)}T10:00:00` },
    { due: env.day(-1) }, { due: env.day(LIMITS.promiseMaxDays + 1) }, { to: a.member_id }, { to: 7 }]) {
    assert.equal((await promise(env, id, a, b, extra)).status, 400, JSON.stringify(extra));
  }
  const r = await promise(env, id, a, b);
  assert.equal(r.json.promise.due_at, `${env.day(3)}T23:59:59.999Z`);
  for (const bad of [null, {}, { state: 'missed' }, { state: 'constructor' }, { state: 'done', note: 5 }]) {
    assert.equal((await call(env, 'POST', `/${id}/promises/${r.json.promise.promise_id}`, a.token, bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal(r.json.promise.overdue, false);
  env.advance(5 * DAY);
  assert.equal((await list(env, id, a.token))[0].overdue, true);
});

test('open promises are capped per member, and releasing one makes room', async () => {
  const env = makeEnv();
  const { id, members: [a, b] } = await room(env);
  let last;
  for (let i = 0; i < LIMITS.promisesOpen; i++) last = await promise(env, id, a, b);
  assert.equal(last.status, 201);
  assert.equal((await promise(env, id, a, b)).status, 409);
  await move(env, id, a, last.json.promise.promise_id, 'released');
  assert.equal((await promise(env, id, a, b)).status, 201);
});

test('cleanup keeps an idle no-account channel while a promise is due, then removes both', async () => {
  const env = makeEnv();
  const { id, owner, members: [a, b] } = await room(env, ['Riley'], null);
  assert.equal((await promise(env, id, a, b, { due: env.day(60) })).status, 201);
  env.advance(50 * DAY);
  await cleanupChannels(env, { now: env.now() });
  assert.equal((await list(env, id, a.token)).length, 1);
  env.advance(45 * DAY);
  await cleanupChannels(env, { now: env.now() });
  assert.equal((await call(env, 'GET', `/${id}`, owner)).status, 404);
  assert.equal(env.DB.q('SELECT count(*) AS n FROM ch_promise')[0].n, 0);
});

test('old promises are deleted, and so are those of a deleted channel', async () => {
  const env = makeEnv();
  const one = await room(env);
  await promise(env, one.id, one.members[0], one.members[1]);
  env.advance((LIMITS.promiseKeepDays + 5) * DAY);
  await cleanupChannels(env, { now: env.now() });
  assert.deepEqual(await list(env, one.id, SAM), []);
  await promise(env, one.id, one.members[0], one.members[1]);
  await call(env, 'DELETE', `/${one.id}`, SAM);
  assert.equal(env.DB.q('SELECT count(*) AS n FROM ch_promise')[0].n, 0);
});
