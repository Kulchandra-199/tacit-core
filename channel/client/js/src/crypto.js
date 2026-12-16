// tacit-channel crypto (protocol v1). This composition has not had an independent review.
//
// No primitives are implemented here. Every operation is a libsodium call (libsodium.js), and the Python library
// makes the same calls through PyNaCl; client/test-vectors.json pins the results byte for byte. What is ours, and
// what needs review, is how the calls are put together; docs/PROTOCOL.md spells that out.
//
//   invite secret S      32 random bytes, only in the invite link's #fragment (never sent to the server)
//   join proof           BLAKE2b-256 keyed with S (crypto_generichash) over frame(CTX.join, channel, member pk, label, owner)
//   welcome MAC          BLAKE2b-256 keyed with S over frame(CTX.welcome, channel, member pk, owner signing pk)
//   key wrap             crypto_box_seal(channel key, member pk) + Ed25519 signature over frame(CTX.wrap, ...)
//   message              XChaCha20-Poly1305-IETF, random 24-byte nonce, AD = frame(CTX.message, channel, epoch, sender)
//   local vault          crypto_secretbox (XSalsa20-Poly1305), random nonce per record

import _sodium from 'libsodium-wrappers';

let S = null;
export async function ready() {
  if (!S) { await _sodium.ready; S = _sodium; }
  return S;
}
const so = () => { if (!S) throw new Error('call await ready() first'); return S; };

export const PROTOCOL = 'tacit-channel/v1';
export const CTX = {
  join: 'tacit-channel/v1/join-proof',
  welcome: 'tacit-channel/v1/welcome',
  wrap: 'tacit-channel/v1/key-wrap',
  message: 'tacit-channel/v1/message',
};

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder('utf-8', { fatal: true });

// Unambiguous concatenation: each field as a 4-byte big-endian length, then its bytes. Strings are UTF-8, integers
// their decimal digits.
export function frame(...fields) {
  const parts = fields.map((f) => {
    if (f instanceof Uint8Array) return f;
    if (typeof f === 'string') return utf8.encode(f);
    if (Number.isSafeInteger(f) && f >= 0) return utf8.encode(String(f));
    throw new TypeError(`frame: unsupported field ${typeof f}`);
  });
  const out = new Uint8Array(parts.reduce((n, p) => n + 4 + p.length, 0));
  const view = new DataView(out.buffer);
  let o = 0;
  for (const p of parts) { view.setUint32(o, p.length); out.set(p, o + 4); o += 4 + p.length; }
  return out;
}

export const b64 = (bytes) => so().to_base64(bytes, so().base64_variants.URLSAFE_NO_PADDING);
export function unb64(s, expected) {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('not base64url');
  const out = so().from_base64(s, so().base64_variants.URLSAFE_NO_PADDING);
  if (expected !== undefined && out.length !== expected) throw new Error(`expected ${expected} bytes, got ${out.length}`);
  return out;
}
export const randomBytes = (n) => so().randombytes_buf(n);
export const hex = (bytes) => so().to_hex(bytes);
export const fromHex = (h) => so().from_hex(h);
export const equal = (a, b) => a.length === b.length && so().memcmp(a, b);

export const newInviteSecret = () => randomBytes(32);
export const newChannelKey = () => so().crypto_aead_xchacha20poly1305_ietf_keygen();
export const newVaultKey = () => so().crypto_secretbox_keygen();

// X25519 keypair for a member (crypto_box). A seed is for test vectors only.
export function boxKeypair(seed) {
  const k = seed ? so().crypto_box_seed_keypair(seed) : so().crypto_box_keypair();
  return { publicKey: k.publicKey, privateKey: k.privateKey };
}
// Ed25519 keypair for the owner's client. Stored as its 32-byte seed.
export function signKeypair(seed = randomBytes(32)) {
  const k = so().crypto_sign_seed_keypair(seed);
  return { publicKey: k.publicKey, privateKey: k.privateKey, seed };
}

const mac = (key, msg) => so().crypto_generichash(32, msg, key);

export const joinProof = (secret, channelId, memberPk, label, ownerName) =>
  mac(secret, frame(CTX.join, channelId, memberPk, label, ownerName));
export const verifyJoinProof = (secret, channelId, memberPk, label, ownerName, proof) =>
  equal(joinProof(secret, channelId, memberPk, label, ownerName), proof);

export const welcomeMac = (secret, channelId, memberPk, ownerSignPk) =>
  mac(secret, frame(CTX.welcome, channelId, memberPk, ownerSignPk));
export const verifyWelcome = (secret, channelId, memberPk, ownerSignPk, macBytes) =>
  equal(welcomeMac(secret, channelId, memberPk, ownerSignPk), macBytes);

const wrapStatement = (channelId, epoch, memberId, memberPk, wrapped) => frame(CTX.wrap, channelId, epoch, memberId, memberPk, wrapped);

// The owner seals the channel key to one member and signs the result, so neither the server nor a former member can
// hand a member a key of their own.
export function wrapKey({ channelKey, channelId, epoch, memberId, memberPk, signPrivateKey }) {
  const wrapped = so().crypto_box_seal(channelKey, memberPk);
  const sig = so().crypto_sign_detached(wrapStatement(channelId, epoch, memberId, memberPk, wrapped), signPrivateKey);
  return { wrapped, sig };
}

export function openWrap({ wrapped, sig, channelId, epoch, memberId, memberPk, memberSk, ownerSignPk }) {
  if (!so().crypto_sign_verify_detached(sig, wrapStatement(channelId, epoch, memberId, memberPk, wrapped), ownerSignPk)) {
    throw new Error(`key wrap for epoch ${epoch} is not signed by the channel owner`);
  }
  const key = so().crypto_box_seal_open(wrapped, memberPk, memberSk);
  if (key.length !== 32) throw new Error('bad channel key length');
  return key;
}

export const messageAd = (channelId, epoch, senderId) => frame(CTX.message, channelId, epoch, senderId);

export function encryptBytes({ key, channelId, epoch, senderId, plaintext, nonce = randomBytes(24) }) {
  const ciphertext = so().crypto_aead_xchacha20poly1305_ietf_encrypt(plaintext, messageAd(channelId, epoch, senderId), null, nonce, key);
  return { nonce, ciphertext };
}
export function decryptBytes({ key, channelId, epoch, senderId, nonce, ciphertext }) {
  return so().crypto_aead_xchacha20poly1305_ietf_decrypt(null, ciphertext, messageAd(channelId, epoch, senderId), nonce, key);
}

// Message payload: {"v":1,"id":<random client id>,"ts":<ms>,"parts":[A2A parts]} as UTF-8 JSON.
export function encryptMessage({ key, channelId, epoch, senderId, parts, id = b64(randomBytes(16)), ts = Date.now() }) {
  const plaintext = utf8.encode(JSON.stringify({ v: 1, id, ts, parts }));
  return { ...encryptBytes({ key, channelId, epoch, senderId, plaintext }), id };
}
export function decryptMessage(args) {
  const p = JSON.parse(fromUtf8.decode(decryptBytes(args)));
  if (!p || p.v !== 1 || !Array.isArray(p.parts)) throw new Error('unknown message payload');
  return p;
}

export function sealRecord(key, obj, nonce = randomBytes(so().crypto_secretbox_NONCEBYTES)) {
  return { v: 1, n: b64(nonce), c: b64(so().crypto_secretbox_easy(utf8.encode(JSON.stringify(obj)), nonce, key)) };
}
export function openRecord(key, rec) {
  if (!rec || rec.v !== 1) throw new Error('unknown vault record');
  return JSON.parse(fromUtf8.decode(so().crypto_secretbox_open_easy(unb64(rec.c), unb64(rec.n, 24), key)));
}

export const utf8Encode = (s) => utf8.encode(s);
