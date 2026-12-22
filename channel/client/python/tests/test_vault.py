"""Vaults opened on one folder by several processes keep each other's changes (the rules of client/js/src/vault.js)."""
import os
import tempfile
import threading
import unittest

from tacit_channel import Vault


class SharedVault(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = tmp.name
        self.key = Vault.new_key()

    def open(self):
        return Vault.open(self.dir, self.key)

    def test_saves_merge_field_by_field(self):
        a = self.open()
        a.state["owned"]["ch_1"] = {"epoch": 1, "keys": {"1": "k1"}, "note": None}
        a.state["channels"]["ch_gone"] = {"cursor": 1}
        a.save()
        b = self.open()
        b.state["owned"]["ch_1"]["epoch"] = 2
        b.state["owned"]["ch_1"]["keys"]["2"] = "k2"
        b.state["owned"]["ch_2"] = {"epoch": 1}
        b.save()
        a.state["owned"]["ch_1"]["seen"] = 5  # a still has epoch 1 in memory
        del a.state["channels"]["ch_gone"]
        a.save()
        state = self.open().state
        self.assertEqual(state["owned"], {
            "ch_1": {"epoch": 2, "keys": {"1": "k1", "2": "k2"}, "note": None, "seen": 5}, "ch_2": {"epoch": 1}})
        self.assertEqual(state["channels"], {})

    def test_many_vaults_saving_at_once_lose_nothing(self):
        def work(i):
            v = self.open()
            for n in range(10):
                v.state["channels"]["ch_%d_%d" % (i, n)] = {"cursor": n}
                v.save()
        threads = [threading.Thread(target=work, args=(i,)) for i in range(6)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(len(self.open().state["channels"]), 60)
        self.assertEqual(sorted(os.listdir(self.dir)), ["state.enc"], "no lock or temp file left behind")

    def test_a_dead_process_lock_is_cleared(self):
        lock = os.path.join(self.dir, "state.lock")
        os.mkdir(lock)
        os.utime(lock, (0, 0))
        v = self.open()
        v.state["channels"]["ch_1"] = {"cursor": 1}
        v.save()
        self.assertIn("ch_1", self.open().state["channels"])
        self.assertFalse(os.path.exists(lock))


if __name__ == "__main__":
    unittest.main()
