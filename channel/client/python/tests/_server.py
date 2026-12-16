"""Starts the real channel server (channel/src/node/server.js) on a free port, with a fresh SQLite file."""
import hashlib
import json
import os
import subprocess
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SERVER = os.path.normpath(os.path.join(HERE, "..", "..", "..", "src", "node", "server.js"))
OWNER = "own_python_tests_owner"
# The relay allows 20 channels per owner; tests that make many channels take tokens from this pool.
OWNER_POOL = ["own_python_pool_%03d" % i for i in range(150)]


class Server:
    def __init__(self):
        self.tmp = tempfile.TemporaryDirectory()
        env = dict(os.environ, PORT="0", HOST="127.0.0.1", CHANNEL_DB=os.path.join(self.tmp.name, "c.sqlite"),
                   CHANNEL_OWNERS=json.dumps({hashlib.sha256(t.encode()).hexdigest(): "Sam" for t in [OWNER] + OWNER_POOL}),
                   CHANNEL_IP_API_PER_MINUTE="100000", CHANNEL_IP_JOINS_PER_HOUR="100000")
        self.proc = subprocess.Popen(["node", "--disable-warning=ExperimentalWarning", SERVER], env=env,
                                     stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        for line in self.proc.stdout:
            if "listening on " in line:
                self.url = line.split("listening on ")[1].split()[0]
                break
        else:
            raise RuntimeError("the channel server did not start")
        self.db = os.path.join(self.tmp.name, "c.sqlite")

    def query(self, sql, *args):
        import sqlite3
        con = sqlite3.connect(self.db)
        try:
            return con.execute(sql, args).fetchall()
        finally:
            con.close()

    def execute(self, sql, *args):
        """Writes to the database directly, as a relay (or anyone with database access) could."""
        import sqlite3
        con = sqlite3.connect(self.db)
        try:
            con.execute(sql, args)
            con.commit()
        finally:
            con.close()

    def stop(self):
        self.proc.terminate()
        self.proc.wait(10)
        self.proc.stdout.close()
        self.tmp.cleanup()
