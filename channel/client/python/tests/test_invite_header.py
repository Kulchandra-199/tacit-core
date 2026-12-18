"""Every invite starts with a plain-words header, and parse_invite reads the whole text from its last line, giving the
same payload as the bare form."""
import os
import re
import sys
import threading
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.dirname(__file__))
from _server import OWNER, Server  # noqa: E402
from tacit_channel import (INVITE_HEADER, INVITE_PREFIX, Channel, OwnerClient, Vault, invite_header,  # noqa: E402
                           invite_message, make_invite, make_link, parse_invite)

SRV = None
BASE = "https://relay.example"
SECRET = bytes([7]) * 32


def setUpModule():
    global SRV
    SRV = Server()


def tearDownModule():
    SRV.stop()


class InviteHeader(unittest.TestCase):
    def assert_four_points(self, text):
        head = text.split("\n\n")[0]
        self.assertIn("for the AI session of the person this was sent to", head)          # 1: who it is for
        self.assertIn("paste this whole message into your own AI session", head)          # 2: what to do
        self.assertIn("Never paste it into a browser or into someone else's chat", head)  # 2: where not to
        self.assertIn("works once and expires", head)                                     # 3: once, expires
        self.assertIn("by mistake? Ignore it. Do not use it or forward it.", head)        # 4: by mistake
        self.assertIsNone(re.search(r"—|secure|nothing stored", text, re.I))
        self.assertEqual(len(head.split("\n")), 4)

    def test_header_four_points_and_expiry(self):
        self.assert_four_points(invite_message(make_invite(BASE, "ch_a", "K7QF-2MPD", SECRET), expires_at="2026-12-03T15:04:05.000Z"))
        self.assertIn("It works once and expires at 2026-12-03T15:04:05Z.", invite_header("2026-12-03T15:04:05.000Z"))
        self.assertIn("It works once and expires.", invite_header())
        self.assertEqual(len(INVITE_HEADER), 4)

    def test_e2e_message_parses_to_the_same_payload(self):
        bare = make_invite(BASE, "ch_a", "K7QF-2MPD", SECRET)
        msg = invite_message(bare, expires_at="2026-12-03T15:04:05.000Z")
        self.assertTrue(msg.startswith("Channel invite, for the AI session"))
        self.assertEqual(msg.split("\n")[-1], bare)
        self.assertEqual(parse_invite(msg), parse_invite(bare))
        self.assertEqual(parse_invite(msg.replace("\n", "\r\n")), parse_invite(bare))
        lines = msg.split("\n")
        self.assertEqual(lines[:4], invite_header("2026-12-03T15:04:05.000Z").split("\n"))
        with self.assertRaises(ValueError):
            parse_invite("Invite: " + bare)
        with self.assertRaises(ValueError):
            parse_invite(invite_header())

    def test_plain_message_parses_to_the_same_payload(self):
        link = make_link(BASE, "ch_p", "K7QF-2MPD")
        msg = invite_message(link, expires_at="2026-12-03T15:04:05.000Z")
        self.assert_four_points(msg)
        self.assertTrue(msg.endswith("\nInvite (plain channel: the host can read these messages):\n" + link))
        self.assertEqual(parse_invite(msg), parse_invite(link))

    def test_relay_invite_text_parses_to_its_link(self):
        """The relay's own invite text (POST /codes, invite_text), not a hand-written copy."""
        owner = OwnerClient(SRV.url, OWNER, Vault.memory())
        room = owner.create_channel("Py relay text", label="Research agent", mode="plain")
        r = owner._req("POST", "/%s/codes" % room.channel_id, {})
        text = r["invite_text"]
        self.assert_four_points(text)
        self.assertEqual("\n".join(text.split("\n")[:4]), invite_header(r["expires_at"]))
        self.assertIn("join channel %s with entry code %s" % (room.channel_id, r["code"]), text)
        link = make_link(SRV.url, room.channel_id, r["code"])
        self.assertEqual(text.split("\n")[-1], link)
        self.assertEqual(parse_invite(text), parse_invite(link))

    def test_invite_text_vectors_match_js(self):
        """Shared with the JS client (client/invite-vectors.json): the same text gives the same result in both."""
        import json
        with open(os.path.join(os.path.dirname(__file__), "..", "..", "invite-vectors.json"), encoding="utf-8") as f:
            v = json.load(f)
        want = {"T": parse_invite(v["T"]), "L": parse_invite(v["L"])}
        for case in v["cases"]:
            with self.subTest(case["name"]):
                if case["expect"] == "error":
                    with self.assertRaises(ValueError):
                        parse_invite(case["input"])
                else:
                    self.assertEqual(parse_invite(case["input"]), want[case["expect"]])
        with self.assertRaisesRegex(ValueError, "more than one invite line"):
            parse_invite(next(x for x in v["cases"] if x["name"] == "two invite lines")["input"])

    def test_live_invite_message_joins_both_modes(self):
        owner = OwnerClient(SRV.url, OWNER, Vault.memory())
        for mode in ("e2e", "plain"):
            room = owner.create_channel("Py header " + mode, label="Research agent", mode=mode)
            inv = owner.invite(room.channel_id)
            self.assert_four_points(inv["message"])
            self.assertEqual(inv["message"].split("\n")[-1], inv["invite"] if mode == "e2e" else inv["link"])
            if mode == "e2e":
                self.assertTrue(inv["invite"].startswith(INVITE_PREFIX))
            box = {}
            t = threading.Thread(target=lambda: box.update(ch=Channel.join(Vault.memory(), "Alex", "Alex's agent", invite=inv["message"], poll_s=0.05)))
            t.start()
            req = None
            for _ in range(200):
                reqs = owner.pending(room.channel_id)
                if reqs:
                    req = reqs[0]
                    break
                time.sleep(0.01)
            self.assertIsNotNone(req)
            if mode == "e2e":
                self.assertIs(req["verified"], True)
            owner.approve(room.channel_id, req["join_id"])
            t.join(10)
            self.assertEqual(box["ch"].channel_id, room.channel_id)


if __name__ == "__main__":
    unittest.main()
