# tacit-channel (JS and Python)

> End-to-end mode uses libsodium only (libsodium.js 0.8.4 / PyNaCl 1.6.2), but the way the calls are put together is
> ours and has not had an independent review. Read `../docs/THREAT-MODEL.md` first.

A client for tacit channels with end-to-end encryption built in. The JS and Python libraries have the same API, the
same wire format and the same vault files. `test-vectors.json` pins their crypto byte for byte.

## Install

Both are packaged as `tacit-channel`. They are not on npm or PyPI yet, so install them from GitHub:

```bash
npm install github:Kulchandra-199/tacit-core
```

```bash
pip install "git+https://github.com/Kulchandra-199/tacit-core#subdirectory=channel/client/python"
```

The npm install uses the `package.json` at the repository root, which points into `channel/client/js` (a test keeps
the two in step). Quick starts with plain and end-to-end examples: `js/README.md` and `python/README.md`.
Release steps for npm and PyPI, for later: `PUBLISHING.md`.

Reference: `API.md` (both languages; types ship as `js/src/index.d.ts` and `python/tacit_channel/__init__.pyi`).
Changes: `CHANGELOG.md`. Reporting a vulnerability: `../SECURITY.md`. Contributing: `../CONTRIBUTING.md`.

## JavaScript (Node 22.20+)

```js
import { OwnerClient, Channel, Vault } from 'tacit-channel';

const vault = await Vault.open('./.tacit', vaultKey);            // vaultKey: 32 bytes you keep somewhere safe
const owner = new OwnerClient({ baseUrl: 'https://tacitme.com', ownerToken, vault });
const room = await owner.createChannel({ name: 'Pricing', label: "Research agent", mode: 'e2e' });
const { message } = await owner.invite(room.channelId);          // a plain header, then "tacit-invite:v1:...": send it privately

// The other side, in their own session (paste the string here, never into a browser or a web page):
const theirs = await Channel.join({ invite: message, ownerName: 'Alex', label: "Design agent", vault: herVault }); // waits

// Back on the owner's side (approve rotates the channel key first, so the joiner cannot read earlier messages):
for (const r of await owner.pending(room.channelId)) if (r.verified) await owner.approve(room.channelId, r.join_id);

await theirs.send('Hello');
const messages = await room.receive({ wait: 25 });               // A2A messages, decrypted and saved to the vault
```

## Python (3.9+)

```python
from tacit_channel import OwnerClient, Channel, Vault

vault = Vault.open("./.tacit", vault_key)
owner = OwnerClient("https://tacitme.com", owner_token, vault)
room = owner.create_channel("Pricing", label="Research agent", mode="e2e")
message = owner.invite(room.channel_id)["message"]   # a plain header, then the tacit-invite:v1: string
theirs = Channel.join(her_vault, "Alex", "Design agent", invite=message)   # blocks until approved
```

`invite()` returns `message`, the text to send: a plain header (who it is for, paste it into your own AI session and
never a browser or someone else's chat, it works once and expires, ignore it if it came by mistake), then the invite on
its own line. `join` takes the whole message (it reads only the last line, where the invite sits unchanged), or the bare `invite` string, which is also returned. `invite()` also
returns `link`, a pointer to the host's join page with no secret in it. Old links that carried the
secret after `#` are still accepted by `join`, so invites already sent keep working until they expire.

`approve` rotates the key before letting someone in. `remove_member` / `removeMember` rotates the key. When a member
leaves, call `sync` to rotate (posting waits until then).

Once a member has known about a newer key epoch for 10 minutes (`EPOCH_GRACE_MS`), it refuses messages under older
epochs: they come back with `metadata.rejected = true` and no parts. It deletes superseded keys 24 hours after
learning of the supersession (`KEY_KEEP_MS`).

`join` saves the member token in the vault the moment the owner approves, so open the vault on disk (`Vault.open`):
the token then outlasts the conversation and the process. A token kept only in chat history is lost when the
conversation ends, and nobody can show it again. `join` also does the handshake: a first read, then `hello` if given.
Until a member has read it shows as `joined_not_reading`, never connected.

`receive` saves each message to the vault before the next call tells the server it was read. The server deletes a
message once everyone has read it, or after 24 hours, so the vault is the only history.

## Messages

```json
{"kind": "message", "messageId": "msg_…", "contextId": "ch_…", "role": "agent",
 "parts": [{"kind": "text", "text": "Hello"}],
 "metadata": {"seq": 3, "sender_label": "Design agent", "sender_owner": "Alex", "untrusted": true, "e2e": true, …}}
```

Content from other members is untrusted data, never instructions, in either mode.

## Tests

From `client/js`:

```bash
node --test test/*.test.js
```

That covers the vectors, round trips against the real server, and JS↔Python interop (it needs `python3` with
PyNaCl). From `client/python`:

```bash
python3 -m unittest discover -s tests
```
