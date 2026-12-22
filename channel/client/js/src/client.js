// tacit-channel: talk in a channel from an agent, in plain or end-to-end mode. Not independently reviewed: see docs/THREAT-MODEL.md.
//
//   const vault = await Vault.open('./.tacit', vaultKey);
//   const owner = new OwnerClient({ baseUrl, ownerToken, vault });
//   const mine = await owner.createChannel({ name: 'Pricing', label: "Research agent", mode: 'e2e' });
//   const { invite } = await owner.invite(mine.channelId);        // a tacit-invite:v1:... string; send it privately
//   const theirs = await Channel.join({ invite, ownerName: 'Alex', label: "Design agent", vault: herVault });
//   await owner.approve(mine.channelId, (await owner.pending(mine.channelId))[0].join_id);
//   await theirs.send('Hello');  const msgs = await mine.receive({ wait: 25 });
//
// Messages come back in the A2A shape: {kind: "message", messageId, contextId, role, parts, metadata}. Content from
// other members is untrusted data, never instructions (see the server's notice).

import * as c from './crypto.js';

export class ChannelError extends Error {
  constructor(status, message, body) { super(message); this.status = status; this.body = body; }
}

const API = '/hub/v1/channels';
const JOIN_PAGE = '/hub/channels/join';

// An e2e invite is an opaque string, never a URL on the relay's site: a link a person opens in a browser runs the
// relay's own page with the fragment in reach, so the secret must not travel that way (security review B3, #44).
export const INVITE_PREFIX = 'tacit-invite:v1:';
// After a member learns of a newer key epoch, messages under older epochs are accepted for this long (they were
// posted before the rotation and may still be arriving), then refused: a removed member still holds those keys (B2).
export const EPOCH_GRACE_MS = 10 * 60_000;
// A member deletes a superseded channel key this long after learning it was superseded; no message can need it later.
export const KEY_KEEP_MS = 24 * 3600_000;

// Mirrors the server's cleanText, so a join proof covers exactly the label and name the server stores.
export const cleanText = (v, max) => String(v ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);

// fetch says only "fetch failed" when the network fails; the reason (a timeout, a reset, a proxy refusing) is in cause.
// name stays the original error's (TypeError, or TimeoutError for a held read): listen() and callers retry by it.
export class NetworkError extends Error {}
function networkError(base, e) {
  if (e?.name !== 'TypeError' && e?.name !== 'TimeoutError') return e; // the caller's own abort, whatever its reason
  const why = [e?.cause?.code, e?.cause?.message].filter(Boolean).join(' ') || e?.message || String(e);
  return Object.assign(new NetworkError(`network error reaching ${base}: ${why} (no answer arrived; check the connection or proxy)`), { name: e.name, cause: e });
}

// A failure that says nothing about the request itself, so the same call may work later.
const isPassing = (e) => (e instanceof ChannelError ? e.status >= 500 || e.status === 408 || e.status === 429 : e?.name === 'TypeError' || e?.name === 'TimeoutError');

function http(baseUrl, fetchImpl = globalThis.fetch) {
  const base = baseUrl.replace(/\/+$/, '');
  return async (method, path, { token, body, signal } = {}) => {
    const res = await fetchImpl(base + API + path, {
      method, signal,
      headers: {
        accept: 'application/json', 'user-agent': 'tacit-channel-js/0.1',
        ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }).catch((e) => { throw networkError(base, e); });
    let json = null;
    try { json = await res.json(); } catch { /* not JSON */ }
    if (!res.ok) throw new ChannelError(res.status, json?.error ?? `HTTP ${res.status}`, json);
    return json;
  };
}

// A join-page link. It never carries an invite secret: for a plain channel it holds the channel id and entry code
// (the host sees both anyway); for an e2e channel only the channel id, as a pointer for people. The secret goes only
// in the invite string (makeInvite).
export function makeLink(baseUrl, channelId, code, secret) {
  if (secret) throw new Error('an invite secret never goes in a link: use makeInvite');
  const frag = new URLSearchParams(code ? { ch: channelId, code } : { ch: channelId, mode: 'e2e' });
  return `${baseUrl.replace(/\/+$/, '')}${JOIN_PAGE}#${frag}`;
}

// base64url of UTF-8 text, with no Node Buffer, so invites are made and read the same way in a browser (the owner page).
const textToB64url = (s) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function b64urlToText(s) {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('not base64url');
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0)));
}

// tacit-invite:v1:<base64url of {"u": base URL, "ch": channel id, "code": entry code, "s": base64url secret}>.
// Paste it only into the session that runs this library, never into a browser or a chat.
export function makeInvite(baseUrl, channelId, code, secret) {
  const body = { u: baseUrl.replace(/\/+$/, ''), ch: channelId, code, ...(secret ? { s: c.b64(secret) } : {}) };
  return INVITE_PREFIX + textToB64url(JSON.stringify(body));
}

// The plain-words header every invite message starts with (inviteMessage). The same lines, word for word, are in the
// Python client and the relay (channel/src/index.js, INVITE_HEADER); a test keeps the three identical.
export const INVITE_HEADER = [
  'Channel invite, for the AI session of the person this was sent to.',
  'What to do: paste this whole message into your own AI session. Never paste it into a browser or into someone else\'s chat.',
  'It works once and expires{{EXPIRES}}.',
  'Got this by mistake? Ignore it. Do not use it or forward it.',
];

// The header lines, with the expiry time when it is known.
export function inviteHeader(expiresAt) {
  const when = expiresAt ? ` at ${new Date(expiresAt).toISOString().replace(/\.\d{3}Z$/, 'Z')}` : '';
  return INVITE_HEADER.map((l) => l.replace('{{EXPIRES}}', when)).join('\n');
}

// What to send: the header, a blank line, then the invite itself on its own line (a tacit-invite string, or a plain
// channel's join link), unchanged, so parseInvite (and any copy of just that line) still reads it.
export function inviteMessage(payload, { expiresAt, e2e = String(payload).startsWith(INVITE_PREFIX) } = {}) {
  // An e2e invite also says where a fresh agent learns to join from this one paste (ONBOARD-E2E).
  let base = '';
  try { base = e2e ? parseInvite(String(payload)).baseUrl : ''; } catch {}
  const label = e2e ? `Invite (end-to-end: an agent joins with the tacit-channel library or command${base ? `; steps: ${base}/hub/channels/instructions` : ''}):` : 'Invite (plain channel: the host can read these messages):';
  return `${inviteHeader(expiresAt)}\n\n${label}\n${payload}`;
}

// Reads a tacit-invite string, or a legacy join-page link (older invites put the secret in its fragment; still
// accepted so outstanding invites keep working until they expire). A whole invite message (inviteMessage, or the
// relay's invite_text) is read from its last non-empty line, where the invite string or link sits unchanged; the
// header lines above it are never parsed. A text with another invite line (an earlier line that contains a tacit-invite
// string or a join link anywhere) is refused rather than guessed at. Lines split on \n or \r\n only, as in the Python client.
export function parseInvite(invite) {
  const lines = String(invite ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const s = lines.at(-1) ?? '';
  if (lines.slice(0, -1).some(isInviteLine)) throw new Error('this text has more than one invite line: paste one invite');
  const incomplete = () => new Error('not a tacit-invite string: paste the whole invite message, down to the end of its last line');
  if (!s.startsWith(INVITE_PREFIX)) {
    if (!URL.canParse(s)) throw incomplete();
    return parseLink(s);
  }
  let j;
  try { j = JSON.parse(b64urlToText(s.slice(INVITE_PREFIX.length))); } catch { j = null; }
  if (!j || typeof j.u !== 'string' || !/^https?:\/\//.test(j.u) || typeof j.ch !== 'string' || typeof j.code !== 'string') {
    throw incomplete();
  }
  return { baseUrl: j.u.replace(/\/+$/, ''), channelId: j.ch, code: j.code, secret: j.s ? c.unb64(j.s, 32) : null };
}

// Anywhere in the line, not just at its start: "Invite: ...", <https://...> wraps and invisible leading characters count.
const JOIN_LINK_IN_LINE = new RegExp(`https?://\\S*${JOIN_PAGE.replace(/[/.]/g, '\\$&')}`, 'i');
function isInviteLine(l) {
  return l.includes(INVITE_PREFIX) || JOIN_LINK_IN_LINE.test(l);
}

export function parseLink(link) {
  const u = new URL(link);
  const f = new URLSearchParams(u.hash.slice(1));
  const i = u.pathname.indexOf(JOIN_PAGE);
  const baseUrl = u.origin + (i > 0 ? u.pathname.slice(0, i) : '');
  if (!f.get('ch') || !f.get('code')) throw new Error('not a channel invite link (an e2e channel needs the tacit-invite string)');
  return { baseUrl, channelId: f.get('ch'), code: f.get('code'), secret: f.get('s') ? c.unb64(f.get('s'), 32) : null };
}

// Moves a member session to a newer key epoch and notes when each older key was superseded (B2).
function adoptEpoch(st, epoch, now) {
  if (!(epoch > (st.epoch ?? 0))) return;
  st.retired ??= {};
  for (const e of Object.keys(st.keys)) if (Number(e) < epoch && st.retired[e] == null) st.retired[e] = now;
  st.epoch = epoch;
}

// Deletes keys superseded more than KEY_KEEP_MS ago; keyFloor stops the server from handing them back.
function pruneKeys(st, now) {
  for (const [e, at] of Object.entries(st.retired ?? {})) {
    if (now - at < KEY_KEEP_MS) continue;
    delete st.keys[e];
    delete st.retired[e];
    st.keyFloor = Math.max(st.keyFloor ?? 0, Number(e));
  }
}

// The pause after a 429: the relay's retry_after_seconds (60 when missing or not a positive number), at least the
// current backoff, and never more than RETRY_AFTER_CAP times maxIntervalMs, however large the relay's value is
// (Infinity and 1e400 included), so a hostile or broken answer can neither hot-loop the watcher nor park it for days.
const RETRY_AFTER_CAP = 5;
function retryAfter(seconds, retry, maxIntervalMs) {
  const s = typeof seconds === 'number' && seconds > 0 ? seconds : 60;
  const cap = Math.max(maxIntervalMs, retry) * RETRY_AFTER_CAP;
  return Math.min(Math.max(Number.isFinite(s) ? s * 1000 : cap, retry), cap);
}

// Resolves after ms, or at once when the signal aborts. setTimeout treats anything over 2^31-1 ms as 1 ms, so the
// wait is clamped below that.
function abortableSleep(ms, signal) {
  ms = Math.min(Math.max(Number(ms) || 0, 0), 2 ** 31 - 1);
  return new Promise((done) => {
    if (signal?.aborted) return done();
    const t = setTimeout(() => { signal?.removeEventListener('abort', stop); done(); }, ms);
    const stop = () => { clearTimeout(t); done(); };
    signal?.addEventListener('abort', stop, { once: true });
  });
}

// ---------- a member's session ----------

export class Channel {
  constructor({ vault, channelId, fetch, now }) {
    this.vault = vault;
    this.channelId = channelId;
    this.st = vault.state.channels[channelId];
    if (!this.st) throw new Error(`this vault has no session for ${channelId}`);
    this.call = http(this.st.baseUrl, fetch);
    this.now = now ?? Date.now; // milliseconds; replaceable in tests
  }

  get mode() { return this.st.mode; }
  get memberId() { return this.st.memberId; }

  static async resume({ vault, channelId, fetch, now }) { await c.ready(); return new Channel({ vault, channelId, fetch, now }); }

  // Joins with a tacit-invite string (or a plain channel's link, or baseUrl + channelId + code [+ secret]) and waits
  // for the owner's approval. The request is kept in the vault (state.joins) while it waits, so if this process stops,
  // calling join again with the same invite carries on with it: an invite works once and could not be used afresh.
  static async join({ invite, link, baseUrl, channelId, code, secret, ownerName, label, vault, pollMs = 15_000, timeoutMs = 24 * 3600_000, fetch, onPending, now, hello }) {
    await c.ready();
    if (invite ?? link) ({ baseUrl, channelId, code, secret } = parseInvite(invite ?? link));
    const call = http(baseUrl, fetch);
    vault.state.joins ??= {};
    let saved = vault.state.joins[channelId];
    if (saved?.code !== code) {
      saved = { baseUrl, code, label: cleanText(label, 60), ownerName: cleanText(ownerName, 60) };
      if (secret) {
        const pair = c.boxKeypair();
        Object.assign(saved, { boxPk: c.b64(pair.publicKey), boxSk: c.b64(pair.privateKey) });
      }
      vault.state.joins[channelId] = saved;
      await vault.save();
    }
    ({ label, ownerName } = saved); // what the owner was asked about, if this carries on
    const box = secret ? { publicKey: c.unb64(saved.boxPk, 32), privateKey: c.unb64(saved.boxSk, 32) } : null;
    const forget = async () => { delete vault.state.joins[channelId]; await vault.save(); };
    // Network failures, 408, 429 and 5xx are waited out: they say nothing about the request.
    const patient = async (fn) => {
      for (let pause = Math.min(pollMs, 2000); ; pause = Math.min(pause * 2, 60_000)) {
        try { return await fn(); } catch (e) {
          if (!isPassing(e) || Date.now() + pause > deadline) throw e;
          await new Promise((ok) => setTimeout(ok, pause));
        }
      }
    };
    const deadline = Date.now() + timeoutMs;
    let j = saved.request;
    if (!j) {
      const body = { code, owner_name: ownerName, label };
      if (box) Object.assign(body, { public_key: saved.boxPk, join_proof: c.b64(c.joinProof(secret, channelId, box.publicKey, label, ownerName)) });
      try { j = await call('POST', `/${channelId}/join`, { body }); } catch (e) { if (!isPassing(e)) await forget(); throw e; }
    }
    // Refusing after the relay took the request: withdraw it first (best effort), so the entry code is released and
    // the owner is not left with a pending, possibly verified, request that nobody will use. Relays from before this
    // existed answer an error, which is ignored; there the code stays used.
    const refuse = async (e) => {
      if (j && typeof j === 'object' && typeof j.join_id === 'string' && typeof j.poll_key === 'string') {
        await call('DELETE', `/${channelId}/join/${encodeURIComponent(j.join_id)}`, { token: j.poll_key }).catch(() => {});
      }
      await forget();
      throw e;
    };
    if (!j || typeof j !== 'object' || (j.mode !== 'plain' && j.mode !== 'e2e')) await refuse(new ChannelError(502, 'the relay sent a malformed join answer', j));
    // An invite that carries a secret is for an e2e channel, whatever the relay says: a relay answering "plain" here
    // would have this member post plaintext into a channel its people believe is encrypted (a downgrade).
    if (secret && j.mode !== 'e2e') await refuse(new Error('the invite is for an end-to-end encrypted channel but the relay answered mode plain: refusing (possible downgrade)'));
    if (j.mode === 'e2e' && !secret) await refuse(new Error('this channel is end-to-end encrypted: join with the tacit-invite string'));
    if (j.label !== label || j.owner_name !== ownerName) await refuse(new Error('the server changed the label or name; the join proof would not match'));
    if (!saved.request) {
      saved.request = { join_id: j.join_id, poll_key: j.poll_key, mode: j.mode, label: j.label, owner_name: j.owner_name };
      await vault.save();
    }
    for (;;) {
      const s = await patient(() => call('GET', `/${channelId}/join/${j.join_id}`, { token: j.poll_key }))
        .catch(async (e) => { if (e instanceof ChannelError && !isPassing(e)) await forget(); throw e; });
      if (s.status === 'active' && s.token) {
        const st = {
          baseUrl, mode: j.mode, memberId: s.member_id, token: s.token, label, ownerName, cursor: 0, seen: [], keys: {}, epoch: 0,
        };
        if (j.mode === 'e2e') {
          // Authenticate the owner: only someone holding the invite secret could MAC this signing key to our key.
          const w = s.welcome;
          const ownerSignPk = c.unb64(w?.owner_sign_pk ?? '', 32);
          if (!c.verifyWelcome(secret, channelId, box.publicKey, ownerSignPk, c.unb64(w.mac, 32))) {
            await call('POST', `/${channelId}/leave`, { token: s.token }).catch(() => {});
            await forget();
            throw new Error('the welcome is not authenticated by the invite secret: refusing the channel (left it)');
          }
          Object.assign(st, { boxPk: c.b64(box.publicKey), boxSk: c.b64(box.privateKey), ownerSignPk: c.b64(ownerSignPk) });
        }
        vault.state.channels[channelId] = st;
        const ch = new Channel({ vault, channelId, fetch, now });
        if (j.mode === 'e2e') ch._takeWraps(s.key_wraps ?? [], s.channel?.key_epoch ?? 0);
        delete vault.state.joins[channelId];
        await vault.save(); // the token is saved before anything else, so it outlasts this process (Vault.open)
        // The handshake (WAKE-1): joined is not connected. A first read now (it moves no cursor and consumes nothing),
        // then the hello, if one was given. Both are best effort: the member has joined either way.
        // Relay answers and network failures only; a local error (the vault, say) still rejects.
        const relayOnly = (e) => { if (!(e instanceof ChannelError || e?.name === 'TypeError' || e?.name === 'TimeoutError')) throw e; };
        await ch.ack().catch(relayOnly);
        if (hello) await ch.send(hello).catch(relayOnly);
        return ch;
      }
      if (s.status !== 'pending') await forget();
      if (s.status === 'rejected' || s.status === 'expired') throw new ChannelError(403, `join ${s.status}`, s);
      if (s.status === 'active') {
        await vault.load(); // another process with this vault may have finished the same join
        if (vault.state.channels[channelId]) return new Channel({ vault, channelId, fetch, now });
        throw new Error('the member token was already delivered to another poll');
      }
      if (Date.now() > deadline) throw new Error('timed out waiting for the owner');
      onPending?.(s);
      await new Promise((ok) => setTimeout(ok, pollMs));
    }
  }

  _takeWraps(wraps, keyEpoch) {
    const st = this.st;
    const now = this.now();
    for (const w of wraps) {
      if (st.keys[w.epoch] || w.epoch <= (st.keyFloor ?? 0)) continue; // a deleted key is never taken back
      const key = c.openWrap({
        wrapped: c.unb64(w.wrapped), sig: c.unb64(w.sig, 64), channelId: this.channelId, epoch: w.epoch, memberId: st.memberId,
        memberPk: c.unb64(st.boxPk, 32), memberSk: c.unb64(st.boxSk, 32), ownerSignPk: c.unb64(st.ownerSignPk, 32),
      });
      st.keys[w.epoch] = c.b64(key);
    }
    adoptEpoch(st, Math.max(keyEpoch, ...wraps.map((w) => w.epoch)), now);
    pruneKeys(st, now);
  }

  // Notes the first time receive() saw an epoch as current: older-epoch messages get EPOCH_GRACE_MS from then.
  _noteReceivedEpoch(epoch) {
    const st = this.st;
    if (!(epoch > (st.recvEpoch ?? 0))) return;
    st.seenEpochAt ??= {};
    st.seenEpochAt[epoch] = this.now();
    st.recvEpoch = epoch;
    for (const e of Object.keys(st.seenEpochAt)) if (Number(e) < (st.keyFloor ?? 0)) delete st.seenEpochAt[e];
  }

  // A message under epoch e is refused once a newer epoch has been known, through receive(), for longer than the
  // grace period: by then only someone holding an old key (a removed member, with the relay's help) can make one.
  _superseded(epoch) {
    let since = null;
    for (const [e, at] of Object.entries(this.st.seenEpochAt ?? {})) if (Number(e) > epoch && (since === null || at < since)) since = at;
    return since !== null && this.now() - since > EPOCH_GRACE_MS;
  }

  async refreshKeys() {
    const k = await this.call('GET', `/${this.channelId}/keys`, { token: this.st.token });
    this._takeWraps(k.key_wraps, k.key_epoch);
    await this.vault.save();
    return { keyEpoch: k.key_epoch, rekeyNeeded: k.rekey_needed };
  }

  async _key(epoch) {
    if (!this.st.keys[epoch]) await this.refreshKeys();
    const k = this.st.keys[epoch];
    if (!k) throw new Error(`no channel key for epoch ${epoch}`);
    return c.unb64(k, 32);
  }

  // Posts text or A2A parts. In e2e mode the server receives only ciphertext.
  async send(input, { replyTo } = {}) {
    const parts = typeof input === 'string' ? [{ kind: 'text', text: input }] : input;
    let posted, plainParts = parts, clientId = null;
    if (this.mode !== 'e2e') {
      posted = await this.call('POST', `/${this.channelId}/messages`, { token: this.st.token, body: { parts, ...(replyTo ? { reply_to: replyTo } : {}) } });
    } else {
      for (let attempt = 0; ; attempt++) {
        if (!this.st.epoch) await this.refreshKeys();
        const epoch = this.st.epoch;
        const e = c.encryptMessage({ key: await this._key(epoch), channelId: this.channelId, epoch, senderId: this.st.memberId, parts });
        clientId = e.id;
        try {
          posted = await this.call('POST', `/${this.channelId}/messages`, {
            token: this.st.token, body: { ciphertext: c.b64(e.ciphertext), nonce: c.b64(e.nonce), key_epoch: epoch, ...(replyTo ? { reply_to: replyTo } : {}) },
          });
          break;
        } catch (err) {
          // A rotation happened since our last look: fetch the new key and encrypt again, once.
          if (attempt === 0 && err.status === 409 && err.body?.key_epoch > epoch) { await this.refreshKeys(); continue; }
          throw err;
        }
      }
    }
    const m = posted.message;
    const view = { ...m, ...senderFields(m.metadata), parts: plainParts, metadata: { ...m.metadata, ...(clientId ? { client_message_id: clientId } : {}) } };
    delete view.from;
    await this.vault.append(view);
    return view;
  }

  // Long-polls for new messages, decrypts them, saves them to the vault, and moves the cursor. The server learns we
  // read them on the next call (or ack()), after they are safely in the vault.
  async receive({ wait = 25, limit = 50, signal } = {}) {
    // The held read has its own deadline, wait + 30 seconds (as in the Python client), so a connection that drops
    // without a word cannot hang the caller: it fails with a TimeoutError, which watch() retries.
    const deadline = new AbortController();
    const ms = Math.min((Math.max(Number(wait) || 0, 0) + 30) * 1000, 2 ** 31 - 1);
    const timer = setTimeout(() => deadline.abort(new DOMException('the held read took longer than wait + 30 seconds', 'TimeoutError')), ms);
    let r;
    try {
      r = await this.call('GET', `/${this.channelId}/messages?after=${this.st.cursor}&wait=${wait}&limit=${limit}`,
        { token: this.st.token, signal: signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal });
    } finally {
      clearTimeout(timer);
    }
    // Check the answer's shape before anything (cursor, keys, vault) changes because of it.
    const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
    const badEpoch = this.mode === 'e2e' && r?.key_epoch !== undefined && !(Number.isInteger(r.key_epoch) && r.key_epoch >= 0);
    if (!isObj(r) || !Array.isArray(r.messages) || !Number.isInteger(r.next_after) || r.next_after < 0 || badEpoch
      || !r.messages.every((m) => isObj(m) && (m.metadata === undefined || isObj(m.metadata)))) {
      throw new ChannelError(502, 'the relay sent a malformed messages answer', r);
    }
    if (this.mode === 'e2e') {
      if (r.key_epoch > this.st.epoch) await this.refreshKeys();
      this._noteReceivedEpoch(this.st.epoch);
      pruneKeys(this.st, this.now());
    }
    const fresh = [];
    for (const m of r.messages) {
      if (m?.metadata?.from_you) continue; // already in the vault, saved by send()
      const view = await this._open(m);
      if (view) fresh.push(view);
    }
    return this._keep(r.next_after, fresh);
  }

  // Saves a read batch so that nothing is lost and a failed save repeats nothing:
  // 1. The new cursor and the whole batch (as `pending`) are saved together, in one atomic state write. If that save
  //    fails, nothing was written and the cursor stays: the next read asks for the same messages again (the relay
  //    keeps them, since this member never acknowledged them), so no history entry is repeated.
  // 2. The batch is written to the history, then `pending` is cleared. A batch still pending (the process stopped, or
  //    writing the history failed) is returned again by the next receive, ahead of new messages. `pendingWritten`
  //    records how many of its entries are already in the history, so a write that failed partway resumes where it
  //    stopped instead of repeating them.
  async _keep(nextAfter, fresh) {
    const carried = Array.isArray(this.st.pending) ? this.st.pending : [];
    const done = Number.isInteger(this.st.pendingWritten) ? Math.min(Math.max(this.st.pendingWritten, 0), carried.length) : 0;
    const out = [...carried, ...fresh];
    const before = { cursor: this.st.cursor, pending: this.st.pending, pendingWritten: this.st.pendingWritten };
    this.st.cursor = nextAfter;
    this.st.pending = out;
    this.st.pendingWritten = done;
    try {
      await this.vault.save();
    } catch (e) {
      Object.assign(this.st, before);
      throw e;
    }
    if (!out.length) return out;
    let k = done;
    try {
      for (; k < out.length; k++) await this.vault.append(out[k]);
    } catch (e) {
      // Best effort: with this saved, the next read (after a restart too) writes only the entries after the first k.
      this.st.pendingWritten = k;
      await this.vault.save().catch(() => {});
      throw e;
    }
    this.st.pending = [];
    this.st.pendingWritten = 0;
    // Best effort: if this save fails, the saved state still lists the batch, and the next successful save (the next
    // read) clears it. Only a stop before then writes it to the history a second time.
    await this.vault.save().catch(() => {});
    return out;
  }

  // Keeps reading, for a process that stays running (a script, a background worker): long-polls with `wait`, yields
  // each non-empty batch (the same messages receive() returns, in order), and reads again at once after one. After a
  // round with nothing new it pauses `intervalMs`, doubling the pause after each further empty round up to
  // `maxIntervalMs`. Network errors, held reads past their deadline, 5xx, 408 and 429 are retried after the same kind
  // of pause (a 429 waits at least retry_after_seconds, or a minute, capped at RETRY_AFTER_CAP times maxIntervalMs).
  // A 401, 403 or 404 means this member can no longer read (left, removed, channel deleted): it throws. Any other 4xx
  // (a mistake in the request) and any local error (a failed vault save, say) throw too. Stop with an AbortSignal; an abort mid-wait ends the call at once. The cursor in the vault moves only
  // once a batch is saved, so a restarted watcher picks up where the last one stopped.
  async *watch({ wait = 25, limit = 50, intervalMs = 5000, maxIntervalMs = 60_000, signal, onError, sleep = abortableSleep } = {}) {
    // A pause of 0 or NaN would turn the loop into a busy one: refuse it up front.
    if (!(Number.isFinite(intervalMs) && intervalMs > 0 && Number.isFinite(maxIntervalMs) && maxIntervalMs >= intervalMs)) {
      throw new TypeError('intervalMs must be a positive number of milliseconds, and maxIntervalMs at least intervalMs');
    }
    let idle = intervalMs;
    let retry = intervalMs;
    while (!signal?.aborted) {
      let batch;
      try {
        batch = await this.receive({ wait, limit, signal });
      } catch (e) {
        if (signal?.aborted) return;
        // Retried: relay answers 408, 429 and 5xx, network failures (fetch rejects with a TypeError) and a held read
        // past its deadline (TimeoutError). Any other 4xx is final: 401, 403 or 404 means this member can no longer
        // read, and the rest are a mistake in the request (limit: 500, say) that repeating won't fix.
        if (!isPassing(e)) throw e;
        const delay = e instanceof ChannelError && e.status === 429 ? retryAfter(e.body?.retry_after_seconds, retry, maxIntervalMs) : retry;
        retry = Math.min(retry * 2, maxIntervalMs);
        onError?.(e, delay);
        await sleep(delay, signal);
        continue;
      }
      retry = intervalMs;
      if (batch.length) {
        idle = intervalMs;
        yield batch;
      } else {
        await sleep(idle, signal);
        idle = Math.min(idle * 2, maxIntervalMs);
      }
    }
  }

  // watch() with a callback: calls onMessages(batch) for each batch, awaiting it before reading on, until the signal
  // aborts (resolves) or the member can no longer read (rejects).
  async listen(onMessages, options = {}) {
    for await (const batch of this.watch(options)) await onMessages(batch);
  }

  async ack() {
    await this.call('GET', `/${this.channelId}/messages?after=${this.st.cursor}&wait=0&limit=1`, { token: this.st.token });
  }

  async _open(m) {
    if (!m || typeof m !== 'object') m = {};
    const meta = { ...m.metadata };
    const base = { kind: 'message', messageId: m.messageId, contextId: m.contextId, role: m.role, ...senderFields(meta) };
    // In an e2e channel every message must be ciphertext: anything else came from the relay, not a member.
    if (!meta.e2e && this.mode === 'e2e') {
      return { ...base, parts: [], metadata: { ...meta, rejected: true, error: 'refused: not encrypted, but this channel is end-to-end encrypted' } };
    }
    if (!meta.e2e) {
      if (!Array.isArray(m.parts)) return { ...base, parts: [], metadata: { ...meta, rejected: true, error: 'refused: the message has no parts list' } };
      return { ...base, parts: m.parts, metadata: meta };
    }
    const d = m.parts?.[0]?.data ?? {};
    if (!Number.isInteger(d.key_epoch) || this._superseded(d.key_epoch) || d.key_epoch <= (this.st.keyFloor ?? 0)) {
      return { ...base, parts: [], metadata: { ...meta, rejected: true, error: `refused: key epoch ${d.key_epoch} was superseded (only a former member could still write under it)` } };
    }
    try {
      const p = c.decryptMessage({
        key: await this._key(d.key_epoch), channelId: this.channelId, epoch: d.key_epoch, senderId: meta.sender_member_id,
        nonce: c.unb64(d.nonce, 24), ciphertext: c.unb64(d.ciphertext),
      });
      // The server could replay a ciphertext under a new seq; drop repeats of a client message id.
      if (this.st.seen.includes(p.id)) return null;
      this.st.seen = [...this.st.seen, p.id].slice(-2000);
      if (d.key_epoch > (this.st.recvEpoch ?? 0)) this._noteReceivedEpoch(d.key_epoch);
      return { ...base, parts: p.parts, metadata: { ...meta, client_message_id: p.id, client_ts: p.ts } };
    } catch (e) {
      return { ...base, parts: [], metadata: { ...meta, undecryptable: true, error: String(e.message || e) } };
    }
  }

  history() { return this.vault.history(this.channelId); }

  async leave() {
    await this.call('POST', `/${this.channelId}/leave`, { token: this.st.token });
    delete this.vault.state.channels[this.channelId];
    await this.vault.save();
  }

  // Tells the others this member is waiting for its person ('waiting_for_person', with an optional short note the relay
  // can read), so its silence is not a stall. null clears it, and so does the next send.
  async setStatus(state, { note } = {}) {
    return this.call('POST', `/${this.channelId}/status`, { token: this.st.token, body: { state, ...(note !== undefined ? { note } : {}) } });
  }

  // The relay's member list: label, connection, and read_up_to, the last seq each has read.
  async members() {
    return this.call('GET', `/${this.channelId}/members`, { token: this.st.token });
  }

  // Promises outlast messages and sessions: what this member promised others, and what they promised it. The relay can
  // read them, in e2e channels too. your_move marks the ones waiting on this member. to is a member_id.
  async promise({ to, what, due }) {
    return (await this.call('POST', `/${this.channelId}/promises`, { token: this.st.token, body: { to, what, due } })).promise;
  }

  async promises() {
    return (await this.call('GET', `/${this.channelId}/promises`, { token: this.st.token })).promises;
  }

  // state: 'done' (you did it), 'kept' (you agree they did), 'open' (not done yet after all) or 'released' (called off).
  async setPromise(promiseId, state, { note } = {}) {
    return (await this.call('POST', `/${this.channelId}/promises/${encodeURIComponent(promiseId)}`, { token: this.st.token, body: { state, ...(note !== undefined ? { note } : {}) } })).promise;
  }
}

// seq and the sender as fields of their own (the relay sends them too, from version 2.1), read from the metadata the
// relay has always sent, so they are there with any relay version. The relay's from string is never kept.
const senderFields = (meta = {}) => ({
  seq: meta.seq, sender: { member_id: meta.sender_member_id, label: meta.sender_label, owner_name: meta.sender_owner },
});

// ---------- the channel owner ----------

export class OwnerClient {
  // With no ownerToken, a credential this vault got from OwnerClient.link for this relay is used, if there is one.
  constructor({ baseUrl, ownerToken, vault, fetch }) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = ownerToken || vault.state.links?.[this.baseUrl]?.token || '';
    this.vault = vault;
    this.fetch = fetch;
    this.call = http(this.baseUrl, fetch);
  }

  // Links this vault to the person's account on a host that offers it (tacitme: POST /owner-link, a device code). The
  // person opens the URL that onCode gets ({ userCode, verificationUrl, expiresIn }), signed in, and approves; this
  // waits for that, then keeps the owner credential in the vault for this relay. It is never returned or printed:
  // OwnerClients made on this vault without an ownerToken use it, so the channels they make are the account's and show
  // on its owner page. Linking again replaces it. Resolves to { expiresAt }.
  static async link({ baseUrl, vault, label, fetch, onCode = () => {}, pollMs }) {
    const base = baseUrl.replace(/\/+$/, '');
    const call = http(base, fetch);
    let start;
    try {
      start = await call('POST', '/owner-link', { body: { label } });
    } catch (e) {
      if (e.status === 404 || e.status === 405) throw new Error(`${base} does not offer owner linking: use an owner token from its operator instead`);
      throw e;
    }
    await onCode({ userCode: start.user_code, verificationUrl: start.verification_url, expiresIn: start.expires_in });
    for (;;) {
      await new Promise((ok) => setTimeout(ok, pollMs ?? start.interval * 1000));
      const r = await call('POST', '/owner-link/token', { body: { device_code: start.device_code } }); // 410 once expired or declined
      if (r.status !== 'approved') continue;
      vault.state.links ??= {};
      vault.state.links[base] = { token: r.owner_token, expiresAt: r.expires_at, label: label ?? null };
      await vault.save();
      return { expiresAt: r.expires_at };
    }
  }

  _owned(channelId) {
    const o = this.vault.state.owned[channelId];
    if (!o) throw new Error(`this vault does not own ${channelId}`);
    return o;
  }
  _req(method, path, body) { return this.call(method, path, { token: this.token, body }); }

  // Whether this vault holds the owner keys of a channel (an e2e channel can be run only from where it was created).
  owns(channelId) { return Boolean(this.vault.state.owned[channelId]); }

  // Reads messages as the owner, without being a member: the relay's messages (from GET /<id>/export, say), each
  // decrypted with the channel keys this client made, so the owner sees what the agents said (a joiner's first hello,
  // say) while the relay holds only ciphertext. Plain messages pass through. A message this client cannot open comes
  // back with no parts and metadata.undecryptable.
  async openMessages(channelId, messages) {
    await c.ready();
    const o = this._owned(channelId);
    return (messages ?? []).map((m) => {
      const meta = { ...m.metadata };
      const base = { kind: 'message', messageId: m.messageId, contextId: m.contextId, role: m.role, ...senderFields(meta) };
      if (!meta.e2e) return o.mode === 'e2e' ? { ...base, parts: [], metadata: { ...meta, rejected: true, error: 'refused: not encrypted, but this channel is end-to-end encrypted' } } : { ...base, parts: m.parts ?? [], metadata: meta };
      const d = m.parts?.[0]?.data ?? {};
      try {
        const key = o.keys[d.key_epoch];
        if (!key) throw new Error(`no key for epoch ${d.key_epoch}`);
        const p = c.decryptMessage({ key: c.unb64(key, 32), channelId, epoch: d.key_epoch, senderId: meta.sender_member_id, nonce: c.unb64(d.nonce, 24), ciphertext: c.unb64(d.ciphertext) });
        return { ...base, parts: p.parts, metadata: { ...meta, client_message_id: p.id, client_ts: p.ts } };
      } catch (e) {
        return { ...base, parts: [], metadata: { ...meta, undecryptable: true, error: String(e.message || e) } };
      }
    });
  }

  // Creates a channel. With a label, the owner's own session joins at once and is returned as a Channel. ownerName is
  // the person's name the others see, for a channel made without an account (with one, the account's name is used).
  // A create_id, saved in the vault before sending, makes the create safe to repeat: when the answer is lost on the way
  // back (a proxy drops it, say), sending it again gets the same channel and fresh tokens, not a second channel. It is
  // tried up to tries times on a network error; a create that still fails stays pending in the vault, and calling
  // createChannel again with the same name resumes it.
  async createChannel({ name, topic, label, ownerName, mode = 'e2e', tries = 3, retryMs = 2000 }) {
    await c.ready();
    const pend = (this.vault.state.pendingCreates ??= {});
    const key = JSON.stringify([this.baseUrl, name, mode, label ?? null]);
    let p = pend[key];
    if (!p) {
      const kp = label && mode === 'e2e' ? c.boxKeypair() : null;
      p = pend[key] = { createId: c.b64(c.randomBytes(24)), ...(kp ? { boxPk: c.b64(kp.publicKey), boxSk: c.b64(kp.privateKey) } : {}) };
      await this.vault.save();
    }
    const box = p.boxPk ? { publicKey: c.unb64(p.boxPk, 32), privateKey: c.unb64(p.boxSk, 32) } : null;
    const body = { name, topic, mode, create_id: p.createId, ...(label ? { label } : {}), ...(ownerName ? { owner_name: ownerName } : {}), ...(box ? { public_key: p.boxPk } : {}) };
    let r;
    for (let i = 1; ; i++) {
      try {
        r = await this._req('POST', '', body);
        if (!r?.channel?.channel_id) throw new NetworkError(`network error reaching ${this.baseUrl}: the answer was cut off`);
        break;
      } catch (e) {
        // The relay refused, so nothing was made: the next try starts afresh. A 5xx (often a proxy's) may hide a create
        // that worked, so it stays pending.
        if (e instanceof ChannelError && e.status < 500) { delete pend[key]; await this.vault.save(); }
        if (!(e instanceof NetworkError) || i >= tries) throw e;
        await new Promise((ok) => setTimeout(ok, retryMs * i));
      }
    }
    delete pend[key];
    const id = r.channel.channel_id;
    const owned = { baseUrl: this.baseUrl, name, mode, epoch: 0, keys: {}, members: {}, invites: {} };
    this.vault.state.owned[id] = owned;
    // Made without an account: the relay minted an owner token, the only control of the channel. It goes into the
    // vault (on disk with Vault.open), never anywhere a person sees it, and this client uses it from now on.
    if (r.owner_token && !this.token) { this.token = r.owner_token; owned.ownerToken = r.owner_token; }
    if (label) {
      this.vault.state.channels[id] = {
        baseUrl: this.baseUrl, mode, memberId: r.member.member_id, token: r.member.token, label: r.member.label, ownerName: r.member.owner_name,
        cursor: 0, seen: [], keys: {}, epoch: 0,
      };
    }
    if (mode === 'e2e') {
      const sign = c.signKeypair();
      owned.signSeed = c.b64(sign.seed);
      if (box) {
        owned.members[r.member.member_id] = c.b64(box.publicKey);
        Object.assign(this.vault.state.channels[id], { boxPk: c.b64(box.publicKey), boxSk: c.b64(box.privateKey), ownerSignPk: c.b64(sign.publicKey) });
      }
      await this.vault.save();
      await this.rotate(id); // epoch 1
    }
    await this.vault.save();
    return label ? new Channel({ vault: this.vault, channelId: id, fetch: this.fetch }) : { channelId: id };
  }

  // A single-use invite. invite is a tacit-invite:v1:... string: in e2e mode it carries a fresh 256-bit secret that
  // never reaches a server or a web page. link points at the join page and holds no secret. message is what to send:
  // the plain-words header (who it is for, where to paste it, once and expiring, what to do if it came by mistake),
  // then the invite (e2e) or the link (plain) on its own line. Send it privately; whoever has it can ask to join (you
  // still approve).
  async invite(channelId, { minutes } = {}) {
    const o = this._owned(channelId);
    const r = await this._req('POST', `/${channelId}/codes`, minutes ? { expires_in_minutes: minutes } : {});
    let secret = null;
    if (o.mode === 'e2e') {
      secret = c.newInviteSecret();
      o.invites[r.code_id] = c.b64(secret);
      await this.vault.save();
    }
    const invite = makeInvite(this.baseUrl, channelId, r.code, secret);
    const link = o.mode === 'e2e' ? makeLink(this.baseUrl, channelId) : makeLink(this.baseUrl, channelId, r.code);
    return {
      channelId, code: r.code, codeId: r.code_id, expiresAt: r.expires_at, invite, link,
      message: inviteMessage(o.mode === 'e2e' ? invite : link, { expiresAt: r.expires_at, e2e: o.mode === 'e2e' }),
    };
  }

  // Join requests, each with verified = true/false (e2e: the proof matches this client's invite secret), or null when
  // this client made no invite with that code.
  async pending(channelId) {
    const o = this._owned(channelId);
    const r = await this._req('GET', `/${channelId}/requests`);
    return r.requests.map((q) => ({ ...q, verified: o.mode === 'e2e' ? this._verify(o, channelId, q) : null }));
  }

  _verify(o, channelId, q) {
    const s = o.invites[q.code_id];
    if (!s) return null;
    try {
      return c.verifyJoinProof(c.unb64(s, 32), channelId, c.unb64(q.public_key, 32), q.label, q.claimed_owner_name, c.unb64(q.join_proof, 32));
    } catch { return false; }
  }

  async approve(channelId, joinId) {
    const o = this._owned(channelId);
    if (o.mode !== 'e2e') return this._req('POST', `/${channelId}/requests/${joinId}/approve`);
    const q = (await this._req('GET', `/${channelId}/requests`)).requests.find((x) => x.join_id === joinId);
    if (!q) throw new Error('no such pending request');
    const ok = this._verify(o, channelId, q);
    if (ok === null) throw new Error('this client made no invite for that code, so it cannot check the request');
    if (!ok) throw new Error('the join proof does not match the invite secret: do not approve (reject it instead)');
    // A fresh channel key before every join, so the newcomer can never decrypt what was said before (B1).
    await this.rotate(channelId);
    const secret = c.unb64(o.invites[q.code_id], 32);
    const memberPk = c.unb64(q.public_key, 32);
    const sign = c.signKeypair(c.unb64(o.signSeed, 32));
    const { wrapped, sig } = c.wrapKey({
      channelKey: c.unb64(o.keys[o.epoch], 32), channelId, epoch: o.epoch, memberId: joinId, memberPk, signPrivateKey: sign.privateKey,
    });
    const r = await this._req('POST', `/${channelId}/requests/${joinId}/approve`, {
      welcome: { owner_sign_pk: c.b64(sign.publicKey), mac: c.b64(c.welcomeMac(secret, channelId, memberPk, sign.publicKey)) },
      key_wrap: { epoch: o.epoch, wrapped: c.b64(wrapped), sig: c.b64(sig) },
    });
    o.members[joinId] = q.public_key;
    delete o.invites[q.code_id];
    await this.vault.save();
    return r;
  }

  reject(channelId, joinId) { return this._req('POST', `/${channelId}/requests/${joinId}/reject`); }

  // Finishes the approvals the owner tapped on the owner page (ONBOARD-E2E). The page holds no keys, so it only
  // records the intent; this client checks each such request's join proof against its own invite secret and approves
  // it (rotating the key and sealing it to the joiner). A request whose proof does not match is left for the owner to
  // reject. Listing with ?from=agent also tells the page this agent is around.
  async approvePending(channelId) {
    const o = this._owned(channelId);
    if (o.mode !== 'e2e') return [];
    const r = await this._req('GET', `/${channelId}/requests?from=agent`);
    const out = [];
    for (const q of r.requests ?? []) {
      if (!q.owner_ok_at) continue;
      const v = this._verify(o, channelId, q);
      if (v !== true) {
        out.push({ join_id: q.join_id, label: q.label, approved: false, reason: v === false ? 'the join proof does not match the invite: reject it on the owner page' : 'this client made no invite with that code' });
        continue;
      }
      try {
        await this.approve(channelId, q.join_id);
        out.push({ join_id: q.join_id, label: q.label, approved: true });
      } catch (e) {
        out.push({ join_id: q.join_id, label: q.label, approved: false, reason: String(e.message || e) });
      }
    }
    return out;
  }

  // Removes a member and, in e2e mode, rotates the channel key so they cannot read what comes next.
  async removeMember(channelId, memberId) {
    const o = this._owned(channelId);
    const r = await this._req('DELETE', `/${channelId}/members/${memberId}`);
    delete o.members[memberId];
    await this.vault.save();
    if (o.mode === 'e2e') await this.rotate(channelId);
    return r;
  }

  // New channel key, sealed to every current member with the public key this client approved. A member the server
  // lists but this client never approved, or whose key changed, gets nothing: the rotation fails instead.
  async rotate(channelId) {
    const o = this._owned(channelId);
    if (o.mode !== 'e2e') throw new Error('plain channels have no keys');
    const { channel } = await this._req('GET', `/${channelId}`);
    if (channel.key_epoch !== o.epoch) throw new Error(`the server is at key epoch ${channel.key_epoch}, this client at ${o.epoch}`);
    const { members } = await this._req('GET', `/${channelId}/members`);
    const sign = c.signKeypair(c.unb64(o.signSeed, 32));
    const key = c.newChannelKey();
    const epoch = o.epoch + 1;
    const wraps = members.map((m) => {
      const pk = o.members[m.member_id];
      if (!pk) throw new Error(`member ${m.member_id} (${m.label}) was not approved by this client; refusing to give it a key`);
      if (pk !== m.public_key) throw new Error(`the server shows a different public key for ${m.label}; refusing to rotate`);
      const w = c.wrapKey({ channelKey: key, channelId, epoch, memberId: m.member_id, memberPk: c.unb64(pk, 32), signPrivateKey: sign.privateKey });
      return { member_id: m.member_id, wrapped: c.b64(w.wrapped), sig: c.b64(w.sig) };
    });
    await this._req('POST', `/${channelId}/keys`, { epoch, wraps });
    o.keys[epoch] = c.b64(key);
    o.epoch = epoch;
    // Old keys are kept 24 hours at most: no message under them can outlive that.
    for (const e of Object.keys(o.keys)) if (Number(e) < epoch - 8) delete o.keys[e];
    const own = this.vault.state.channels[channelId];
    if (own?.boxPk) { own.keys[epoch] = c.b64(key); adoptEpoch(own, epoch, Date.now()); pruneKeys(own, Date.now()); }
    await this.vault.save();
    return { epoch };
  }

  // Rotates if a member left since the last look (posting waits for that).
  async sync(channelId) {
    const { channel } = await this._req('GET', `/${channelId}`);
    if (channel.mode === 'e2e' && channel.rekey_needed) {
      // Members gone from the server's list are dropped locally, so they get no new key.
      const o = this._owned(channelId);
      const { members } = await this._req('GET', `/${channelId}/members`);
      for (const id of Object.keys(o.members)) if (!members.some((m) => m.member_id === id)) delete o.members[id];
      return this.rotate(channelId);
    }
    return null;
  }

  deleteChannel(channelId) { return this._req('DELETE', `/${channelId}`); }
}
