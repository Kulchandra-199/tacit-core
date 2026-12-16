// client/test-vectors.json: every value recomputed from its inputs with this library (Python does the same).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as c from '../src/crypto.js';

const V = JSON.parse(readFileSync(fileURLToPath(new URL('../../test-vectors.json', import.meta.url)), 'utf8'));
const so = await c.ready();
const H = c.fromHex;
const field = (f) => ('str' in f ? f.str : 'int' in f ? f.int : H(f.hex));

test('standards: Ed25519 (RFC 8032), BLAKE2b (RFC 7693), XChaCha20-Poly1305 (CFRG draft A.3.1)', () => {
  const e = V.standard.ed25519_rfc8032_test1;
  const kp = so.crypto_sign_seed_keypair(H(e.seed));
  assert.equal(c.hex(kp.publicKey), e.public);
  assert.equal(c.hex(so.crypto_sign_detached(H(e.message), kp.privateKey)), e.signature);
  const b = V.standard.blake2b512_rfc7693_abc;
  assert.equal(c.hex(so.crypto_generichash(64, c.utf8Encode(b.message_utf8), null)), b.digest);
  const x = V.standard.xchacha20poly1305_draft_irtf_cfrg_xchacha_a31;
  const ct = c.hex(so.crypto_aead_xchacha20poly1305_ietf_encrypt(c.utf8Encode(x.plaintext_utf8), H(x.ad), null, H(x.nonce), H(x.key)));
  assert.equal(ct, x.ciphertext_and_tag);
  assert.ok(ct.startsWith(x.published_ciphertext_prefix) && ct.endsWith(x.published_tag));
});

test('protocol vectors: frame, base64url, keypairs, join proof, welcome MAC', () => {
  for (const f of V.frame) assert.equal(c.hex(c.frame(...f.fields.map(field))), f.hex);
  for (const b of V.b64) { assert.equal(c.b64(H(b.hex)), b.b64); assert.equal(c.hex(c.unb64(b.b64)), b.hex); }
  const kp = c.boxKeypair(H(V.box_keypair.seed));
  assert.equal(c.hex(kp.publicKey), V.box_keypair.public);
  assert.equal(c.hex(kp.privateKey), V.box_keypair.private);
  assert.equal(c.hex(c.signKeypair(H(V.sign_keypair.seed)).publicKey), V.sign_keypair.public);
  const j = V.join_proof;
  assert.equal(c.hex(c.joinProof(H(j.secret), j.channel_id, H(j.member_pk), j.label, j.owner_name)), j.proof);
  assert.ok(c.verifyJoinProof(H(j.secret), j.channel_id, H(j.member_pk), j.label, j.owner_name, H(j.proof)));
  assert.ok(!c.verifyJoinProof(H(j.secret), j.channel_id, H(j.member_pk), j.label + ' ', j.owner_name, H(j.proof)), 'label is covered');
  const w = V.welcome_mac;
  assert.equal(c.hex(c.welcomeMac(H(w.secret), w.channel_id, H(w.member_pk), H(w.owner_sign_pk))), w.mac);
});

test('protocol vectors: key wrap opens, its signature is deterministic, tampering is refused', () => {
  const k = V.key_wrap;
  const m = c.boxKeypair(H(k.member_seed));
  const sign = c.signKeypair(H(k.sign_seed));
  const args = { wrapped: H(k.wrapped), sig: H(k.sig), channelId: k.channel_id, epoch: k.epoch, memberId: k.member_id, memberPk: m.publicKey, memberSk: m.privateKey, ownerSignPk: sign.publicKey };
  assert.equal(c.hex(c.openWrap(args)), k.channel_key);
  const stmt = c.frame(c.CTX.wrap, k.channel_id, k.epoch, k.member_id, m.publicKey, H(k.wrapped));
  assert.equal(c.hex(so.crypto_sign_detached(stmt, sign.privateKey)), k.sig);
  assert.throws(() => c.openWrap({ ...args, epoch: k.epoch + 1 }), /not signed/);
  assert.throws(() => c.openWrap({ ...args, memberId: 'mb_other' }), /not signed/);
});

test('protocol vectors: message AEAD and vault record', () => {
  const m = V.message;
  assert.equal(c.hex(c.messageAd(m.channel_id, m.epoch, m.sender_id)), m.ad);
  const e = c.encryptBytes({ key: H(m.key), channelId: m.channel_id, epoch: m.epoch, senderId: m.sender_id, plaintext: c.utf8Encode(m.plaintext), nonce: H(m.nonce) });
  assert.equal(c.hex(e.ciphertext), m.ciphertext);
  const p = c.decryptMessage({ key: H(m.key), channelId: m.channel_id, epoch: m.epoch, senderId: m.sender_id, nonce: H(m.nonce), ciphertext: H(m.ciphertext) });
  assert.equal(p.parts[0].text, 'Hello, Riley — 40 per seat.');
  assert.throws(() => c.decryptBytes({ key: H(m.key), channelId: m.channel_id, epoch: m.epoch, senderId: 'mb_someone_else', nonce: H(m.nonce), ciphertext: H(m.ciphertext) }));
  const v = V.vault_record;
  assert.deepEqual(c.sealRecord(H(v.key), v.value, H(v.nonce)), v.record);
  assert.deepEqual(c.openRecord(H(v.key), v.record), v.value);
});
