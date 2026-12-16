"""client/test-vectors.json recomputed with PyNaCl: the same bytes libsodium.js produced."""
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import nacl.bindings as b  # noqa: E402
import nacl.hash  # noqa: E402
import nacl.encoding  # noqa: E402
import nacl.signing  # noqa: E402

from tacit_channel import crypto as c  # noqa: E402

with open(os.path.join(os.path.dirname(__file__), "..", "..", "test-vectors.json"), encoding="utf-8") as _f:
    V = json.load(_f)
H = bytes.fromhex


def field(f):
    return f["str"] if "str" in f else f["int"] if "int" in f else H(f["hex"])


class Vectors(unittest.TestCase):
    def test_standards(self):
        e = V["standard"]["ed25519_rfc8032_test1"]
        sk = nacl.signing.SigningKey(H(e["seed"]))
        self.assertEqual(bytes(sk.verify_key).hex(), e["public"])
        self.assertEqual(sk.sign(H(e["message"])).signature.hex(), e["signature"])
        bl = V["standard"]["blake2b512_rfc7693_abc"]
        self.assertEqual(nacl.hash.blake2b(bl["message_utf8"].encode(), digest_size=64, encoder=nacl.encoding.RawEncoder).hex(), bl["digest"])
        x = V["standard"]["xchacha20poly1305_draft_irtf_cfrg_xchacha_a31"]
        ct = b.crypto_aead_xchacha20poly1305_ietf_encrypt(x["plaintext_utf8"].encode(), H(x["ad"]), H(x["nonce"]), H(x["key"])).hex()
        self.assertEqual(ct, x["ciphertext_and_tag"])
        self.assertTrue(ct.startswith(x["published_ciphertext_prefix"]) and ct.endswith(x["published_tag"]))

    def test_frame_b64_keys_proofs(self):
        for f in V["frame"]:
            self.assertEqual(c.frame(*[field(x) for x in f["fields"]]).hex(), f["hex"])
        for x in V["b64"]:
            self.assertEqual(c.b64(H(x["hex"])), x["b64"])
            self.assertEqual(c.unb64(x["b64"]).hex(), x["hex"])
        pk, sk = c.box_keypair(H(V["box_keypair"]["seed"]))
        self.assertEqual((pk.hex(), sk.hex()), (V["box_keypair"]["public"], V["box_keypair"]["private"]))
        self.assertEqual(c.sign_keypair(H(V["sign_keypair"]["seed"]))[0].hex(), V["sign_keypair"]["public"])
        j = V["join_proof"]
        self.assertEqual(c.join_proof(H(j["secret"]), j["channel_id"], H(j["member_pk"]), j["label"], j["owner_name"]).hex(), j["proof"])
        self.assertFalse(c.verify_join_proof(H(j["secret"]), j["channel_id"], H(j["member_pk"]), j["label"], "someone else", H(j["proof"])))
        w = V["welcome_mac"]
        self.assertEqual(c.welcome_mac(H(w["secret"]), w["channel_id"], H(w["member_pk"]), H(w["owner_sign_pk"])).hex(), w["mac"])

    def test_key_wrap(self):
        k = V["key_wrap"]
        pk, sk = c.box_keypair(H(k["member_seed"]))
        sign_pk, seed = c.sign_keypair(H(k["sign_seed"]))
        key = c.open_wrap(H(k["wrapped"]), H(k["sig"]), k["channel_id"], k["epoch"], k["member_id"], pk, sk, sign_pk)
        self.assertEqual(key.hex(), k["channel_key"])
        stmt = c.frame(c.CTX["wrap"], k["channel_id"], k["epoch"], k["member_id"], pk, H(k["wrapped"]))
        self.assertEqual(nacl.signing.SigningKey(seed).sign(stmt).signature.hex(), k["sig"])
        with self.assertRaisesRegex(ValueError, "not signed"):
            c.open_wrap(H(k["wrapped"]), H(k["sig"]), k["channel_id"], k["epoch"] + 1, k["member_id"], pk, sk, sign_pk)
        # A wrap made here opens with the same calls (round trip through PyNaCl's sealed box).
        w2, s2 = c.wrap_key(H(k["channel_key"]), k["channel_id"], 9, k["member_id"], pk, seed)
        self.assertEqual(c.open_wrap(w2, s2, k["channel_id"], 9, k["member_id"], pk, sk, sign_pk).hex(), k["channel_key"])

    def test_message_and_vault_record(self):
        m = V["message"]
        self.assertEqual(c.message_ad(m["channel_id"], m["epoch"], m["sender_id"]).hex(), m["ad"])
        _, ct = c.encrypt_bytes(H(m["key"]), m["channel_id"], m["epoch"], m["sender_id"], m["plaintext"].encode(), H(m["nonce"]))
        self.assertEqual(ct.hex(), m["ciphertext"])
        p = c.decrypt_message(H(m["key"]), m["channel_id"], m["epoch"], m["sender_id"], H(m["nonce"]), H(m["ciphertext"]))
        self.assertEqual(p["parts"][0]["text"], "Hello, Riley — 40 per seat.")
        with self.assertRaises(Exception):
            c.decrypt_bytes(H(m["key"]), m["channel_id"], m["epoch"], "mb_someone_else", H(m["nonce"]), H(m["ciphertext"]))
        v = V["vault_record"]
        self.assertEqual(c.seal_record(H(v["key"]), v["value"], H(v["nonce"])), v["record"])
        self.assertEqual(c.open_record(H(v["key"]), v["record"]), v["value"])


if __name__ == "__main__":
    unittest.main()
