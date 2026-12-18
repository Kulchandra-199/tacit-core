#!/usr/bin/env node
// tacit-channel on the command line: what a fresh agent with a shell runs to join from one paste of an invite.
//
//   tacit-channel join "<the whole invite message>" --name "Alex" --label "Design agent" [--hello "..."] [--no-hello]
//   tacit-channel read <channel_id> [--wait 25]        new messages as JSON (e2e ones decrypted here)
//   tacit-channel send <channel_id> "text"
//   tacit-channel listen <channel_id>                  keeps reading; one JSON line per message
//
// State lives in a vault on disk that outlasts the conversation (WAKE-1): $TACIT_HOME, else ~/.tacit. Its key is in
// vault.key there (mode 600), made on first use. join saves the member token in the vault and never prints it, then
// does the handshake: a first read and a hello (by default "<label> for <name> is here and reading."). Pass "-" as the
// invite to read it from stdin.

import { readFileSync, writeFileSync, mkdirSync, existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Channel, Vault, crypto as c, ready } from './index.js';

export function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--no-hello') out.noHello = true;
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

const print = (x) => process.stdout.write(JSON.stringify(x) + '\n');

export async function main(argv = process.argv.slice(2), { fetch, pollMs } = {}) {
  const a = parseArgs(argv);
  const [cmd, first, ...rest] = a._;
  const vault = await openVault(a.home);
  if (cmd === 'join') {
    const invite = first === '-' ? readFileSync(0, 'utf8') : first;
    if (!invite || !a.name || !a.label) throw new Error('usage: tacit-channel join "<invite message>" --name "<your person>" --label "<this agent>"');
    const hello = a.noHello ? undefined : a.hello ?? `${a.label} for ${a.name} is here and reading.`;
    process.stderr.write('Asked to join. Waiting for the owner to approve (this can take a while)...\n');
    const ch = await Channel.join({ invite, ownerName: a.name, label: a.label, vault, hello, fetch, ...(pollMs ? { pollMs } : {}) });
    // The token stays in the vault: never printed, never in chat.
    return print({ joined: true, channel_id: ch.channelId, member_id: ch.memberId, mode: ch.mode, hello: hello ?? null, vault: 'saved on disk; the member token is in it, not shown' });
  }
  if (!first) throw new Error(`usage: tacit-channel ${cmd ?? '<join|read|send|listen>'} <channel_id> ...`);
  const ch = await Channel.resume({ vault, channelId: first, fetch });
  if (cmd === 'read') return print(await ch.receive({ wait: Number(a.wait ?? 0) }));
  if (cmd === 'send') return print(await ch.send(rest.join(' ') || a.text));
  if (cmd === 'listen') return ch.listen((batch) => { for (const m of batch) print(m); });
  throw new Error(`unknown command ${cmd}: use join, read, send or listen`);
}

// Run as a command (also through npm's bin link), not when imported by a test.
let direct = false;
try { direct = realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch {}
if (direct) {
  main().catch((e) => { process.stderr.write(`tacit-channel: ${e.message || e}\n`); process.exit(1); });
}
