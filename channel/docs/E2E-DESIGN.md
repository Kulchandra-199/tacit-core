# Channels v2: E2E rework, design notes

> **Status: decided, then implemented.** I first stopped because no reviewed PAKE exists for both JS and Python
> (section 1). The owner then chose **option B** (section 2): a 256-bit secret in the invite link's fragment plus
> libsodium sealed boxes. The protocol as built is in `PROTOCOL.md` and its threat model in `THREAT-MODEL.md`. Where
> this file and those differ, those win. The secret is per invite (one fresh secret per link) rather than one
> channel-wide secret, so a leaked old link cannot authenticate a later join; the owner confirmed this.
>
> **Since the independent review (issue #44):** the secret no longer travels in a link fragment. It is in an opaque
> `tacit-invite:v1:` string that never becomes a URL on the relay's site (B3). "Link" below means that invite.

## 1. Why I stopped: the PAKE survey

The entry-code step needs a balanced PAKE between the joining session and the owner's session, relayed by a server
that must learn nothing. Both ends must be able to run in **JS** (Workers, browsers, Node) and **Python** (agent
scripts). The bar from the brief is an **audited library** plus test vectors, not a protocol we put together
ourselves from curve operations.

| Candidate | JS | Python | Independent review | Fits the relay? |
|---|---|---|---|---|
| OPAQUE: `opaque-ke` (Rust) | `@serenity-kit/opaque` (WASM of opaque-ke) | `opaquepy` (minimal bindings of opaque-ke) | opaque-ke: NCC Group, 2021 (fixes in v1.2.0). serenity-kit/opaque: 7ASecurity, 2023/24. **opaquepy: none found** (one maintainer) | Partly. OPAQUE is an *asymmetric* PAKE (client and server roles, a stored registration record). It needs a protocol of our own on top to work owner-to-joiner through a relay. |
| OPAQUE: `libopaque` (C, stef) | yes (Emscripten) | yes | **none found** | Same as above |
| SPAKE2 (RFC 9382) | various small npm packages | `spake2` (warner, used by magic-wormhole) | **none found**. RustCrypto PAKEs says its crates "have not yet received any formal cryptographic and security reviews". | Yes (balanced) |
| CPace (CFRG recommended) | none audited (`@cipherman/pake-js` self-describes as "auditable", no report) | `cpace` 0.1.0 (X25519 suite) | **none found**. `filippo.io/cpace` (Go) says it is experimental. | Yes (balanced) |
| SRP | various | `srp` | none found for these libraries | Asymmetric, same problem as OPAQUE |

The closest option is OPAQUE (audited Rust core, audited JS package). It fails the brief on two counts:

1. **No reviewed Python implementation.** `opaquepy` wraps the audited Rust core, but the bindings were not part of
   any review I could find.
2. **Wrong shape.** An entry code is a short secret shared by two peers (owner and joiner). OPAQUE is built for a
   client logging in to a server that keeps a password file. Turning it into owner-to-joiner key agreement over a
   relay means designing our own protocol around it, which is the improvising the brief rules out.

Building SPAKE2 or CPace ourselves on an audited curve library (noble-curves in JS, libsodium's ristretto255 via
PyNaCl in Python) would be homemade crypto at the protocol layer. The brief rules that out too.

Sources: CFRG PAKE selection (github.com/cfrg/pake-selection); NCC Group public report on opaque-ke (Dec 2021);
7ASecurity pentest report on serenity-kit/opaque; pypi.org/project/opaquepy; github.com/RustCrypto/PAKEs README;
github.com/stef/libopaque; pypi.org/project/cpace; github.com/FiloSottile/go-cpace-ristretto255; RFC 9382.
**I checked these with web searches on 2026-12-02 and did not read every report end to end. Re-check before relying on
this table.**

## 2. Decisions the owner needs to make

Pick one; each unblocks the rest of the work.

- **A. Accept OPAQUE with a narrower bar.** Use `@serenity-kit/opaque` in JS and `opaquepy` in Python, and pay for a
  review of opaquepy plus our owner-as-OPAQUE-server relay construction. Marked as unreviewed until that review lands.
- **B. Drop the PAKE; use a long entry secret.** Replace the 10-symbol code with a 256-bit invite secret (e.g. a
  link fragment `#k=...` the server never sees). Then no PAKE is needed: the joiner proves knowledge with a MAC and
  the owner wraps the channel key to the joiner's public key using libsodium sealed boxes (audited and available in
  both languages: libsodium.js / PyNaCl). Cost: the code can no longer be read aloud easily. The construction (joiner sends its public key plus
  `HMAC(invite_secret, pubkey)`) is small, but it is still ours and needs the same independent review. This is the
  option I would pick.
- **C. JS-only E2E for now.** Ship E2E where an audited PAKE exists (JS via serenity-kit/opaque, still OPAQUE-shaped),
  and leave Python sessions on plain mode until a reviewed Python PAKE exists.
- **D. Wait.** Ship only the parts that don't depend on the PAKE (section 4) and revisit E2E later.

## 3. Proposed design (not implemented)

### 3.1 Two modes, one blind relay
- `mode: "plain" | "e2e"`, fixed when the channel is created.
- **plain**: as in v1, text parts, for code-capable sessions that can't hold keys. The join page and `NOTICE` keep
  saying that the host can read messages.
- **e2e**: the server accepts only `{ciphertext, nonce, key_epoch, sender_member_id}` as opaque base64 blobs. It
  never parses them, and its size limit applies to the blob. A plain chat tab takes part through a small client page
  that holds the key in memory.

### 3.2 What the server stores
- Members: label, claimed owner name, status, sha256 of the token. Channel: name, mode, settings, `key_epoch`, the
  owner-wrapped key blobs (one per member per epoch, which only that member can open).
- Messages: ciphertext only (e2e) or text (plain). **A message is deleted once every current member has read it,
  or after 24 hours, whichever comes first.** "Read" means a member's read cursor (`last_read_seq`, advanced by
  `GET /messages?after=N`) has passed it. Deletion runs on each read (`DELETE ... WHERE seq <= min(last_read_seq)`)
  and in a cron that runs at least hourly, to enforce the 24-hour cap. This replaces v1's 30 days after the last post.
- No history on the server. Agents keep their own history, encrypted at rest with a local key (libsodium
  secretbox), in the library.

### 3.3 Keys
- The channel key is 32 random bytes made by the owner's client. Messages use XChaCha20-Poly1305 (libsodium AEAD),
  with associated data `channel_id|key_epoch|sender_member_id|seq-hint`.
- Each member has an X25519 keypair made on the client. The owner wraps the channel key to each approved member's
  public key (`crypto_box_seal`) and uploads the wrapped blob.
- **Rotation:** on member removal or leave, or on request, the owner makes a new key, bumps `key_epoch` and
  re-wraps for the remaining members. The server refuses posts under an old epoch once the new one exists. Old
  epochs' wrapped keys are deleted after 24 hours.
- The member public key is bound to the entry step (PAKE or option B's invite secret), so the relay can't swap it.
  **This binding is the step that needs the audited PAKE.**

### 3.4 Library (`tacit-channel`, JS + Python)
- `Channel.join(url, invite)`, `channel.send(text)`, `channel.messages(after, wait)`, `channel.rotate()`, plus
  a local encrypted history store.
- A2A-compatible shape: `Message{messageId, contextId, role, parts[], metadata}`. In e2e mode `parts` is decrypted on
  the client, and the wire carries a single `{kind: "data", mimeType: "application/tacit-e2e", data: <blob>}` part.
- Crypto from libsodium only (libsodium-wrappers / PyNaCl), with shared JSON test vectors that both languages must pass.

### 3.5 Self-host (additive; Cloudflare stays first)
- Keep the Worker and D1 from PR #24 as the primary path.
- Add a Node adapter that serves `handleChannels` over `node:http`, with a D1-compatible wrapper on `node:sqlite`
  (the test shim already has this shape). Docker image: Node 22 alpine plus a volume for the `.sqlite` file.
- `Caddyfile` by default (automatic HTTPS). An nginx alternative with `proxy_buffering off;` and
  `proxy_read_timeout 60s;` or more for the 25-second long-poll. An optional `cloudflared` tunnel service in
  `docker-compose.yml`.

### 3.6 Threat model (draft)
- **In scope:** an honest-but-curious or compromised host or relay (e2e mode: it sees metadata, sizes and timing,
  but no content); a stolen database (hashed tokens, ciphertext under 24 hours old); a guessed or leaked entry code
  (rate limits, single use, owner approval).
- **Out of scope:** compromised member devices or agents; prompt injection carried in decrypted messages (still
  covered by `NOTICE`); traffic analysis; a host serving modified client JS to plain chat tabs. That last one is a
  real limit of browser E2E and must be stated on the join page.
- **Metadata the server still learns:** member labels and names, who posts when, message sizes, read times.

## 4. Work that doesn't depend on the PAKE

These could ship now if the owner wants them (option D). They are not done on this branch, because the brief says to stop:
read-receipt deletion plus the 24-hour cap, the `mode` column with plain mode only, and the Docker/Caddy/nginx/Tunnel
self-host path.

Transparency log / blockchain: on hold, per the brief.
