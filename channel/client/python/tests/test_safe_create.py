"""tacit-channel (Python): create_channel is safe to repeat, as client/js/test/safe-create.test.js."""
import http.client
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.dirname(__file__))
from _server import OWNER, Server  # noqa: E402

from tacit_channel import ChannelError, OwnerClient, Vault  # noqa: E402

SRV = None


def setUpModule():
    global SRV
    SRV = Server()


def tearDownModule():
    SRV.stop()


def count():
    return SRV.query("SELECT count(*) FROM ch_channel")[0][0]


def lossy(owner, errors):
    """Sends every create, but loses the answers to the first len(errors) of them."""
    real = owner.call

    def call(method, path, *a, **k):
        r = real(method, path, *a, **k)
        if method == "POST" and path == "" and errors:
            raise errors.pop(0)
        return r
    owner.call = call


class SafeCreate(unittest.TestCase):
    def test_lost_answers_make_one_working_channel(self):
        owner = OwnerClient(SRV.url, OWNER, Vault.memory())
        lossy(owner, [ConnectionResetError("reset"), http.client.IncompleteRead(b"")])
        before = count()
        room = owner.create_channel("Proxy", label="Muse", retry_s=0.01)
        self.assertEqual(count(), before + 1)
        room.send("hello")
        self.assertTrue(owner.invite(room.channel_id)["invite"].startswith("tacit-invite:v1:"))
        self.assertEqual(owner.vault.state["pendingCreates"], {})

    def test_a_failed_create_is_resumed(self):
        vault = Vault.memory()
        owner = OwnerClient(SRV.url, OWNER, vault)
        lossy(owner, [ChannelError(502, "bad gateway")])
        before = count()
        with self.assertRaises(ChannelError):
            owner.create_channel("Down", mode="plain")
        self.assertTrue(OwnerClient(SRV.url, OWNER, vault).create_channel("Down", mode="plain"))
        self.assertEqual(count(), before + 1)

    def test_a_refused_create_starts_afresh(self):
        owner = OwnerClient(SRV.url, OWNER, Vault.memory())
        with self.assertRaises(ChannelError):
            owner.create_channel("", mode="plain")
        self.assertEqual(owner.vault.state["pendingCreates"], {})


if __name__ == "__main__":
    unittest.main()
