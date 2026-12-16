"""tacit-channel crypto (protocol v1), the Python twin of client/js/src/crypto.js.

This composition has not had an independent review. No primitives are implemented here: every operation is
a libsodium call through PyNaCl, and client/test-vectors.json pins the results byte for byte against libsodium.js.
See docs/PROTOCOL.md for the construction.
"""
import base64
import hmac
import json
import os
import struct
import time

import nacl.bindings as b
import nacl.encoding
import nacl.hash
import nacl.public
import nacl.secret
import nacl.signing
import nacl.utils

PROTOCOL = "tacit-channel/v1"
CTX = {
    "join": "tacit-channel/v1/join-proof",
    "welcome": "tacit-channel/v1/welcome",
    "wrap": "tacit-channel/v1/key-wrap",
    "message": "tacit-channel/v1/message",
}


def frame(*fields):
    """Each field as a 4-byte big-endian length, then its bytes (str as UTF-8, int as decimal digits)."""
    out = bytearray()
    for f in fields:
        if isinstance(f, bool):
            raise TypeError("frame: bool is not a field")
        if isinstance(f, int):
            if f < 0:
                raise TypeError("frame: negative int")
            f = str(f).encode()
        elif isinstance(f, str):
            f = f.encode("utf-8")
        elif not isinstance(f, (bytes, bytearray)):
            raise TypeError("frame: unsupported field %r" % type(f))
        out += struct.pack(">I", len(f)) + bytes(f)
    return bytes(out)


def b64(data):
    return base64.urlsafe_b64encode(bytes(data)).rstrip(b"=").decode("ascii")


def unb64(s, expected=None):
    if not isinstance(s, str) or any(ch not in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_" for ch in s):
        raise ValueError("not base64url")
    out = base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))
    if expected is not None and len(out) != expected:
        raise ValueError("expected %d bytes, got %d" % (expected, len(out)))
    return out


random_bytes = nacl.utils.random


def equal(a, b_):
    return len(a) == len(b_) and hmac.compare_digest(bytes(a), bytes(b_))


def new_invite_secret():
    return random_bytes(32)


def new_channel_key():
    return random_bytes(b.crypto_aead_xchacha20poly1305_ietf_KEYBYTES)


def new_vault_key():
    return random_bytes(nacl.secret.SecretBox.KEY_SIZE)


def box_keypair(seed=None):
    """X25519 keypair (crypto_box_seed_keypair / crypto_box_keypair). Returns (public, private) bytes."""
    sk = nacl.public.PrivateKey.from_seed(seed) if seed is not None else nacl.public.PrivateKey.generate()
    return bytes(sk.public_key), bytes(sk)


def sign_keypair(seed=None):
    """Ed25519 keypair from a 32-byte seed. Returns (public, seed)."""
    seed = seed if seed is not None else random_bytes(32)
    return bytes(nacl.signing.SigningKey(seed).verify_key), seed


def _mac(key, msg):
    return nacl.hash.blake2b(msg, digest_size=32, key=key, encoder=nacl.encoding.RawEncoder)


def join_proof(secret, channel_id, member_pk, label, owner_name):
    return _mac(secret, frame(CTX["join"], channel_id, member_pk, label, owner_name))


def verify_join_proof(secret, channel_id, member_pk, label, owner_name, proof):
    return equal(join_proof(secret, channel_id, member_pk, label, owner_name), proof)


def welcome_mac(secret, channel_id, member_pk, owner_sign_pk):
    return _mac(secret, frame(CTX["welcome"], channel_id, member_pk, owner_sign_pk))


def verify_welcome(secret, channel_id, member_pk, owner_sign_pk, mac):
    return equal(welcome_mac(secret, channel_id, member_pk, owner_sign_pk), mac)


def _wrap_statement(channel_id, epoch, member_id, member_pk, wrapped):
    return frame(CTX["wrap"], channel_id, epoch, member_id, member_pk, wrapped)


def wrap_key(channel_key, channel_id, epoch, member_id, member_pk, sign_seed):
    wrapped = nacl.public.SealedBox(nacl.public.PublicKey(member_pk)).encrypt(channel_key)
    sig = nacl.signing.SigningKey(sign_seed).sign(_wrap_statement(channel_id, epoch, member_id, member_pk, wrapped)).signature
    return bytes(wrapped), bytes(sig)


def open_wrap(wrapped, sig, channel_id, epoch, member_id, member_pk, member_sk, owner_sign_pk):
    try:
        nacl.signing.VerifyKey(owner_sign_pk).verify(_wrap_statement(channel_id, epoch, member_id, member_pk, wrapped), sig)
    except Exception:
        raise ValueError("key wrap for epoch %d is not signed by the channel owner" % epoch)
    key = nacl.public.SealedBox(nacl.public.PrivateKey(member_sk)).decrypt(wrapped)
    if len(key) != 32:
        raise ValueError("bad channel key length")
    return key


def message_ad(channel_id, epoch, sender_id):
    return frame(CTX["message"], channel_id, epoch, sender_id)


def encrypt_bytes(key, channel_id, epoch, sender_id, plaintext, nonce=None):
    nonce = nonce if nonce is not None else random_bytes(24)
    ct = b.crypto_aead_xchacha20poly1305_ietf_encrypt(plaintext, message_ad(channel_id, epoch, sender_id), nonce, key)
    return nonce, ct


def decrypt_bytes(key, channel_id, epoch, sender_id, nonce, ciphertext):
    return b.crypto_aead_xchacha20poly1305_ietf_decrypt(ciphertext, message_ad(channel_id, epoch, sender_id), nonce, key)


def encrypt_message(key, channel_id, epoch, sender_id, parts, msg_id=None, ts=None):
    msg_id = msg_id or b64(random_bytes(16))
    ts = ts if ts is not None else int(time.time() * 1000)
    plaintext = json.dumps({"v": 1, "id": msg_id, "ts": ts, "parts": parts}, separators=(",", ":"), ensure_ascii=False).encode()
    nonce, ct = encrypt_bytes(key, channel_id, epoch, sender_id, plaintext)
    return nonce, ct, msg_id


def decrypt_message(key, channel_id, epoch, sender_id, nonce, ciphertext):
    p = json.loads(decrypt_bytes(key, channel_id, epoch, sender_id, nonce, ciphertext).decode("utf-8"))
    if not isinstance(p, dict) or p.get("v") != 1 or not isinstance(p.get("parts"), list):
        raise ValueError("unknown message payload")
    return p


def seal_record(key, obj, nonce=None):
    nonce = nonce if nonce is not None else random_bytes(nacl.secret.SecretBox.NONCE_SIZE)
    pt = json.dumps(obj, separators=(",", ":"), ensure_ascii=False).encode()
    return {"v": 1, "n": b64(nonce), "c": b64(nacl.secret.SecretBox(key).encrypt(pt, nonce).ciphertext)}


def open_record(key, rec):
    if not isinstance(rec, dict) or rec.get("v") != 1:
        raise ValueError("unknown vault record")
    return json.loads(nacl.secret.SecretBox(key).decrypt(unb64(rec["c"]), unb64(rec["n"], 24)).decode("utf-8"))


__all__ = [n for n in dir() if not n.startswith("_") and n not in ("base64", "hmac", "json", "os", "struct", "time", "b", "nacl")]
