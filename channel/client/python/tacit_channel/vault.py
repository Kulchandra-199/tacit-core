"""Client-side storage, encrypted at rest; the same files and format as client/js/src/vault.js.

A vault directory holds state.enc (one record: keys, tokens, cursors) and history.enc.jsonl (one record per message).
Each record is {"v":1,"n":<nonce>,"c":<crypto_secretbox ciphertext of UTF-8 JSON>} under a 32-byte key.
"""
import contextlib
import json
import os
import secrets
import threading
import time

from . import crypto as c

LOCK_STALE_S = 10  # a save takes milliseconds: a lock this old was left by a process that died


def _merge(base, ours, disk):
    """What to write: the state on disk with only this vault's own changes since base put on top, field by field.
    Another process (a join waiting for approval, an MCP server) may have saved a channel or a new key meanwhile."""
    out = dict(disk)
    for k in {**base, **ours}:
        if k in base and k in ours and base[k] == ours[k]:
            continue
        if k not in ours:
            out.pop(k, None)
        elif isinstance(ours[k], dict) and isinstance(disk.get(k), dict):
            out[k] = _merge(base[k] if isinstance(base.get(k), dict) else {}, ours[k], disk[k])
        else:
            out[k] = ours[k]
    return out


class Vault:
    def __init__(self, key, directory=None):
        if not isinstance(key, (bytes, bytearray)) or len(key) != 32:
            raise ValueError("the vault key must be 32 bytes")
        self.key = bytes(key)
        self.dir = directory
        self.state = {"v": 1, "channels": {}, "owned": {}}
        self._base = {}
        self._mem_state = None
        self._mem_history = []
        self._save_lock = threading.Lock()  # saves run one at a time per vault (see save)

    new_key = staticmethod(c.new_vault_key)

    @classmethod
    def open(cls, directory, key):
        os.makedirs(directory, mode=0o700, exist_ok=True)
        return cls(key, directory)._load()

    @classmethod
    def memory(cls, key=None):
        return cls(key or c.new_vault_key())._load()

    def _path(self, name):
        return os.path.join(self.dir, name)

    def _read_state(self):
        """The saved state, or None. Raises on a wrong key or a changed file."""
        text = self._mem_state
        if self.dir:
            try:
                with open(self._path("state.enc"), encoding="utf-8") as f:
                    text = f.read()
            except FileNotFoundError:
                pass
        return c.open_record(self.key, json.loads(text)) if text else None

    def _load(self):
        self.state = self._read_state() or self.state
        self.state.setdefault("channels", {})
        self.state.setdefault("owned", {})
        self._base = json.loads(json.dumps(self.state))  # as last read or saved here, to tell this vault's changes apart
        return self

    @contextlib.contextmanager
    def _locked(self):
        """One save at a time across processes, JS ones too: mkdir fails while another holds the lock."""
        lock = self._path("state.lock")
        while True:
            try:
                os.mkdir(lock)
                break
            except FileExistsError:
                pass
            with contextlib.suppress(OSError):  # released meanwhile
                if time.time() - os.stat(lock).st_mtime > LOCK_STALE_S:
                    os.rmdir(lock)
            time.sleep(0.01)
        try:
            yield
        finally:
            with contextlib.suppress(OSError):
                os.rmdir(lock)

    def save(self):
        """Saves run one at a time per vault: two listener threads, or a watcher and a send, may save at once, and
        overlapping writes must never leave state.enc unreadable (it holds every member token and key). The state is
        sealed inside the lock, so the last save always writes the latest state. Each write has a temp name of its own
        (process id and a random suffix), so no two writes ever share one, in this process or another. On disk, other
        processes' changes are kept (_merge)."""
        with self._save_lock, self._locked() if self.dir else contextlib.nullcontext():
            ours = json.loads(json.dumps(self.state))
            disk = self._read_state() if self.dir else None
            text = json.dumps(c.seal_record(self.key, ours if disk is None else _merge(self._base, ours, disk)))
            if not self.dir:
                self._mem_state = text
                return
            tmp = self._path("state.enc.%d.%s.tmp" % (os.getpid(), secrets.token_hex(8)))
            try:
                fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                with os.fdopen(fd, "w", encoding="utf-8") as f:
                    f.write(text)
                os.replace(tmp, self._path("state.enc"))
            except BaseException:
                try:
                    os.remove(tmp)
                except OSError:
                    pass
                raise
            self._base = ours

    def append(self, entry):
        line = json.dumps(c.seal_record(self.key, entry))
        if not self.dir:
            self._mem_history.append(line)
            return
        fd = os.open(self._path("history.enc.jsonl"), os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        with os.fdopen(fd, "a", encoding="utf-8") as f:
            f.write(line + "\n")

    def history(self, channel_id=None):
        if self.dir:
            try:
                with open(self._path("history.enc.jsonl"), encoding="utf-8") as f:
                    lines = [l for l in f.read().split("\n") if l]
            except FileNotFoundError:
                lines = []
        else:
            lines = self._mem_history
        out = [c.open_record(self.key, json.loads(l)) for l in lines]
        return [e for e in out if e.get("contextId") == channel_id] if channel_id else out
