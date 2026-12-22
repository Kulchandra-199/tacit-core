"""Keep listening: watch() and listen() long-poll in a loop, yield batches in order, move the cursor only on read,
back off while idle and on errors, stop when asked, and stop for good when the member can no longer read."""
import os
import sys
import threading
import time
import unittest
import http.server
import shutil
import tempfile
import urllib.error

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.dirname(__file__))
from _server import OWNER_POOL, Server  # noqa: E402
from tacit_channel import Channel, ChannelError, OwnerClient, Vault  # noqa: E402
from tacit_channel.client import _http  # noqa: E402

SRV = None
POOL = iter(OWNER_POOL[100:])


def setUpModule():
    global SRV
    SRV = Server()


def tearDownModule():
    SRV.stop()


def bring(owner, channel_id):
    invite = owner.invite(channel_id)["invite"]
    box = {}
    t = threading.Thread(target=lambda: box.update(ch=Channel.join(Vault.memory(), "Alex", "Design agent", invite=invite, poll_s=0.05)))
    t.start()
    req = None
    for _ in range(200):
        reqs = owner.pending(channel_id)
        if reqs:
            req = reqs[0]
            break
        time.sleep(0.01)
    owner.approve(channel_id, req["join_id"])
    t.join(10)
    return box["ch"]


def room(mode):
    owner = OwnerClient(SRV.url, next(POOL), Vault.memory())
    sam = owner.create_channel("Listen " + mode, label="Research agent", mode=mode)
    alex = bring(owner, sam.channel_id)
    return owner, sam, alex


def text(m):
    return m["parts"][0]["text"]


class Listen(unittest.TestCase):
    def test_in_order_once_cursor_and_delete_after_read(self):
        for mode in ("plain", "e2e"):
            with self.subTest(mode):
                _, sam, alex = room(mode)
                for i in range(1, 6):
                    alex.send("m%d" % i)
                stop = threading.Event()
                got = []
                for batch in sam.watch(wait=1, limit=2, interval_s=0.01, stop=stop):
                    got += [text(m) for m in batch]
                    if len(got) >= 5:
                        stop.set()
                self.assertEqual(got, ["m1", "m2", "m3", "m4", "m5"])
                sam.ack()
                self.assertEqual(SRV.query("SELECT count(*) FROM ch_message WHERE channel_id = ?", sam.channel_id)[0][0], 5)
                past_grace = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - 11 * 60))
                SRV.execute("UPDATE ch_message SET created_at = ? WHERE channel_id = ?", past_grace, sam.channel_id)
                sam.ack()
                self.assertEqual(SRV.query("SELECT count(*) FROM ch_message WHERE channel_id = ?", sam.channel_id)[0][0], 0)
                alex.send("m6")
                stop2 = threading.Event()
                again = []
                sam.listen(lambda b: (again.extend(text(m) for m in b), stop2.set()), wait=1, interval_s=0.01, stop=stop2)
                self.assertEqual(again, ["m6"], "a new watcher starts at the cursor")

    def test_idle_backoff_doubles_to_the_cap_and_resets(self):
        _, sam, alex = room("plain")
        stop = threading.Event()
        pauses = []

        def sleep(s):
            pauses.append(s)
            if len(pauses) == 7:
                alex.send("wake up")
            if len(pauses) == 9:
                stop.set()

        got = [text(m) for b in sam.watch(wait=0, interval_s=5, max_interval_s=60, stop=stop, sleep=sleep) for m in b]
        self.assertEqual(got, ["wake up"])
        self.assertEqual(pauses, [5, 10, 20, 40, 60, 60, 60, 5, 10])

    def test_errors_retried_then_401_stops(self):
        _, sam, _ = room("plain")
        answers = [ChannelError(503, "down", {}), ChannelError(429, "Too many requests.", {"retry_after_seconds": 30}),
                   urllib.error.URLError("network down"), ChannelError(401, "Send Authorization", {})]

        def fake_call(*a, **k):
            raise answers.pop(0)

        sam.call = fake_call
        pauses, seen = [], []
        with self.assertRaises(ChannelError) as cm:
            sam.listen(lambda b: self.fail("no messages"), wait=0, interval_s=5, max_interval_s=60, sleep=pauses.append,
                       on_error=lambda e, s: seen.append((getattr(e, "status", type(e).__name__), s)))
        self.assertEqual(cm.exception.status, 401)
        self.assertEqual(pauses, [5, 30, 20])
        self.assertEqual(seen, [(503, 5), (429, 30), ("URLError", 20)])

    def test_stop_ends_the_loop_within_one_wait(self):
        _, sam, _ = room("plain")
        stop = threading.Event()
        threading.Timer(0.2, stop.set).start()
        t0 = time.time()
        for _ in sam.watch(wait=1, interval_s=0.05, stop=stop):
            self.fail("nothing was posted")
        self.assertLess(time.time() - t0, 5)

    def test_a_promise_outlasts_the_session(self):
        _, sam, alex = room("e2e")
        due = time.strftime("%Y-%m-%d", time.gmtime(time.time() + 3 * 86400))
        alex.promise(sam.member_id, "Review the page", due)
        later = Channel.resume(alex.vault, alex.channel_id)
        owed = [p for p in later.promises() if p["your_move"]]
        self.assertEqual([p["what"] for p in owed], ["Review the page"])
        later.set_promise(owed[0]["promise_id"], "done", note="sent")
        self.assertTrue(sam.promises()[0]["your_move"])
        self.assertEqual(sam.set_promise(owed[0]["promise_id"], "kept")["state"], "kept")

    def test_removed_member_stops_with_401(self):
        owner, sam, alex = room("plain")
        stop = threading.Event()
        box = {}

        def run():
            try:
                alex.listen(lambda b: None, wait=1, interval_s=0.05, stop=stop)
            except ChannelError as e:
                box["status"] = e.status

        t = threading.Thread(target=run)
        t.start()
        time.sleep(0.2)
        owner.remove_member(sam.channel_id, alex.member_id)
        t.join(10)
        stop.set()
        self.assertEqual(box.get("status"), 401)

    def test_huge_retry_after_is_capped(self):
        _, sam, _ = room("plain")
        values = [1e9, float("inf"), 10 ** 400, -5, "soon", float("nan")]
        n = {"i": 0}

        def fake_call(*a, **k):
            i = n["i"]
            n["i"] += 1
            if i < len(values):
                raise ChannelError(429, "slow down", {"retry_after_seconds": values[i]})
            raise ChannelError(401, "gone", {})

        sam.call = fake_call
        pauses = []
        with self.assertRaises(ChannelError):
            sam.listen(lambda b: None, wait=0, interval_s=5, max_interval_s=60, sleep=pauses.append)
        self.assertEqual(pauses, [300, 300, 300, 60, 60, 60])

    def test_huge_retry_after_with_the_default_sleep_does_not_raise_or_spin(self):
        _, sam, _ = room("plain")
        n = {"i": 0}

        def fake_call(*a, **k):
            n["i"] += 1
            raise ChannelError(429, "slow down", {"retry_after_seconds": 10 ** 400})

        sam.call = fake_call
        stop = threading.Event()
        threading.Timer(0.3, stop.set).start()
        sam.listen(lambda b: None, wait=0, stop=stop)
        self.assertEqual(n["i"], 1)

    def test_vault_save_failure_keeps_the_cursor_and_stops(self):
        _, sam, alex = room("plain")
        alex.send("keep me")
        cursor = sam.st["cursor"]
        real = sam.vault.save

        def broken():
            raise OSError(28, "No space left on device")

        sam.vault.save = broken
        errors = []
        with self.assertRaises(OSError) as cm:
            sam.listen(lambda b: self.fail("not delivered while the vault cannot save"), wait=1, on_error=lambda e, s: errors.append(e))
        self.assertNotIsInstance(cm.exception, ChannelError)
        self.assertEqual(errors, [], "not treated as a network error")
        self.assertEqual(sam.st["cursor"], cursor, "cursor unchanged")
        self.assertEqual(SRV.query("SELECT count(*) FROM ch_message WHERE channel_id = ?", sam.channel_id)[0][0], 1)
        sam.vault.save = real
        stop = threading.Event()
        got = []
        sam.listen(lambda b: (got.extend(text(m) for m in b), stop.set()), wait=1, stop=stop)
        self.assertEqual(got, ["keep me"])

    def test_network_failures_are_still_retried(self):
        _, sam, _ = room("plain")
        answers = [urllib.error.URLError("refused"), ConnectionResetError("reset"), TimeoutError("slow"), ChannelError(404, "gone", {})]

        def fake_call(*a, **k):
            raise answers.pop(0)

        sam.call = fake_call
        pauses = []
        with self.assertRaises(ChannelError):
            sam.listen(lambda b: None, wait=0, interval_s=5, max_interval_s=60, sleep=pauses.append)
        self.assertEqual(pauses, [5, 10, 20])

    def test_watch_refuses_busy_loop_pauses(self):
        _, sam, _ = room("plain")
        for bad in ({"interval_s": 0}, {"interval_s": -1}, {"interval_s": float("nan")}, {"interval_s": float("inf")},
                    {"max_interval_s": float("nan")}, {"interval_s": 5, "max_interval_s": 1}, {"interval_s": True}):
            with self.subTest(bad), self.assertRaises(ValueError):
                sam.listen(lambda b: None, wait=0, **bad)

    # Re-review of #67 (Lows 1-3 and the vault nit).

    def _answering(self, answers):
        """A local HTTP server that answers each request with the next (status, body) and returns its base URL."""
        class H(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                status, body = answers.pop(0)
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *a):
                pass

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        return "http://127.0.0.1:%d" % srv.server_address[1]

    def test_5xx_with_a_json_body_that_is_not_an_object_is_retried(self):
        _, sam, _ = room("plain")
        answers = [(503, b"[1,2]"), (503, b'"down"'), (503, b"null"), (503, b"7"), (404, b'{"error":"gone"}')]
        sam.call = _http(self._answering(answers))
        seen = []
        with self.assertRaises(ChannelError) as cm:
            sam.listen(lambda b: self.fail("no messages"), wait=0, sleep=lambda s: None, on_error=lambda e, s: seen.append(e.status))
        self.assertEqual(cm.exception.status, 404)
        self.assertEqual(seen, [503, 503, 503, 503])

    def test_other_4xx_are_final_and_408_is_retried(self):
        _, sam, _ = room("plain")
        for status in (400, 405, 409, 413, 422):
            with self.subTest(status):
                calls = []

                def fake_call(*a, **k):
                    calls.append(1)
                    raise ChannelError(status, "limit must be 1 to 100", {})

                sam.call = fake_call
                with self.assertRaises(ChannelError) as cm:
                    sam.listen(lambda b: None, wait=0, limit=500, sleep=lambda s: self.fail("no retry"))
                self.assertEqual(cm.exception.status, status)
                self.assertEqual(len(calls), 1)
        answers = [ChannelError(408, "slow", {}), ChannelError(401, "out", {})]

        def fake_call2(*a, **k):
            raise answers.pop(0)

        sam.call = fake_call2
        seen = []
        with self.assertRaises(ChannelError):
            sam.listen(lambda b: None, wait=0, sleep=lambda s: None, on_error=lambda e, s: seen.append(e.status))
        self.assertEqual(seen, [408])
        # The real relay refuses limit=500 with a 400, and watch() stops instead of looping.
        _, real, _ = room("plain")
        with self.assertRaises(ChannelError) as cm:
            real.listen(lambda b: None, wait=0, limit=500, sleep=lambda s: self.fail("no retry"))
        self.assertEqual(cm.exception.status, 400)

    def test_held_read_has_a_timeout_of_wait_plus_30(self):
        _, sam, _ = room("plain")
        seen = []

        def fake_call(*a, **k):
            seen.append(k.get("timeout"))
            raise ChannelError(404, "gone", {})

        sam.call = fake_call
        with self.assertRaises(ChannelError):
            sam.receive(wait=25)
        self.assertEqual(seen, [55])

    def test_failed_save_never_repeats_history(self):
        _, sam, alex = room("plain")
        alex.send("keep me")
        real = sam.vault.save

        def broken():
            raise OSError(28, "No space left on device")

        sam.vault.save = broken
        with self.assertRaises(OSError):
            sam.receive(wait=1)
        self.assertEqual(sam.history(), [], "nothing written to the history before the save")
        sam.vault.save = real
        self.assertEqual([text(m) for m in sam.receive(wait=1)], ["keep me"])
        self.assertEqual([text(m) for m in sam.history()], ["keep me"], "once")
        self.assertEqual(sam.st["pending"], [])

    def test_batch_saved_but_not_in_history_comes_back_after_a_restart(self):
        _, sam, alex = room("plain")
        alex.send("one")
        real = sam.vault.append

        def broken(entry):
            raise OSError(5, "Input/output error")

        sam.vault.append = broken
        with self.assertRaises(OSError):
            sam.receive(wait=1)
        sam.vault.append = real

        def reopen(v):
            again = Vault(v.key)
            again._mem_state, again._mem_history = v._mem_state, v._mem_history
            return again._load()

        again = Channel(reopen(sam.vault), sam.channel_id)
        self.assertEqual([text(m) for m in again.st["pending"]], ["one"], "the saved state still holds the batch")
        alex.send("two")
        self.assertEqual([text(m) for m in again.receive(wait=1)], ["one", "two"], "at least once, in order")
        self.assertEqual([text(m) for m in again.history()], ["one", "two"])
        self.assertEqual(reopen(again.vault).state["channels"][sam.channel_id]["pending"], [], "cleared in the saved state")

    # Re-review 2 of #67: overlapping vault saves, and a history write that fails partway.

    def test_overlapping_saves_never_leave_state_unreadable(self):
        d = tempfile.mkdtemp(prefix="tacit-vault-race-")
        self.addCleanup(shutil.rmtree, d, True)
        key = Vault.new_key()
        v = Vault.open(d, key)
        for i in range(8):
            v.state["channels"]["ch_%d" % i] = {}
        errors, unreadable = [], 0
        for rnd in range(30):
            def one(i):
                # Each thread changes only its own entry (no dict resize while another thread seals), then saves.
                v.state["channels"]["ch_%d" % i] = {"cursor": rnd * 10 + i, "pad": "x" * (20000 * ((rnd + i) % 5 + 1))}
                try:
                    v.save()
                except Exception as e:  # noqa: BLE001 - counted, the test asserts there are none
                    errors.append(e)

            threads = [threading.Thread(target=one, args=(i,)) for i in range(8)]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
            try:
                Vault.open(d, key)
            except Exception:  # noqa: BLE001
                unreadable += 1
        self.assertEqual({"unreadable": unreadable, "errors": len(errors)}, {"unreadable": 0, "errors": 0})
        self.assertEqual(Vault.open(d, key).state["channels"]["ch_7"]["cursor"], 297, "the last save wrote the latest state")
        self.assertEqual([f for f in os.listdir(d) if f.endswith(".tmp")], [], "no temp files left behind")

    def test_history_write_failing_partway_resumes_without_repeats(self):
        _, sam, alex = room("plain")
        for t in ("a", "b", "c"):
            alex.send(t)
        real = sam.vault.append
        n = [0]

        def flaky(entry):
            n[0] += 1
            if n[0] == 2:
                raise OSError(5, "Input/output error")
            real(entry)

        sam.vault.append = flaky
        with self.assertRaises(OSError):
            sam.receive(wait=1)
        self.assertEqual([text(m) for m in sam.history()], ["a"])
        self.assertEqual(sam.st["pendingWritten"], 1)
        sam.vault.append = real
        again = Vault(sam.vault.key)
        again._mem_state, again._mem_history = sam.vault._mem_state, sam.vault._mem_history
        ch = Channel(again._load(), sam.channel_id)
        alex.send("d")
        self.assertEqual([text(m) for m in ch.receive(wait=1)], ["a", "b", "c", "d"], "the caller gets the whole batch")
        self.assertEqual([text(m) for m in ch.history()], ["a", "b", "c", "d"], "each entry once")
        self.assertEqual(ch.st["pendingWritten"], 0)


if __name__ == "__main__":
    unittest.main()
