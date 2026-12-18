"""tacit-channel (Python): OWNER-LINK, as client/js/test/link.test.js. OwnerClient.link keeps the owner credential for
the person's account in the vault, never returned; an OwnerClient on that vault with no token then creates channels
under that owner. A stand-in host answers the link routes as tacitme does (server/channel-host.js) and hands out an
owner token the real relay knows; every other call is passed to the real relay."""
import hashlib
import http.server
import json
import os
import sys
import threading
import unittest
import urllib.error
import urllib.request

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.dirname(__file__))
from _server import OWNER_POOL, Server  # noqa: E402

from tacit_channel import ChannelError, OwnerClient, Vault  # noqa: E402

SRV = None
LINKED = OWNER_POOL[-1]  # a token the relay knows: what tacitme's approval would hand out


def setUpModule():
    global SRV
    SRV = Server()


def tearDownModule():
    SRV.stop()


class Host:
    """The link routes, as tacitme answers them; the person approves after `polls` pending answers."""

    def __init__(self, polls=2, outcome="approve"):
        self.started, self.polled = None, 0
        host = self

        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _send(self, status, body):
                data = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def _proxy(self):
                n = int(self.headers.get("Content-Length") or 0)
                req = urllib.request.Request(SRV.url + self.path, data=self.rfile.read(n) if n else None, method=self.command,
                                             headers={k: v for k, v in self.headers.items() if k.lower() in ("authorization", "content-type", "accept")})
                try:
                    with urllib.request.urlopen(req) as res:
                        return self._send(res.status, json.loads(res.read() or b"null"))
                except urllib.error.HTTPError as e:
                    return self._send(e.code, json.loads(e.read() or b"null"))

            def do_GET(self):
                self._proxy()

            def do_DELETE(self):
                self._proxy()

            def do_POST(self):
                if self.path == "/hub/v1/channels/owner-link":
                    host.started = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                    return self._send(201, {"user_code": "BCDF-GHJK", "verification_url": host.url + "/hub/link?code=BCDF-GHJK",
                                            "expires_in": 600, "interval": 5, "device_code": "chd_device"})
                if self.path == "/hub/v1/channels/owner-link/token":
                    assert json.loads(self.rfile.read(int(self.headers["Content-Length"])))["device_code"] == "chd_device"
                    host.polled += 1
                    if host.polled <= polls:
                        return self._send(200, {"status": "pending", "interval": 5})
                    if outcome != "approve":
                        return self._send(410, {"error": "Your person declined this link. Run tacit-channel link again for a new code."})
                    return self._send(200, {"status": "approved", "expires_at": "2027-03-18T00:00:00.000Z", "owner_token": LINKED})
                return self._proxy()

        self.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.url = "http://127.0.0.1:%d" % self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def stop(self):
        self.srv.shutdown()
        self.srv.server_close()


class LinkTest(unittest.TestCase):
    def test_link_keeps_the_credential_in_the_vault_and_create_uses_it(self):
        host = Host()
        try:
            vault = Vault.memory()
            codes = []
            r = OwnerClient.link(host.url, vault, label="Laptop agent", on_code=codes.append, poll_s=0.001)
            self.assertEqual(codes, [{"user_code": "BCDF-GHJK", "verification_url": host.url + "/hub/link?code=BCDF-GHJK", "expires_in": 600}])
            self.assertEqual(r, {"expires_at": "2027-03-18T00:00:00.000Z"})
            self.assertNotIn(LINKED, json.dumps(r) + json.dumps(codes))
            self.assertEqual(host.started, {"label": "Laptop agent"})
            self.assertEqual(host.polled, 3)
            cid = OwnerClient(host.url, None, vault).create_channel("Linked")
            want = "key:" + hashlib.sha256(LINKED.encode()).hexdigest()[:16]
            self.assertEqual(SRV.query("SELECT owner_ref FROM ch_channel WHERE id = ?", cid)[0][0], want)
            self.assertNotIn("ownerToken", vault.state["owned"][cid], "the link, not a no-account token, owns it")
            self.assertEqual(OwnerClient(host.url, "", vault).approve_pending(cid), [])
        finally:
            host.stop()

    def test_declined_code_raises_and_stores_nothing(self):
        host = Host(polls=0, outcome="decline")
        try:
            vault = Vault.memory()
            with self.assertRaises(ChannelError) as e:
                OwnerClient.link(host.url, vault, poll_s=0.001)
            self.assertEqual(e.exception.status, 410)
            self.assertIn("declined", str(e.exception))
            self.assertNotIn("links", vault.state)
            self.assertEqual(OwnerClient(host.url, None, vault).token, "")
        finally:
            host.stop()

    def test_a_relay_without_linking_says_so(self):
        with self.assertRaisesRegex(ValueError, "does not offer owner linking"):
            OwnerClient.link(SRV.url, Vault.memory(), poll_s=0.001)


if __name__ == "__main__":
    unittest.main()
