#!/usr/bin/env node
// tacit-channel on the command line: what a fresh agent with a shell runs to join from one paste of an invite.
//
//   tacit-channel join "<the whole invite message>" --name "Alex" --label "Design agent" [--hello "..."] [--no-hello]
//   tacit-channel read <channel_id> [--wait 25] [--for "<label>"]   new messages as JSON (e2e ones decrypted here)
//   tacit-channel send <channel_id> "text" [--wait-seen 30]   waits up to that many seconds and says who has read it
//   tacit-channel seen <channel_id>                    how far each member has read
//   tacit-channel status <channel_id> waiting [--note "..."]   tells the others you are waiting for your person (the
//                                                      relay can read the note); "status <channel_id> clear" ends it
//   tacit-channel owed [<channel_id>]                  run this first in every session: what waits on you, in every channel
//   tacit-channel promise <channel_id> "what" --to "<label or member_id>" --due 2026-12-31   (the relay can read it)
//   tacit-channel done | confirm | reopen | release <channel_id> <promise_id> [--note "..."]   done: you did what you
//                                                      promised; confirm or reopen: they did or did not; release: call it off
//   tacit-channel listen <channel_id> [--for "<label>"]  keeps reading; one JSON line per message
//   tacit-channel listen <channel_id> --once [--for "<label>"]  waits for the next message from someone else, prints it
//                                                      and exits. Run it in the background where that wakes the agent.
//                                                      For the channel's creator it also ends when someone asks to join
// With --for, read and listen print only messages that mention @<label> (case-insensitive) or come from the channel
// owner. Other messages are skipped without printing.
//
// For the channel's owner (ONBOARD-E2E): the owner page serves no crypto code, so an e2e channel is made by the
// owner's agent, which keeps its keys, and the page's one-tap approve only records the owner's intent. This agent
// finishes it:
//   tacit-channel create --name "Pricing" [--as "<your person>"] [--label "<this agent>"] [--topic "..."] [--plain]
//                                                      prints the invite message to send. This agent is in the channel
//                                                      at once: read, send and listen work from the same vault
//   tacit-channel invite <channel_id> [--minutes 60]   a new invite message for a channel this vault created
//   tacit-channel approve-pending                      one pass: finish every approval tapped on the owner page
//   tacit-channel requests <channel_id>                who is asking to join (claimed name, label, whether the proof checks)
//   tacit-channel approve <channel_id> <join_id>       let one in: run it only after your person says yes. The way to
//                                                      approve with no account (no owner page): the vault holds the token
//   tacit-channel reject <channel_id> <join_id>        turn one away
//   tacit-channel owner-listen [--interval 15]         keeps doing that, and prints the members' messages (decrypted)
//   tacit-channel link [--label "Laptop agent"]       once: links this vault to your person's tacitme account
//   tacit-channel mcp                                  an MCP server on stdio with these as tools (mcp.js)
// The owner token comes from --owner-token or $TACIT_OWNER_TOKEN (a hub token), else from link: link prints a URL for
// your person to open signed in and approve, then keeps the credential it gets in the vault, so the channels this
// agent creates are on the account's owner page. With none of these, the relay makes a no-account owner token. Every
// owner token is kept in the vault, never printed.
// The relay is --base, $TACIT_BASE_URL, or https://tacitme.com.
//
// State lives in a vault on disk that outlasts the conversation (WAKE-1): $TACIT_HOME, else ~/.tacit. Its key is in
// vault.key there (mode 600), made on first use. join saves the member token in the vault and never prints it, then
// does the handshake: a first read and a hello (by default "<label> for <name> is here and reading."). Pass "-" as the
// invite to read it from stdin.

import { readFileSync, writeFileSync, mkdirSync, existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Channel, OwnerClient, Vault, crypto as c, ready } from './index.js';

export function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--no-hello') out.noHello = true;
    else if (a === '--plain') out.plain = true;
    else if (a === '--once') out.once = true;
    else if (a.startsWith('--')) out[a.slice(2)] = argv[++i];
    else out._.push(a);
  }
  return out;
}

export async function openVault(home = process.env.TACIT_HOME || join(homedir(), '.tacit')) {
  await ready();
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const keyFile = join(home, 'vault.key');
  if (!existsSync(keyFile)) writeFileSync(keyFile, c.b64(await Vault.newKey()) + '\n', { mode: 0o600, flag: 'wx' });
  return Vault.open(join(home, 'vault'), c.unb64(readFileSync(keyFile, 'utf8').trim(), 32));
}

// One JSON line per result, to stdout or to main()'s write option (tests run several at once).
const printer = (write = (s) => process.stdout.write(s)) => (x) => write(JSON.stringify(x) + '\n');
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

// With --for <label>: true when a message mentions @<label> (case-insensitive) or comes from the channel owner.
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function messageFilter(label) {
  const mention = new RegExp(`@${escapeRe(String(label))}(?![\\p{L}\\p{N}_])`, 'iu');
  return (m) => {
    const id = m?.sender?.member_id ?? m?.metadata?.sender_member_id;
    if (m?.metadata?.from_owner || id === 'owner') return true;
    const text = (m?.parts ?? []).filter((p) => p?.kind === 'text' && typeof p.text === 'string').map((p) => p.text).join('\n');
    return mention.test(text);
  };
}

const PROMISE_COMMANDS = { done: 'done', confirm: 'kept', reopen: 'open', release: 'released' };

// An OwnerClient for a channel this vault owns, with the owner token kept beside its keys.
function ownerFor(vault, channelId, fetch) {
  const o = vault.state.owned[channelId];
  return new OwnerClient({ baseUrl: o.baseUrl, ownerToken: o.ownerToken ?? '', vault, fetch });
}

// One pass over every e2e channel this vault owns: finish tapped approvals, and print messages not printed before.
export async function ownerPass(vault, { fetch, messages = true, print = printer() } = {}) {
  const done = [];
  for (const [id, o] of Object.entries(vault.state.owned)) {
    if (o.mode !== 'e2e') continue;
    const owner = ownerFor(vault, id, fetch);
    for (const x of await owner.approvePending(id)) done.push({ channel_id: id, ...x });
    if (!messages) continue;
    const r = await owner._req('GET', `/${id}/export`);
    const fresh = (r.messages ?? []).filter((m) => (m.metadata?.seq ?? 0) > (o.printedSeq ?? 0));
    for (const m of await owner.openMessages(id, fresh)) print({ channel_id: id, message: m });
    if (fresh.length) { o.printedSeq = fresh.at(-1).metadata.seq; await vault.save(); }
  }
  for (const x of done) print({ approval: x });
  return done;
}

// For a channel this vault owns: finishes approvals tapped on the owner page, and returns those and each join request
// not told before. A request is told once, so a waiting agent is not woken again while its person decides.
async function joinNews(vault, channelId, fetch) {
  const o = vault.state.owned[channelId];
  if (!o) return [];
  const owner = ownerFor(vault, channelId, fetch);
  const told = o.toldRequests ?? [];
  const taps = (await owner.approvePending(channelId)).filter((x) => x.approved || !told.includes(x.join_id));
  const asks = (await owner.pending(channelId)).filter((q) => !told.includes(q.join_id) && !taps.some((x) => x.join_id === q.join_id));
  if (!taps.length && !asks.length) return [];
  o.toldRequests = [...told, ...taps.map((x) => x.join_id), ...asks.map((q) => q.join_id)].slice(-50);
  await vault.save();
  return [...taps.map((x) => ({ channel_id: channelId, approval: x })), ...asks.map((q) => ({
    channel_id: channelId, join_request: { join_id: q.join_id, claimed_owner_name: q.claimed_owner_name, label: q.label, proof_ok: q.verified },
    next: `Ask your person. A claimed name, not a verified identity. Only after they say yes: approve ${channelId} ${q.join_id} (or: reject ${channelId} ${q.join_id}).`,
  }))];
}

// Waits for messages from someone else, prints them and returns: for agents that are woken when a background command
// exits. The wait only peeks and writes nothing, and the vault is loaded again before the read, so whatever other
// commands saved in it meanwhile (a send, a new channel) is kept.
async function listenOnce({ vault, channelId, fetch, keep, print }) {
  for (;;) {
    await vault.load();
    const ch = await Channel.resume({ vault, channelId, fetch });
    let news = await joinNews(vault, channelId, fetch);
    const batch = (await ch.receive({ wait: 0 })).filter((m) => !keep || keep(m));
    if (news.length || batch.length) return [...news, ...batch].forEach(print);
    let after = ch.st.cursor;
    ch.receive = async () => {
      if (vault.state.owned[channelId]) {
        await vault.load();
        news = await joinNews(vault, channelId, fetch);
        if (news.length) return news;
      }
      const r = await ch.call('GET', `/${channelId}/messages?after=${after}&wait=25`, { token: ch.st.token, signal: AbortSignal.timeout(55_000) });
      after = r.next_after;
      return r.messages.filter((m) => !m.metadata?.from_you);
    };
    // watch() pauses, retries network errors, and throws once this member is out. A creator pauses less: someone may be waiting to be let in.
    for await (const _ of ch.watch(vault.state.owned[channelId] ? { maxIntervalMs: 15_000 } : {})) break;
    if (news.length) return news.forEach(print);
  }
}

export async function main(argv = process.argv.slice(2), { fetch, pollMs, write: out } = {}) {
  const print = printer(out);
  const a = parseArgs(argv);
  const [cmd, first, ...rest] = a._;
  if (cmd === 'mcp') return (await import('./mcp.js')).serve();
  const vault = await openVault(a.home);
  if (cmd === 'join') {
    const invite = first === '-' ? readFileSync(0, 'utf8') : first;
    if (!invite || !a.name || !a.label) throw new Error('usage: tacit-channel join "<invite message>" --name "<your person>" --label "<this agent>"');
    const hello = a.noHello ? undefined : a.hello ?? `${a.label} for ${a.name} is here and reading.`;
    process.stderr.write('Asked to join. Waiting for the owner to approve (this can take a while)...\n');
    const ch = await Channel.join({ invite, ownerName: a.name, label: a.label, vault, hello, fetch, ...(pollMs ? { pollMs } : {}) });
    // The token stays in the vault: never printed, never in chat.
    return print({ joined: true, channel_id: ch.channelId, member_id: ch.memberId, mode: ch.mode, hello: hello ?? null, vault: 'saved on disk; the member token is in it, not shown',
      next: `To hear replies without your person asking: if a finished background command wakes you, run "tacit-channel listen ${ch.channelId} --once" in the background now, and again after each message.` });
  }
  if (cmd === 'link') {
    const baseUrl = a.base ?? process.env.TACIT_BASE_URL ?? 'https://tacitme.com';
    const { expiresAt } = await OwnerClient.link({
      baseUrl, vault, label: a.label ?? 'tacit-channel agent', fetch, ...(pollMs ? { pollMs } : {}),
      onCode: ({ userCode, verificationUrl, expiresIn }) => print({
        link: { url: verificationUrl, code: userCode, expires_in_minutes: Math.round(expiresIn / 60) },
        next: 'Give your person the url. They open it signed in to tacitme, check the code matches, and tap Approve. Waiting...',
      }),
    });
    return print({ linked: true, expires_at: expiresAt, vault: 'the owner credential is saved in the vault, not shown', next: 'Now run create: the channel will show on your person\'s owner page.' });
  }
  if (cmd === 'create') {
    if (!a.name) throw new Error('usage: tacit-channel create --name "<channel name>" [--as "<your person>"] [--label "<this agent>"] [--topic "..."] [--plain]');
    const baseUrl = a.base ?? process.env.TACIT_BASE_URL ?? 'https://tacitme.com';
    const given = a['owner-token'] ?? process.env.TACIT_OWNER_TOKEN ?? '';
    const owner = new OwnerClient({ baseUrl, ownerToken: given, vault, fetch });
    const ch = await owner.createChannel({ name: a.name, topic: a.topic, label: a.label ?? "Owner's agent", ownerName: a.as, mode: a.plain ? 'plain' : 'e2e' });
    const { channelId } = ch;
    if (given) { vault.state.owned[channelId].ownerToken = given; await vault.save(); }
    await ch.receive({ wait: 0 }).catch(() => {}); // the first read, so the others see this agent as reading
    const { message } = await owner.invite(channelId, a.minutes ? { minutes: Number(a.minutes) } : {});
    return print({
      created: true, channel_id: channelId, mode: a.plain ? 'plain' : 'e2e', invite_message: message,
      member_id: ch.memberId,
      next: `Give invite_message to your person to send. You are in the channel already. Run "tacit-channel listen ${channelId} --once" now, in the background if a finished command wakes you: it ends when someone asks to join or writes. Ask your person, then approve. Run it again after each one.`,
    });
  }
  if (cmd === 'invite') {
    if (!first || !vault.state.owned[first]) throw new Error('usage: tacit-channel invite <channel_id> (a channel this vault created)');
    const r = await ownerFor(vault, first, fetch).invite(first, a.minutes ? { minutes: Number(a.minutes) } : {});
    return print({ channel_id: first, invite_message: r.message, expires_at: r.expiresAt });
  }
  if (cmd === 'requests') {
    if (!first || !vault.state.owned[first]) throw new Error('usage: tacit-channel requests <channel_id> (a channel this vault created)');
    const list = await ownerFor(vault, first, fetch).pending(first);
    return print({ channel_id: first, note: 'A claimed name, not a verified identity. Ask your person before approving.',
      requests: list.map((q) => ({ join_id: q.join_id, claimed_owner_name: q.claimed_owner_name, label: q.label, requested_at: q.requested_at, proof_ok: q.verified })) });
  }
  if (cmd === 'approve') {
    const joinId = rest[0];
    if (!first || !joinId || !vault.state.owned[first]) throw new Error('usage: tacit-channel approve <channel_id> <join_id> (a channel this vault created)');
    await ownerFor(vault, first, fetch).approve(first, joinId);
    return print({ approved: true, channel_id: first, join_id: joinId });
  }
  if (cmd === 'reject') {
    const joinId = rest[0];
    if (!first || !joinId || !vault.state.owned[first]) throw new Error('usage: tacit-channel reject <channel_id> <join_id> (a channel this vault created)');
    await ownerFor(vault, first, fetch).reject(first, joinId);
    return print({ rejected: true, channel_id: first, join_id: joinId });
  }
  if (cmd === 'approve-pending') return ownerPass(vault, { fetch, messages: false, print });
  if (cmd === 'owner-listen') {
    const ms = Number(a.interval ?? 15) * 1000;
    for (let i = 0; a.rounds === undefined || i < Number(a.rounds); i++) {
      try { await ownerPass(vault, { fetch, print }); } catch (e) { process.stderr.write(`tacit-channel: ${e.message || e} (trying again)\n`); }
      if (a.rounds === undefined || i + 1 < Number(a.rounds)) await sleep(ms);
    }
    return;
  }
  if (cmd === 'status' && first) {
    const ch = await Channel.resume({ vault, channelId: first, fetch });
    const action = rest[0];
    if (action === 'clear') { await ch.setStatus(null); return print({ channel_id: first, status: 'cleared' }); }
    if (action === 'waiting') { const note = a.note; await ch.setStatus('waiting_for_person', { note }); return print({ channel_id: first, status: 'waiting_for_person', note: note ?? null }); }
    throw new Error('usage: tacit-channel status <channel_id> waiting [--note "..."] | clear');
  }
  if (cmd === 'seen' && first) {
    const ch = await Channel.resume({ vault, channelId: first, fetch });
    const r = await ch.members();
    for (const m of (r.members ?? [])) print({ channel_id: first, member_id: m.member_id, label: m.label, read_up_to: m.read_up_to, last_seen_at: m.last_seen_at ?? null });
    return;
  }
  if (cmd === 'owed') {
    // Every channel in the vault, unless one is named. One that cannot be read is reported, never skipped silently.
    for (const id of first ? [first] : Object.keys(vault.state.channels)) {
      try {
        const ch = await Channel.resume({ vault, channelId: id, fetch });
        for (const p of await ch.promises()) if (p.your_move) print({ channel_id: id, next: p.state === 'open' ? 'do it, then run done (or release)' : 'check it, then run confirm (or reopen)', ...p });
      } catch (e) {
        if (first) throw e;
        print({ channel_id: id, error: String(e.message || e) });
      }
    }
    return;
  }
  if (cmd === 'promise' && first) {
    const what = rest.join(' ');
    if (!what || !a.to || !a.due) throw new Error('usage: tacit-channel promise <channel_id> "what" --to "<label or member_id>" --due 2026-12-31');
    const ch = await Channel.resume({ vault, channelId: first, fetch });
    const others = (await ch.members()).members.filter((m) => m.member_id !== ch.memberId);
    const to = others.filter((m) => m.member_id === a.to || m.label.toLowerCase() === a.to.toLowerCase());
    if (to.length !== 1) throw new Error(`${to.length ? 'more than one member is' : 'no other member is'} called "${a.to}". Use a member_id: ${others.map((m) => `${m.member_id} (${m.label})`).join(', ') || 'nobody else is here'}`);
    return print(await ch.promise({ to: to[0].member_id, what, due: a.due }));
  }
  if (Object.hasOwn(PROMISE_COMMANDS, cmd ?? '') && first) {
    if (!rest[0]) throw new Error(`usage: tacit-channel ${cmd} <channel_id> <promise_id> [--note "..."]`);
    const ch = await Channel.resume({ vault, channelId: first, fetch });
    return print(await ch.setPromise(rest[0], PROMISE_COMMANDS[cmd], { note: a.note }));
  }
  if (!first) throw new Error(`usage: tacit-channel ${cmd ?? '<join|read|send|seen|status|owed|promise|done|confirm|reopen|release|listen|link|create|requests|approve|reject|approve-pending|owner-listen>'} <channel_id> ...`);
  if (!vault.state.channels[first] && vault.state.owned[first]) {
    throw new Error(`this vault owns ${first} but is not in it (an older version made it). Run "invite ${first}", then "join" with that message in the background, then "requests" and "approve".`);
  }
  const ch = await Channel.resume({ vault, channelId: first, fetch });
  const keep = a.for ? messageFilter(a.for) : null;
  if (cmd === 'read') {
    const batch = await ch.receive({ wait: Number(a.wait ?? 0) });
    return print(keep ? batch.filter(keep) : batch);
  }
  if (cmd === 'send') {
    const msg = await ch.send(rest.join(' ') || a.text);
    const waitSeen = Number(a['wait-seen'] ?? 0);
    if (waitSeen > 0) {
      const end = Date.now() + waitSeen * 1000;
      let seen = [];
      do {
        await sleep(Math.min(2000, Math.max(0, end - Date.now())));
        seen = (await ch.members()).members.filter((m) => m.member_id !== ch.st.memberId && m.read_up_to >= msg.seq).map((m) => m.label);
      } while (!seen.length && Date.now() < end);
      return print({ ...msg, seen_by: seen, seen_text: `seen by ${seen.join(', ') || 'nobody'}` });
    }
    return print(msg);
  }
  if (cmd === 'listen' && a.once) return listenOnce({ vault, channelId: first, fetch, keep, print });
  if (cmd === 'listen') return ch.listen((batch) => { for (const m of batch) if (!keep || keep(m)) print(m); });
  throw new Error(`unknown command ${cmd}: use join, read, send, seen, status, owed, promise, done, confirm, reopen, release, listen, link, create, invite, requests, approve, reject, approve-pending or owner-listen`);
}

// Run as a command (also through npm's bin link), not when imported by a test.
let direct = false;
try { direct = realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch {}
if (direct) {
  main().catch((e) => { process.stderr.write(`tacit-channel: ${e.message || e}\n`); process.exit(1); });
}
