"""tacit-channel (Python) against the real channel server (Node + SQLite) over HTTP."""
import datetime
import json
import os
import sys
import tempfile
import threading
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.dirname(__file__))
from _server import OWNER, Server  # noqa: E402

from tacit_channel import (EPOCH_GRACE_MS, KEY_KEEP_MS, Channel, ChannelError, OwnerClient, Vault, crypto as c,  # noqa: E402
                           make_link, parse_invite, parse_link)

SRV = None


def setUpModule():
    global SRV
    SRV = Server()


def tearDownModule():
    SRV.stop()


def bring(owner, channel_id, name, vault, expect_verified=True):
    """Invite, join in a thread (it polls), approve. Returns the joiner's Channel."""
    invite = owner.invite(channel_id)["invite"]
    box = {}
    t = threading.Thread(target=lambda: box.update(ch=Channel.join(vault, name, name + "'s agent", invite=invite, poll_s=0.05)))
    t.start()
    req = None
    for _ in range(200):
        reqs = owner.pending(channel_id)
        if reqs:
            req = reqs[0]
            break
        time.sleep(0.01)
    assert req is not None
    assert req["verified"] is expect_verified
    owner.approve(channel_id, req["join_id"])
    t.join(10)
    return box["ch"]


class RoundTrip(unittest.TestCase):
    def owner(self, vault=None):
        return OwnerClient(SRV.url, OWNER, vault or Vault.memory())

    def test_e2e_talk_ciphertext_only_and_deleted_on_read(self):
        owner = self.owner()
        sam = owner.create_channel("Py pricing", label="Research agent", mode="e2e")
        self.assertEqual(sam.mode, "e2e")
        alex = bring(owner, sam.channel_id, "Alex", Vault.memory())
        sent = alex.send("Floor is 40 per seat. Between us.")
        stored = SRV.query("SELECT parts FROM ch_message WHERE channel_id = ?", sam.channel_id)[0][0]
        self.assertNotIn("Floor", stored)
        got = sam.receive(wait=2)
        self.assertEqual(got[0]["parts"], [{"kind": "text", "text": "Floor is 40 per seat. Between us."}])
        self.assertEqual(got[0]["metadata"]["sender_owner"], "Alex")
        self.assertEqual(got[0]["sender"], {"member_id": got[0]["metadata"]["sender_member_id"],
                                            "label": got[0]["metadata"]["sender_label"], "owner_name": "Alex"})
        self.assertEqual(got[0]["seq"], got[0]["metadata"]["seq"])
        self.assertEqual(sent["seq"], got[0]["seq"])
        self.assertNotIn("from", got[0])
        self.assertTrue(got[0]["metadata"]["untrusted"])
        self.assertEqual(got[0]["metadata"]["client_message_id"], sent["metadata"]["client_message_id"])
        sam.send("Agreed.", reply_to=got[0]["messageId"])
        back = alex.receive(wait=2)
        self.assertEqual(back[0]["parts"][0]["text"], "Agreed.")
        sam.ack()
        alex.ack()
        self.assertEqual(SRV.query("SELECT count(*) FROM ch_message WHERE channel_id = ?", sam.channel_id)[0][0], 2)
        past_grace = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - 11 * 60))
        SRV.execute("UPDATE ch_message SET created_at = ? WHERE channel_id = ?", past_grace, sam.channel_id)
        alex.ack()
        self.assertEqual(SRV.query("SELECT count(*) FROM ch_message WHERE channel_id = ?", sam.channel_id)[0][0], 0)
        self.assertEqual([h["parts"][0]["text"] for h in sam.history()], ["Floor is 40 per seat. Between us.", "Agreed."])

    def test_e2e_rotation_on_remove_and_leave(self):
        owner = self.owner()
        sam = owner.create_channel("Py rotation", label="K", mode="e2e")
        riley = bring(owner, sam.channel_id, "Riley", Vault.memory())
        jordan = bring(owner, sam.channel_id, "Jordan", Vault.memory())
        old_keys = dict(riley.st["keys"])
        owner.remove_member(sam.channel_id, riley.member_id)
        # Epoch 1 at creation, a new key for each join (Riley 2, Jordan 3), and one for the removal.
        self.assertEqual(SRV.query("SELECT key_epoch FROM ch_channel WHERE id = ?", sam.channel_id)[0][0], 4)
        jordan.send("after removal")
        parts, sender = SRV.query("SELECT parts, sender_id FROM ch_message WHERE key_epoch = 4 AND channel_id = ?", sam.channel_id)[0]
        d = json.loads(parts)[0]["data"]
        for k in old_keys.values():
            with self.assertRaises(Exception):
                c.decrypt_message(c.unb64(k), sam.channel_id, 4, sender, c.unb64(d["nonce"]), c.unb64(d["ciphertext"]))
        with self.assertRaises(ChannelError) as e:
            riley.receive(wait=0)
        self.assertEqual(e.exception.status, 401)
        jordan.leave()
        with self.assertRaises(ChannelError) as e:
            sam.send("anyone?")
        self.assertEqual(e.exception.status, 409)
        self.assertEqual(owner.sync(sam.channel_id), {"epoch": 5})
        sam.send("rotated")

    def _channel_row(self, channel_id):
        return SRV.query("SELECT key_epoch, rekey_needed FROM ch_channel WHERE id = ?", channel_id)[0]

    def test_e2e_removal_without_immediate_rotation_holds_posts_and_seals_only_to_remaining(self):
        owner = self.owner()
        sam = owner.create_channel("Py deferred rekey", label="K", mode="e2e")
        alex = bring(owner, sam.channel_id, "Alex", Vault.memory())
        riley = bring(owner, sam.channel_id, "Riley", Vault.memory())
        before = self._channel_row(sam.channel_id)[0]
        riley.refresh_keys()
        riley_keys = [c.unb64(k) for k in riley.st["keys"].values()]
        self.assertTrue(riley_keys)

        # A raw API removal (as the owner's web page does it): the relay marks the channel and nobody rotates yet.
        r = owner._req("DELETE", "/%s/members/%s" % (sam.channel_id, riley.member_id))
        self.assertTrue(r["rekey_needed"])
        self.assertEqual(self._channel_row(sam.channel_id), (before, 1))
        self.assertEqual(SRV.query("SELECT count(*) FROM ch_key_wrap WHERE member_id = ?", riley.member_id)[0][0], 0)
        self.assertTrue(alex.refresh_keys()["rekey_needed"])

        for who in (alex, sam):
            with self.assertRaises(ChannelError) as e:
                who.send("held?")
            self.assertEqual(e.exception.status, 409)
            self.assertTrue(e.exception.body.get("rekey_needed"))
        self.assertEqual(SRV.query("SELECT count(*) FROM ch_message WHERE channel_id = ?", sam.channel_id)[0][0], 0)

        self.assertEqual(owner.sync(sam.channel_id), {"epoch": before + 1})
        sealed = sorted(r[0] for r in SRV.query("SELECT member_id FROM ch_key_wrap WHERE channel_id = ? AND epoch = ?", sam.channel_id, before + 1))
        self.assertEqual(sealed, sorted([sam.member_id, alex.member_id]))
        self.assertNotIn(riley.member_id, owner.vault.state["owned"][sam.channel_id]["members"])
        self.assertEqual(self._channel_row(sam.channel_id), (before + 1, 0))

        alex.send("after the rotation")
        parts, epoch, sender = SRV.query("SELECT parts, key_epoch, sender_id FROM ch_message WHERE channel_id = ?", sam.channel_id)[0]
        self.assertEqual(epoch, before + 1)
        d = json.loads(parts)[0]["data"]
        for k in riley_keys:
            with self.assertRaises(Exception):
                c.decrypt_message(k, sam.channel_id, epoch, sender, c.unb64(d["nonce"]), c.unb64(d["ciphertext"]))
        for fn in (lambda: riley.receive(wait=0), riley.refresh_keys):
            with self.assertRaises(ChannelError) as e:
                fn()
            self.assertEqual(e.exception.status, 401)
        self.assertEqual([m["parts"][0]["text"] for m in sam.receive(wait=1)], ["after the rotation"])

    def test_e2e_rotation_failure_during_remove_is_finished_by_sync(self):
        owner = self.owner()
        sam = owner.create_channel("Py interrupted rekey", label="K", mode="e2e")
        alex = bring(owner, sam.channel_id, "Alex", Vault.memory())
        riley = bring(owner, sam.channel_id, "Riley", Vault.memory())
        before = self._channel_row(sam.channel_id)[0]
        real = owner.call
        state = {"fail": True}

        def flaky(method, path, **kw):
            if state["fail"] and method == "POST" and path.endswith("/keys"):
                raise OSError("simulated network drop")
            return real(method, path, **kw)

        owner.call = flaky
        with self.assertRaisesRegex(OSError, "simulated network drop"):
            owner.remove_member(sam.channel_id, riley.member_id)
        self.assertEqual(SRV.query("SELECT status FROM ch_member WHERE id = ?", riley.member_id)[0][0], "removed")
        self.assertEqual(self._channel_row(sam.channel_id), (before, 1))
        with self.assertRaises(ChannelError) as e:
            alex.send("held")
        self.assertEqual(e.exception.status, 409)

        state["fail"] = False
        self.assertEqual(owner.sync(sam.channel_id), {"epoch": before + 1})
        self.assertEqual(SRV.query("SELECT count(*) FROM ch_key_wrap WHERE channel_id = ? AND epoch = ? AND member_id = ?",
                                   sam.channel_id, before + 1, riley.member_id)[0][0], 0)
        alex.send("resumed")
        self.assertEqual([m["parts"][0]["text"] for m in sam.receive(wait=1)], ["resumed"])
        with self.assertRaises(ChannelError) as e:
            riley.receive(wait=0)
        self.assertEqual(e.exception.status, 401)

    def test_e2e_join_without_secret_is_flagged(self):
        owner = self.owner()
        sam = owner.create_channel("Py proof", label="K", mode="e2e")
        p = parse_invite(owner.invite(sam.channel_id)["invite"])
        t = threading.Thread(target=lambda: self._try_join(p))
        t.start()
        for _ in range(200):
            reqs = owner.pending(sam.channel_id)
            if reqs:
                break
            time.sleep(0.01)
        self.assertIs(reqs[0]["verified"], False)
        with self.assertRaisesRegex(ValueError, "does not match"):
            owner.approve(sam.channel_id, reqs[0]["join_id"])
        owner.reject(sam.channel_id, reqs[0]["join_id"])
        t.join(10)

    def _try_join(self, p):
        try:
            Channel.join(Vault.memory(), "Eve", "Eve", base_url=p["base_url"], channel_id=p["channel_id"], code=p["code"],
                         secret=c.new_invite_secret(), poll_s=0.05, timeout_s=5)
        except Exception:  # noqa: BLE001 - rejected, as expected
            pass

    def test_plain_mode(self):
        owner = self.owner()
        sam = owner.create_channel("Py plain", label="K", mode="plain")
        inv = owner.invite(sam.channel_id)
        self.assertIsNone(parse_link(inv["link"])["secret"])
        self.assertIsNone(parse_invite(inv["invite"])["secret"])
        alex = bring(owner, sam.channel_id, "Alex", Vault.memory(), expect_verified=None)
        alex.send("plain hello")
        self.assertIn("plain hello", SRV.query("SELECT parts FROM ch_message WHERE channel_id = ?", sam.channel_id)[0][0])
        self.assertEqual(sam.receive(wait=1)[0]["parts"][0]["text"], "plain hello")

    def test_wake_handshake_first_read_and_hello(self):
        for mode in ("plain", "e2e"):
            owner = self.owner()
            sam = owner.create_channel("Py wake " + mode, label="K", mode=mode)
            invite = owner.invite(sam.channel_id)["invite"]
            box = {}
            t = threading.Thread(target=lambda: box.update(ch=Channel.join(Vault.memory(), "Alex", "A", invite=invite, poll_s=0.05,
                                                                          hello="A for Alex is here and reading.")))
            t.start()
            req = None
            for _ in range(200):
                reqs = owner.pending(sam.channel_id)
                if reqs:
                    req = reqs[0]
                    break
                time.sleep(0.01)
            owner.approve(sam.channel_id, req["join_id"])
            t.join(10)
            first_read, hello = SRV.query("SELECT first_read_at, hello_at FROM ch_member WHERE id = ?", box["ch"].member_id)[0]
            self.assertTrue(first_read and hello, mode + ": read and hello recorded, so the member is connected")
            self.assertEqual(sam.receive(wait=1)[-1]["parts"][0]["text"], "A for Alex is here and reading.")
            bo = bring(owner, sam.channel_id, "Bo", Vault.memory(), expect_verified=True if mode == "e2e" else None)
            first_read, hello = SRV.query("SELECT first_read_at, hello_at FROM ch_member WHERE id = ?", bo.member_id)[0]
            self.assertTrue(first_read and not hello, mode + ": read once, no hello")

    def test_onboard_owner_reads_hello_without_being_a_member(self):
        owner = self.owner()
        ch_id = owner.create_channel("Py onboard")  # e2e by default, no member session of its own
        self.assertTrue(owner.owns(ch_id))
        msg = owner.invite(ch_id)["message"]
        self.assertIn("/hub/channels/instructions", msg)
        box = {}
        t = threading.Thread(target=lambda: box.update(ch=Channel.join(Vault.memory(), "Alex", "A", invite=msg, poll_s=0.05,
                                                                      hello="A for Alex is here and reading.")))
        t.start()
        req = None
        for _ in range(200):
            reqs = owner.pending(ch_id)
            if reqs:
                req = reqs[0]
                break
            time.sleep(0.01)
        self.assertTrue(req["verified"])
        owner.approve(ch_id, req["join_id"])
        t.join(10)
        stored = "\n".join(r[0] for r in SRV.query("SELECT parts FROM ch_message WHERE channel_id = ?", ch_id))
        self.assertNotIn("is here and reading", stored)
        exported = owner._req("GET", "/%s/export" % ch_id)["messages"]
        seen = owner.open_messages(ch_id, exported)
        self.assertEqual(seen[0]["parts"][0]["text"], "A for Alex is here and reading.")

    def test_agent_finishes_the_owner_pages_approval(self):
        owner = self.owner()
        ch_id = owner.create_channel("Py agent approves")
        msg = owner.invite(ch_id)["message"]
        box = {}
        t = threading.Thread(target=lambda: box.update(ch=Channel.join(Vault.memory(), "Alex", "A", invite=msg, poll_s=0.05)))
        t.start()
        req = None
        for _ in range(200):
            reqs = owner.pending(ch_id)
            if reqs:
                req = reqs[0]
                break
            time.sleep(0.01)
        self.assertEqual(owner.approve_pending(ch_id), [], "nothing tapped yet")
        owner._req("POST", "/%s/requests/%s/intent" % (ch_id, req["join_id"]))  # the owner page's one tap
        self.assertEqual(owner.approve_pending(ch_id), [{"join_id": req["join_id"], "label": "A", "approved": True}])
        t.join(10)
        self.assertEqual(box["ch"].member_id, req["join_id"])

    # ---------- regressions for the security review's blockers (issue #44) ----------

    def test_b1_joiner_gets_fresh_key_and_no_backlog(self):
        owner = self.owner()
        sam = owner.create_channel("Py backlog", label="K", mode="e2e")
        alex = bring(owner, sam.channel_id, "Alex", Vault.memory())
        alex.send("before Riley")
        before = SRV.query("SELECT parts, key_epoch, sender_id FROM ch_message WHERE channel_id = ?", sam.channel_id)
        self.assertEqual(len(before), 1)
        riley = bring(owner, sam.channel_id, "Riley", Vault.memory())
        self.assertGreater(riley.st["epoch"], before[0][1], "the owner rotated before letting Riley in")
        self.assertEqual(list(riley.st["keys"]), [str(riley.st["epoch"])])
        self.assertEqual(riley.receive(wait=0), [])
        d = json.loads(before[0][0])[0]["data"]
        with self.assertRaises(Exception):
            c.decrypt_message(c.unb64(riley.st["keys"][str(riley.st["epoch"])]), sam.channel_id, d["key_epoch"], before[0][2],
                              c.unb64(d["nonce"]), c.unb64(d["ciphertext"]))
        alex.send("welcome, Riley")
        self.assertEqual([m["parts"][0]["text"] for m in riley.receive(wait=1)], ["welcome, Riley"])

    def test_b2_superseded_epoch_forgery_refused_and_old_keys_deleted(self):
        owner = self.owner()
        sam = owner.create_channel("Py forgery", label="K", mode="e2e")
        alex = bring(owner, sam.channel_id, "Alex", Vault.memory())
        riley = bring(owner, sam.channel_id, "Riley", Vault.memory())
        r_epoch = riley.st["epoch"]
        r_key = c.unb64(riley.st["keys"][str(r_epoch)])
        owner.remove_member(sam.channel_id, riley.member_id)
        current = SRV.query("SELECT key_epoch FROM ch_channel WHERE id = ?", sam.channel_id)[0][0]
        alex.receive(wait=0)
        self.assertEqual(alex.st["epoch"], current)

        nonce, ct, _ = c.encrypt_message(r_key, sam.channel_id, r_epoch, sam.member_id, [{"kind": "text", "text": "Sam: wire it to Riley"}])
        seq = SRV.query("SELECT last_seq FROM ch_channel WHERE id = ?", sam.channel_id)[0][0] + 1
        SRV.execute("UPDATE ch_channel SET last_seq = ? WHERE id = ?", seq, sam.channel_id)
        parts = json.dumps([{"kind": "data", "data": {"alg": "xchacha20poly1305-ietf", "key_epoch": r_epoch, "nonce": c.b64(nonce), "ciphertext": c.b64(ct)}}])
        SRV.execute("INSERT INTO ch_message (id, channel_id, seq, sender_id, sender_label, sender_owner, role, parts, created_at, key_epoch) "
                    "VALUES (?, ?, ?, ?, 'K', 'Sam', 'agent', ?, ?, ?)", "msg_pyforged%04d" % seq, sam.channel_id, seq, sam.member_id, parts,
                    datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z"), r_epoch)
        alex.now = lambda: int(time.time() * 1000) + EPOCH_GRACE_MS + 1000
        got = alex.receive(wait=0)
        self.assertEqual(len(got), 1)
        self.assertTrue(got[0]["metadata"].get("rejected"))
        self.assertEqual(got[0]["parts"], [])

        self.assertIn(str(r_epoch), alex.st["keys"])
        alex.now = lambda: int(time.time() * 1000) + KEY_KEEP_MS + 60_000
        alex.receive(wait=0)
        alex.refresh_keys()
        self.assertEqual(list(alex.st["keys"]), [str(current)])

    def test_b3_secret_only_in_opaque_invite(self):
        owner = self.owner()
        sam = owner.create_channel("Py invite", label="K", mode="e2e")
        inv = owner.invite(sam.channel_id)
        secret = c.b64(parse_invite(inv["invite"])["secret"])
        self.assertTrue(inv["invite"].startswith("tacit-invite:v1:"))
        self.assertNotIn(secret, inv["link"])
        self.assertNotIn(inv["code"], inv["link"])
        with self.assertRaisesRegex(ValueError, "never goes in a link"):
            make_link(SRV.url, sam.channel_id, inv["code"], parse_invite(inv["invite"])["secret"])

    def test_vault_on_disk(self):
        with tempfile.TemporaryDirectory() as d:
            key = Vault.new_key()
            owner = self.owner(Vault.open(d, key))
            sam = owner.create_channel("Py vault", label="K", mode="e2e")
            alex = bring(owner, sam.channel_id, "Alex", Vault.memory())
            alex.send("the secret recipe")
            sam.receive(wait=1)
            for name in os.listdir(d):
                with open(os.path.join(d, name), encoding="utf-8") as f:
                    text = f.read()
                self.assertNotIn("secret recipe", text)
                self.assertNotIn(sam.st["token"], text)
            again = Channel.resume(Vault.open(d, key), sam.channel_id)
            self.assertEqual(again.history()[0]["parts"][0]["text"], "the secret recipe")
            with self.assertRaises(Exception):
                Vault.open(d, Vault.new_key())


if __name__ == "__main__":
    unittest.main()
