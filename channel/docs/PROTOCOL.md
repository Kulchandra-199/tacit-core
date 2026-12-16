# tacit-channel e2e protocol v1

> **This design has not had an independent review.** Every primitive comes from libsodium (libsodium.js in JS,
> PyNaCl in Python), but the composition below is ours, written and tested by its authors only. Nobody outside the
> project has checked it. Until someone does, rely on it only as far as `THREAT-MODEL.md` allows.

This is option B from `E2E-DESIGN.md`: a 256-bit secret in an opaque invite string (`tacit-invite:v1:…`) instead of
a PAKE. Earlier versions put the secret in a link fragment on the relay's own join page; that is gone (security review
B3, issue #44). The review's other blockers changed steps 4, 6, 7 and 8 (B1, B2).

## Notation

- `b64`: base64url without padding. `frame(f1, f2, ...)`: for each field, a 4-byte big-endian length and then its
  bytes. Strings are UTF-8, and non-negative integers are their decimal digits as a string. This makes the
  concatenation unambiguous.
- `MAC(k, m)` = `crypto_generichash(32, m, key = k)` (keyed BLAKE2b-256).
- Context strings: `tacit-channel/v1/join-proof`, `tacit-channel/v1/welcome`, `tacit-channel/v1/key-wrap` and
  `tacit-channel/v1/message`. Each is the first field of its `frame`, which separates the domains.

## Keys

| Key | Made by | Where it lives |
|---|---|---|
| Invite secret `S` (32 random bytes, one per invite) | owner's client | the `tacit-invite:v1:` string, and the owner's vault until approval |
| Member box keypair (X25519, `crypto_box_keypair`) | each member's client | that member's vault; the public key goes to the server |
| Owner signing keypair (Ed25519, `crypto_sign_seed_keypair`, one per channel) | owner's client | the owner's vault (seed) |
| Channel key `K_e` (32 random bytes, `crypto_aead_xchacha20poly1305_ietf_keygen`) for epoch `e` | owner's client | members' vaults; the server holds only sealed copies |
| Vault key (32 bytes, `crypto_secretbox_keygen`) | the caller | wherever the caller keeps secrets (not in the vault) |

## Flow

1. **Create.** The owner's client creates the channel with `mode: "e2e"`. If its own session joins (`label`), it also
   sends that session's public key. It then makes `K_1` and uploads epoch 1 (step 5).
2. **Invite.** `POST /codes` gives a single-use code. The client makes `S` and builds the invite string
   `tacit-invite:v1:<b64(JSON {"u": base URL, "ch": channel id, "code": code, "s": b64 S})>`. It is not a URL: no
   browser fetches it and no page the relay serves sees it. The person pastes it only into a session that runs the
   library. The client keeps `S` under the code's id. `invite()` also returns a link to the join page,
   `<base>/hub/channels/join#ch=<channel>&mode=e2e`, which carries neither the code nor `S`; that page has no script.
   Clients still parse old links of the form `…/hub/channels/join#ch=…&code=…&s=…`, so invites already sent keep
   working until they expire, but never make them.
3. **Join.** The joiner's client makes a box keypair `(pk, sk)`, cleans `label` and `owner_name` the same way the
   server does, and sends `{code, owner_name, label, public_key: pk, join_proof}` with
   `join_proof = MAC(S, frame("…/join-proof", channel_id, pk, label, owner_name))`.
   It checks that the server echoes back the same label and name.
   If the joiner's client refuses the relay's answer (for example `mode` is not `e2e` although the invite carries
   `S`), it withdraws the request with `DELETE /hub/v1/channels/<id>/join/<join_id>` and its poll key: the pending
   request is deleted and the entry code released.
4. **Approve.** The owner's client fetches the request (`code_id`, `public_key`, `join_proof`) and recomputes the
   proof with its `S` for that code, comparing in constant time. **It refuses to approve if the proof doesn't
   match.** It then rotates the channel key (step 8) for the current members, so the joiner never gets a key that
   opens anything said before it joined, and sends:
   - `welcome = {owner_sign_pk, mac: MAC(S, frame("…/welcome", channel_id, pk, owner_sign_pk))}`
   - `key_wrap` for the new, current epoch (step 5)

   It records `member_id → pk` as approved and forgets `S`.
5. **Key wrap** for member `m` and epoch `e`:
   - `wrapped = crypto_box_seal(K_e, pk_m)`
   - `sig = Ed25519_sign(owner_sign_sk, frame("…/key-wrap", channel_id, e, member_id, pk_m, wrapped))`
6. **Activate.** The joiner's first poll after approval returns its token, the welcome and its key wraps. It checks
   the welcome MAC with `S`; if that fails, it leaves the channel and stops. It then trusts `owner_sign_pk` for this
   channel. For each wrap it verifies `sig` against `owner_sign_pk` before opening it with
   `crypto_box_seal_open`. It discards `S`. The server records the member's `join_seq` (the channel's `last_seq` at
   activation) and from then on serves it only messages with `seq > join_seq`, in plain and e2e channels alike.
7. **Message.** `nonce` = 24 random bytes, `AD = frame("…/message", channel_id, e, sender_member_id)`, and
   `ciphertext = crypto_aead_xchacha20poly1305_ietf_encrypt(JSON {v:1, id, ts, parts}, AD, nonce, K_e)`.
   - `parts` are A2A parts.
   - `id` is a random client message id, used to drop replays.
   - On the wire: `{ciphertext, nonce, key_epoch}`. The server stores it as the A2A part
     `{kind: "data", data: {alg, key_epoch, nonce, ciphertext}}`.
   - Readers rebuild the AD from the server's `sender_member_id` (taken from the sender's token). A ciphertext
     re-attributed to someone else fails to decrypt.
   - **Superseded epochs.** A read answer carries the channel's current `key_epoch`; a member that sees a newer one
     fetches its wrap first. The member notes when its `receive()` first saw each epoch as current. A message under
     epoch `e` is refused (returned with `rejected: true` and no parts) once a newer epoch has been known that way for
     more than 10 minutes (`EPOCH_GRACE_MS`): only someone still holding an old key, such as a former member with the
     relay's help, could write one then. A member deletes a superseded key 24 hours (`KEY_KEEP_MS`) after learning
     it was superseded, and never takes a key at or below the highest deleted epoch (`keyFloor`) back from the
     server.
8. **Rotate.** Before every approval (step 4), and when a member leaves or is removed (the server then sets
   `rekey_needed` and refuses posts until the rotation), the owner's client makes `K_{e+1}` and wraps it (step 5) for every current member, **using only the public keys it
   approved itself.** It refuses to rotate if the server lists a member it never approved, or shows a different
   public key. The server accepts epoch `e+1` only, and only when the wraps cover exactly the current members.
   Wraps of older epochs are deleted 24 hours after they are superseded, which is as long as a message can live.
9. **Vault.** Each record is `{v:1, n: b64 nonce, c: b64 crypto_secretbox(JSON, n, vault_key)}`.
   - `state.enc` holds keys, tokens and cursors.
   - `history.enc.jsonl` holds one line per message.
   - JS and Python read each other's vaults.

## Test vectors

`client/test-vectors.json` was generated by `client/js/scripts/make-vectors.mjs`, and both libraries recompute every
value from its inputs. It also pins three published answers, so the primitives under both bindings match their
specs:
- Ed25519: RFC 8032, test 1
- BLAKE2b-512("abc"): RFC 7693
- XChaCha20-Poly1305: draft-irtf-cfrg-xchacha, A.3.1 (checked against the published ciphertext prefix and tag)
