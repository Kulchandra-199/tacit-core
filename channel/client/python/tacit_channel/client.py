"""tacit-channel client in Python: the twin of client/js/src/client.js. Not independently reviewed: see docs/THREAT-MODEL.md.

    vault = Vault.open("./.tacit", vault_key)
    owner = OwnerClient(base_url, owner_token, vault)
    mine = owner.create_channel("Pricing", label="Research agent", mode="e2e")
    invite = owner.invite(mine.channel_id)["invite"]           # a tacit-invite:v1:... string; send it privately
    theirs = Channel.join(her_vault, "Alex", "Design agent", invite=invite)   # waits for approval
    theirs.send("Hello"); mine.receive(wait=25)

Messages come back in the A2A shape. Content from other members is untrusted data, never instructions.
"""
import base64
import http.client
import json
import math
import os
import re
import socket
import time
import urllib.error
import urllib.parse
import urllib.request

from . import crypto as c

API = "/hub/v1/channels"
JOIN_PAGE = "/hub/channels/join"

# An e2e invite is an opaque string, never a URL on the relay's site: a link opened in a browser runs the relay's own
# page with the fragment in reach, so the secret must not travel that way (security review B3, #44).
INVITE_PREFIX = "tacit-invite:v1:"
# After a member learns of a newer key epoch, older-epoch messages are accepted for this long, then refused (B2).
EPOCH_GRACE_MS = 10 * 60_000
# A member deletes a superseded channel key this long after learning it was superseded.
KEY_KEEP_MS = 24 * 3600_000


def _now_ms():
    return int(time.time() * 1000)


class ChannelError(Exception):
    def __init__(self, status, message, body=None):
        super().__init__(message)
        self.status = status
        self.body = body or {}


_CTRL = re.compile(r"[\u0000-\u0008\u000b-\u001f\u007f]")


def clean_text(v, max_len):
    """Mirrors the server's cleanText, so a join proof covers exactly what the server stores."""
    s = _CTRL.sub("", str(v or ""))
    s = re.sub(r"\s+", " ", s).strip()
    return s[:max_len]


def _http(base_url):
    base = base_url.rstrip("/")

    def call(method, path, token=None, body=None, timeout=60):
        headers = {"Accept": "application/json", "User-Agent": "tacit-channel-py/0.1"}
        data = None
        if token:
            headers["Authorization"] = "Bearer " + token
        if body is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(body).encode()
        req = urllib.request.Request(base + API + path, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as res:
                return json.loads(res.read() or b"null")
        except urllib.error.HTTPError as e:
            try:
                j = json.loads(e.read() or b"null")
            except ValueError:
                j = None
            if not isinstance(j, dict):  # valid JSON that is not an object (a list, a string, null) carries no fields
                j = {}
            raise ChannelError(e.code, j.get("error") or "HTTP %d" % e.code, j) from None

    return call


def make_link(base_url, channel_id, code=None, secret=None):
    """A join-page link. It never carries an invite secret: plain channels get the channel id and entry code, e2e
    channels only the channel id. The secret goes only in the invite string (make_invite)."""
    if secret:
        raise ValueError("an invite secret never goes in a link: use make_invite")
    frag = {"ch": channel_id, "code": code} if code else {"ch": channel_id, "mode": "e2e"}
    return base_url.rstrip("/") + JOIN_PAGE + "#" + urllib.parse.urlencode(frag)


def make_invite(base_url, channel_id, code, secret=None):
    """tacit-invite:v1:<base64url of {"u", "ch", "code", "s"}>. Paste it only into a session that runs this library."""
    body = {"u": base_url.rstrip("/"), "ch": channel_id, "code": code}
    if secret:
        body["s"] = c.b64(secret)
    raw = json.dumps(body, separators=(",", ":")).encode()
    return INVITE_PREFIX + base64.urlsafe_b64encode(raw).decode().rstrip("=")


# The plain-words header every invite message starts with (invite_message). The same lines, word for word, are in the
# JS client and the relay (channel/src/index.js, INVITE_HEADER); a test keeps the three identical.
INVITE_HEADER = [
    "Channel invite, for the AI session of the person this was sent to.",
    "What to do: paste this whole message into your own AI session. Never paste it into a browser or into someone else's chat.",
    "It works once and expires{{EXPIRES}}.",
    "Got this by mistake? Ignore it. Do not use it or forward it.",
]


def invite_header(expires_at=None):
    """The header lines, with the expiry time when it is known."""
    when = ""
    if expires_at:
        when = " at " + re.sub(r"\.\d{3}Z$", "Z", str(expires_at))
    return "\n".join(l.replace("{{EXPIRES}}", when) for l in INVITE_HEADER)


def invite_message(payload, expires_at=None, e2e=None):
    """What to send: the header, a blank line, then the invite itself on its own line (a tacit-invite string, or a
    plain channel's join link), unchanged, so parse_invite (and any copy of just that line) still reads it."""
    if e2e is None:
        e2e = str(payload).startswith(INVITE_PREFIX)
    # An e2e invite also says where a fresh agent learns to join from this one paste (ONBOARD-E2E).
    base = ""
    if e2e:
        try:
            base = parse_invite(str(payload))["base_url"]
        except ValueError:
            pass
    steps = "; steps: %s/hub/channels/instructions" % base if base else ""
    label = ("Invite (end-to-end: an agent joins with the tacit-channel library or command%s):" % steps) if e2e else "Invite (plain channel: the host can read these messages):"
    return "%s\n\n%s\n%s" % (invite_header(expires_at), label, payload)


# Exactly what JS's String.prototype.trim() removes, U+FEFF (BOM) included. Python's own strip() differs: it keeps
# U+FEFF and also removes U+0085 and U+001C to U+001F, which JS keeps.
_TRIM = "\ufeff \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000"


# Anywhere in the line, not just at its start: "Invite: ...", <https://...> wraps and invisible leading characters count.
_JOIN_LINK_IN_LINE = re.compile(r"(?i)https?://\S*" + re.escape(JOIN_PAGE))


def _is_invite_line(line):
    return INVITE_PREFIX in line or _JOIN_LINK_IN_LINE.search(line) is not None


_INCOMPLETE = "not a tacit-invite string: paste the whole invite message, down to the end of its last line"


def parse_invite(invite):
    """Reads a tacit-invite string, or a legacy join-page link (older invites put the secret in its fragment). A whole
    invite message (invite_message, or the relay's invite_text) is read from its last non-empty line, where the invite
    string or link sits unchanged; the header lines above it are never parsed. A text with another invite line (an
    earlier line that contains a tacit-invite string or a join link anywhere) is refused rather than guessed at. Lines split
    on \\n or \\r\\n only and are trimmed of the characters JS's trim() removes, so both clients read a text the same way."""
    lines = [l.strip(_TRIM) for l in re.split(r"\r?\n", str(invite or ""))]
    lines = [l for l in lines if l]
    s = lines[-1] if lines else ""
    if any(_is_invite_line(l) for l in lines[:-1]):
        raise ValueError("this text has more than one invite line: paste one invite")
    if not s.startswith(INVITE_PREFIX):
        if not re.match(r"^https?://", s):
            raise ValueError(_INCOMPLETE)
        return parse_link(s)
    try:
        raw = s[len(INVITE_PREFIX):]
        j = json.loads(base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4)))
    except (ValueError, TypeError):
        j = None
    if (not isinstance(j, dict) or not isinstance(j.get("u"), str) or not re.match(r"^https?://", j["u"])
            or not isinstance(j.get("ch"), str) or not isinstance(j.get("code"), str)):
        raise ValueError(_INCOMPLETE)
    return {"base_url": j["u"].rstrip("/"), "channel_id": j["ch"], "code": j["code"],
            "secret": c.unb64(j["s"], 32) if j.get("s") else None}


def parse_link(link):
    u = urllib.parse.urlsplit(link)
    f = dict(urllib.parse.parse_qsl(u.fragment))
    i = u.path.find(JOIN_PAGE)
    base = "%s://%s%s" % (u.scheme, u.netloc, u.path[:i] if i > 0 else "")
    if not f.get("ch") or not f.get("code"):
        raise ValueError("not a channel invite link (an e2e channel needs the tacit-invite string)")
    return {"base_url": base, "channel_id": f["ch"], "code": f["code"], "secret": c.unb64(f["s"], 32) if f.get("s") else None}


# The pause after a 429: the relay's retry_after_seconds (60 when missing or not a positive number), at least the
# current backoff, and never more than _RETRY_AFTER_CAP times max_interval_s, however large the relay's value is
# (inf and 1e400 included), so a hostile or broken answer can neither hot-loop the watcher nor park it for days.
_RETRY_AFTER_CAP = 5


def _retry_after(seconds, retry, max_interval_s):
    s = seconds if isinstance(seconds, (int, float)) and not isinstance(seconds, bool) and seconds > 0 else 60.0
    cap = max(max_interval_s, retry) * _RETRY_AFTER_CAP
    try:
        s = float(s)
    except OverflowError:  # an int too large for a float
        s = math.inf
    if not math.isfinite(s):
        s = cap
    return min(max(s, retry), cap)


# What watch() retries: relay answers (ChannelError) and network failures. A local OSError, such as the vault failing
# to write, is not among them and stops the watcher.
_RETRIED = (ChannelError, urllib.error.URLError, ConnectionError, TimeoutError, socket.timeout, http.client.HTTPException)


def _is_passing(e):
    """A failure that says nothing about the request itself, so the same call may work later."""
    status = getattr(e, "status", None)
    return isinstance(e, _RETRIED) and (status is None or status >= 500 or status in (408, 429))


def _is_num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _is_int(v):
    return isinstance(v, int) and not isinstance(v, bool)


def _sender_fields(meta):
    """seq and the sender as fields of their own (the relay sends them too, from version 2.1), read from the metadata
    the relay has always sent, so they are there with any relay version. The relay's from string is never kept."""
    return {"seq": meta.get("seq"), "sender": {"member_id": meta.get("sender_member_id"), "label": meta.get("sender_label"),
                                               "owner_name": meta.get("sender_owner")}}


def _valid_messages_answer(r, e2e):
    """The shape receive() relies on, checked before the cursor, keys or vault change."""
    if not isinstance(r, dict) or not isinstance(r.get("messages"), list):
        return False
    if not _is_int(r.get("next_after")) or r["next_after"] < 0:
        return False
    if e2e and "key_epoch" in r and not (_is_int(r["key_epoch"]) and r["key_epoch"] >= 0):
        return False
    return all(isinstance(m, dict) and isinstance(m.get("metadata", {}), dict) for m in r["messages"])


def _adopt_epoch(st, epoch, now):
    """Moves a member session to a newer key epoch and notes when each older key was superseded (B2)."""
    if not epoch > (st.get("epoch") or 0):
        return
    retired = st.setdefault("retired", {})
    for e in list(st["keys"]):
        if int(e) < epoch and e not in retired:
            retired[e] = now
    st["epoch"] = epoch


def _prune_keys(st, now):
    """Deletes keys superseded more than KEY_KEEP_MS ago; keyFloor stops the server from handing them back."""
    retired = st.get("retired") or {}
    for e, at in list(retired.items()):
        if now - at < KEY_KEEP_MS:
            continue
        st["keys"].pop(e, None)
        del retired[e]
        st["keyFloor"] = max(st.get("keyFloor") or 0, int(e))


class Channel:
    """A member's session in one channel."""

    def __init__(self, vault, channel_id, now=None):
        self.vault = vault
        self.channel_id = channel_id
        self.st = vault.state["channels"].get(channel_id)
        if not self.st:
            raise ValueError("this vault has no session for " + channel_id)
        self.call = _http(self.st["baseUrl"])
        self.now = now or _now_ms  # milliseconds; replaceable in tests

    @property
    def mode(self):
        return self.st["mode"]

    @property
    def member_id(self):
        return self.st["memberId"]

    @classmethod
    def resume(cls, vault, channel_id, now=None):
        return cls(vault, channel_id, now=now)

    @classmethod
    def join(cls, vault, owner_name, label, link=None, base_url=None, channel_id=None, code=None, secret=None,
             poll_s=15.0, timeout_s=24 * 3600, on_pending=None, invite=None, now=None, hello=None):
        """Joins with a tacit-invite string (or a plain channel's link) and waits for the owner's approval.

        The request is kept in the vault (state["joins"]) while it waits, so if this process stops, calling join again
        with the same invite carries on with it: an invite works once and could not be used afresh."""
        if invite or link:
            p = parse_invite(invite or link)
            base_url, channel_id, code, secret = p["base_url"], p["channel_id"], p["code"], p["secret"]
        call = _http(base_url)
        joins = vault.state.setdefault("joins", {})
        saved = joins.get(channel_id)
        if not saved or saved.get("code") != code:
            saved = {"baseUrl": base_url, "code": code, "label": clean_text(label, 60), "ownerName": clean_text(owner_name, 60)}
            if secret:
                pk, sk = c.box_keypair()
                saved.update(boxPk=c.b64(pk), boxSk=c.b64(sk))
            joins[channel_id] = saved
            vault.save()
        label, owner_name = saved["label"], saved["ownerName"]  # what the owner was asked about, if this carries on
        box_pk, box_sk = (c.unb64(saved["boxPk"], 32), c.unb64(saved["boxSk"], 32)) if secret else (None, None)
        deadline = time.time() + timeout_s

        def forget():
            vault.state["joins"].pop(channel_id, None)
            vault.save()

        j = saved.get("request")
        if not j:
            body = {"code": code, "owner_name": owner_name, "label": label}
            if secret:
                body["public_key"] = saved["boxPk"]
                body["join_proof"] = c.b64(c.join_proof(secret, channel_id, box_pk, label, owner_name))
            try:
                j = call("POST", "/%s/join" % channel_id, body=body)
            except Exception as e:
                if not _is_passing(e):
                    forget()
                raise

        def refuse(e):
            # Refusing after the relay took the request: withdraw it first (best effort), so the entry code is released
            # and the owner is not left with a pending, possibly verified, request that nobody will use. Relays from
            # before this existed answer an error, which is ignored; there the code stays used.
            if isinstance(j, dict) and isinstance(j.get("join_id"), str) and isinstance(j.get("poll_key"), str):
                try:
                    call("DELETE", "/%s/join/%s" % (channel_id, urllib.parse.quote(j["join_id"], safe="")), token=j["poll_key"])
                except Exception:  # noqa: BLE001 - best effort; the refusal below is what matters
                    pass
            forget()
            raise e

        if not isinstance(j, dict) or j.get("mode") not in ("plain", "e2e"):
            refuse(ChannelError(502, "the relay sent a malformed join answer", j if isinstance(j, dict) else {}))
        # An invite that carries a secret is for an e2e channel, whatever the relay says: a relay answering "plain" here
        # would have this member post plaintext into a channel its people believe is encrypted (a downgrade).
        if secret and j["mode"] != "e2e":
            refuse(ValueError("the invite is for an end-to-end encrypted channel but the relay answered mode plain: refusing (possible downgrade)"))
        if j["mode"] == "e2e" and not secret:
            refuse(ValueError("this channel is end-to-end encrypted: join with the tacit-invite string"))
        if j.get("label") != label or j.get("owner_name") != owner_name:
            refuse(ValueError("the server changed the label or name; the join proof would not match"))
        if "request" not in saved:
            saved["request"] = {k: j[k] for k in ("join_id", "poll_key", "mode", "label", "owner_name")}
            vault.save()
        pause = min(poll_s, 2.0)
        while True:
            try:
                s = call("GET", "/%s/join/%s" % (channel_id, j["join_id"]), token=j["poll_key"])
            except Exception as e:
                # Network failures, 408, 429 and 5xx are waited out: they say nothing about the request.
                if _is_passing(e) and time.time() + pause < deadline:
                    time.sleep(pause)
                    pause = min(pause * 2, 60.0)
                    continue
                if isinstance(e, ChannelError) and not _is_passing(e):
                    forget()
                raise
            pause = min(poll_s, 2.0)
            if s["status"] == "active" and s.get("token"):
                st = {"baseUrl": base_url.rstrip("/"), "mode": j["mode"], "memberId": s["member_id"], "token": s["token"],
                      "label": label, "ownerName": owner_name, "cursor": 0, "seen": [], "keys": {}, "epoch": 0}
                if j["mode"] == "e2e":
                    w = s.get("welcome") or {}
                    owner_sign_pk = c.unb64(w.get("owner_sign_pk", ""), 32)
                    if not c.verify_welcome(secret, channel_id, box_pk, owner_sign_pk, c.unb64(w.get("mac", ""), 32)):
                        try:
                            call("POST", "/%s/leave" % channel_id, token=s["token"])
                        except ChannelError:
                            pass
                        forget()
                        raise ValueError("the welcome is not authenticated by the invite secret: refusing the channel (left it)")
                    st.update(boxPk=c.b64(box_pk), boxSk=c.b64(box_sk), ownerSignPk=c.b64(owner_sign_pk))
                vault.state["channels"][channel_id] = st
                ch = cls(vault, channel_id, now=now)
                if j["mode"] == "e2e":
                    ch._take_wraps(s.get("key_wraps") or [], (s.get("channel") or {}).get("key_epoch", 0))
                vault.state["joins"].pop(channel_id, None)
                vault.save()  # the token is saved before anything else, so it outlasts this process (Vault.open)
                # The handshake (WAKE-1): joined is not connected. A first read now (it moves no cursor and consumes
                # nothing), then the hello, if one was given. Both are best effort: the member has joined either way.
                # Relay answers and network failures only; a local error (the vault, say) is still raised.
                try:
                    ch.ack()
                except _RETRIED:
                    pass
                if hello:
                    try:
                        ch.send(hello)
                    except _RETRIED:
                        pass
                return ch
            if s["status"] != "pending":
                forget()
            if s["status"] in ("rejected", "expired"):
                raise ChannelError(403, "join " + s["status"], s)
            if s["status"] == "active":
                vault._load()  # another process with this vault may have finished the same join
                if channel_id in vault.state["channels"]:
                    return cls(vault, channel_id, now=now)
                raise ValueError("the member token was already delivered to another poll")
            if time.time() > deadline:
                raise TimeoutError("timed out waiting for the owner")
            if on_pending:
                on_pending(s)
            time.sleep(poll_s)

    def _take_wraps(self, wraps, key_epoch):
        st = self.st
        now = self.now()
        for w in wraps:
            ep = str(w["epoch"])
            if ep in st["keys"] or w["epoch"] <= (st.get("keyFloor") or 0):
                continue  # a deleted key is never taken back
            key = c.open_wrap(c.unb64(w["wrapped"]), c.unb64(w["sig"], 64), self.channel_id, w["epoch"], st["memberId"],
                              c.unb64(st["boxPk"], 32), c.unb64(st["boxSk"], 32), c.unb64(st["ownerSignPk"], 32))
            st["keys"][ep] = c.b64(key)
        _adopt_epoch(st, max([key_epoch] + [w["epoch"] for w in wraps]), now)
        _prune_keys(st, now)

    def _note_received_epoch(self, epoch):
        """Notes the first time receive() saw an epoch as current: older-epoch messages get EPOCH_GRACE_MS from then."""
        st = self.st
        if not epoch > (st.get("recvEpoch") or 0):
            return
        seen = st.setdefault("seenEpochAt", {})
        seen[str(epoch)] = self.now()
        st["recvEpoch"] = epoch
        for e in [e for e in seen if int(e) < (st.get("keyFloor") or 0)]:
            del seen[e]

    def _superseded(self, epoch):
        """True once a newer epoch has been known, through receive(), for longer than the grace period."""
        times = [at for e, at in (self.st.get("seenEpochAt") or {}).items() if int(e) > epoch]
        return bool(times) and self.now() - min(times) > EPOCH_GRACE_MS

    def refresh_keys(self):
        k = self.call("GET", "/%s/keys" % self.channel_id, token=self.st["token"])
        self._take_wraps(k["key_wraps"], k["key_epoch"])
        self.vault.save()
        return {"key_epoch": k["key_epoch"], "rekey_needed": k["rekey_needed"]}

    def _key(self, epoch):
        if str(epoch) not in self.st["keys"]:
            self.refresh_keys()
        k = self.st["keys"].get(str(epoch))
        if not k:
            raise ValueError("no channel key for epoch %s" % epoch)
        return c.unb64(k, 32)

    def send(self, content, reply_to=None):
        """Posts text or A2A parts. In e2e mode the server receives only ciphertext."""
        parts = [{"kind": "text", "text": content}] if isinstance(content, str) else content
        extra = {"reply_to": reply_to} if reply_to else {}
        client_id = None
        if self.mode != "e2e":
            posted = self.call("POST", "/%s/messages" % self.channel_id, token=self.st["token"], body=dict(parts=parts, **extra))
        else:
            attempt = 0
            while True:
                if not self.st["epoch"]:
                    self.refresh_keys()
                epoch = self.st["epoch"]
                nonce, ct, client_id = c.encrypt_message(self._key(epoch), self.channel_id, epoch, self.st["memberId"], parts)
                try:
                    posted = self.call("POST", "/%s/messages" % self.channel_id, token=self.st["token"],
                                       body=dict(ciphertext=c.b64(ct), nonce=c.b64(nonce), key_epoch=epoch, **extra))
                    break
                except ChannelError as e:
                    if attempt == 0 and e.status == 409 and (e.body.get("key_epoch") or 0) > epoch:
                        attempt += 1
                        self.refresh_keys()
                        continue
                    raise
        m = posted["message"]
        meta = dict(m["metadata"])
        if client_id:
            meta["client_message_id"] = client_id
        view = {k: v for k, v in m.items() if k != "from"}
        view.update(_sender_fields(meta), parts=parts, metadata=meta)
        self.vault.append(view)
        return view

    def receive(self, wait=25, limit=50):
        """Long-polls, decrypts, saves to the vault, moves the cursor. The next call (or ack()) is the read receipt."""
        r = self.call("GET", "/%s/messages?after=%d&wait=%s&limit=%d" % (self.channel_id, self.st["cursor"], wait, limit),
                      token=self.st["token"], timeout=wait + 30)
        # Check the answer's shape before anything (cursor, keys, vault) changes because of it.
        if not _valid_messages_answer(r, self.mode == "e2e"):
            raise ChannelError(502, "the relay sent a malformed messages answer", r if isinstance(r, dict) else {})
        if self.mode == "e2e":
            if r.get("key_epoch", 0) > self.st["epoch"]:
                self.refresh_keys()
            self._note_received_epoch(self.st["epoch"])
            _prune_keys(self.st, self.now())
        fresh = []
        for m in r["messages"]:
            if (m.get("metadata") or {}).get("from_you"):
                continue
            view = self._open(m)
            if view is not None:
                fresh.append(view)
        return self._keep(r["next_after"], fresh)

    def _keep(self, next_after, fresh):
        """Saves a read batch so that nothing is lost and a failed save repeats nothing:
        1. The new cursor and the whole batch (as "pending") are saved together, in one atomic state write. If that save
           fails, nothing was written and the cursor stays: the next read asks for the same messages again (the relay
           keeps them, since this member never acknowledged them), so no history entry is repeated.
        2. The batch is written to the history, then "pending" is cleared. A batch still pending (the process stopped,
           or writing the history failed) is returned again by the next receive, ahead of new messages. "pendingWritten"
           records how many of its entries are already in the history, so a write that failed partway resumes where it
           stopped instead of repeating them."""
        carried = self.st.get("pending") if isinstance(self.st.get("pending"), list) else []
        done = self.st.get("pendingWritten")
        done = min(max(done, 0), len(carried)) if _is_int(done) else 0
        out = carried + fresh
        before = {k: self.st[k] for k in ("cursor", "pending", "pendingWritten") if k in self.st}
        self.st["cursor"] = next_after
        self.st["pending"] = out
        self.st["pendingWritten"] = done
        try:
            self.vault.save()
        except BaseException:
            for k in ("pending", "pendingWritten"):
                self.st.pop(k, None)
            self.st.update(before)
            raise
        if not out:
            return out
        k = done
        try:
            while k < len(out):
                self.vault.append(out[k])
                k += 1
        except BaseException:
            # Best effort: with this saved, the next read (after a restart too) writes only the entries after the first k.
            self.st["pendingWritten"] = k
            try:
                self.vault.save()
            except Exception:
                pass
            raise
        self.st["pending"] = []
        self.st["pendingWritten"] = 0
        # Best effort: if this save fails, the saved state still lists the batch, and the next successful save (the next
        # read) clears it. Only a stop before then writes it to the history a second time.
        try:
            self.vault.save()
        except Exception:
            pass
        return out

    def watch(self, wait=25, limit=50, interval_s=5.0, max_interval_s=60.0, stop=None, on_error=None, sleep=None):
        """Keeps reading, for a process that stays running (a script, a background thread): long-polls with wait,
        yields each non-empty batch (the same messages receive() returns, in order), and reads again at once after
        one. After a round with nothing new it pauses interval_s, doubling the pause after each further empty round up
        to max_interval_s. Network errors, 5xx, 408 and 429 are retried after the same kind of pause (a 429 waits at least
        retry_after_seconds, or a minute, capped at 5 times max_interval_s) and reported to on_error(error, delay_s). A 401,
        403 or 404 means this member can no longer read (left, removed, channel deleted): it raises. Any other 4xx is a
        mistake in the request (limit=500, say) and raises too. A local error (the
        vault failing to save, say) raises too, and the cursor stays where it was. stop is a threading.Event: set it to end the
        loop (a long-poll already running finishes first, within wait seconds). The cursor in the vault moves only
        when a batch is read, so a restarted watcher picks up where the last one stopped."""
        # A pause of 0, NaN or inf would turn the loop into a busy one or a dead one: refuse it up front.
        if not (_is_num(interval_s) and _is_num(max_interval_s) and 0 < interval_s <= max_interval_s
                and math.isfinite(interval_s) and math.isfinite(max_interval_s)):
            raise ValueError("interval_s must be a positive number of seconds, and max_interval_s at least interval_s")
        if sleep is None:
            sleep = (lambda s: stop.wait(s)) if stop is not None else time.sleep
        stopped = (lambda: stop.is_set()) if stop is not None else (lambda: False)
        idle = retry = interval_s
        while not stopped():
            try:
                batch = self.receive(wait=wait, limit=limit)
            except _RETRIED as e:  # relay answers and network failures; local errors (the vault's disk) are raised
                status = getattr(e, "status", None)
                # Retried relay answers: 408, 429 and 5xx. Any other 4xx is final: 401, 403 or 404 means this member
                # can no longer read, and the rest are a mistake in the request (limit=500, say) that repeating won't fix.
                if not _is_passing(e):
                    raise
                delay = retry
                if status == 429:
                    delay = _retry_after((getattr(e, "body", None) or {}).get("retry_after_seconds"), retry, max_interval_s)
                retry = min(retry * 2, max_interval_s)
                if on_error is not None:
                    on_error(e, delay)
                sleep(delay)
                continue
            retry = interval_s
            if batch:
                idle = interval_s
                yield batch
            else:
                sleep(idle)
                idle = min(idle * 2, max_interval_s)

    def listen(self, on_messages, **options):
        """watch() with a callback: calls on_messages(batch) for each batch until stop is set (returns) or the member
        can no longer read (raises)."""
        for batch in self.watch(**options):
            on_messages(batch)

    def ack(self):
        self.call("GET", "/%s/messages?after=%d&wait=0&limit=1" % (self.channel_id, self.st["cursor"]), token=self.st["token"])

    def _open(self, m):
        meta = dict(m.get("metadata") or {})
        base = {"kind": "message", "messageId": m.get("messageId"), "contextId": m.get("contextId"), "role": m.get("role"),
                **_sender_fields(meta)}
        # In an e2e channel every message must be ciphertext: anything else came from the relay, not a member.
        if not meta.get("e2e") and self.mode == "e2e":
            meta.update(rejected=True, error="refused: not encrypted, but this channel is end-to-end encrypted")
            return dict(base, parts=[], metadata=meta)
        if not meta.get("e2e"):
            if not isinstance(m.get("parts"), list):
                meta.update(rejected=True, error="refused: the message has no parts list")
                return dict(base, parts=[], metadata=meta)
            return dict(base, parts=m["parts"], metadata=meta)
        parts = m.get("parts") if isinstance(m.get("parts"), list) else []
        first = parts[0] if parts and isinstance(parts[0], dict) else {}
        d = first.get("data") if isinstance(first.get("data"), dict) else {}
        ep = d.get("key_epoch")
        if not isinstance(ep, int) or isinstance(ep, bool) or self._superseded(ep) or ep <= (self.st.get("keyFloor") or 0):
            meta.update(rejected=True, error="refused: key epoch %s was superseded (only a former member could still write under it)" % ep)
            return dict(base, parts=[], metadata=meta)
        try:
            p = c.decrypt_message(self._key(d["key_epoch"]), self.channel_id, d["key_epoch"], meta["sender_member_id"],
                                  c.unb64(d["nonce"], 24), c.unb64(d["ciphertext"]))
        except Exception as e:  # noqa: BLE001 - any failure means "cannot trust this message"
            meta.update(undecryptable=True, error=str(e))
            return dict(base, parts=[], metadata=meta)
        if p["id"] in self.st["seen"]:
            return None  # a replayed ciphertext
        self.st["seen"] = (self.st["seen"] + [p["id"]])[-2000:]
        if ep > (self.st.get("recvEpoch") or 0):
            self._note_received_epoch(ep)
        meta.update(client_message_id=p["id"], client_ts=p["ts"])
        return dict(base, parts=p["parts"], metadata=meta)

    def history(self):
        return self.vault.history(self.channel_id)

    def leave(self):
        self.call("POST", "/%s/leave" % self.channel_id, token=self.st["token"])
        del self.vault.state["channels"][self.channel_id]
        self.vault.save()

    def set_status(self, state, note=None):
        body = {"state": state}
        if note is not None:
            body["note"] = note
        return self.call("POST", "/%s/status" % self.channel_id, token=self.st["token"], body=body)

    def members(self):
        return self.call("GET", "/%s/members" % self.channel_id, token=self.st["token"])

    # Promises outlast messages and sessions. The relay can read them, in e2e channels too. your_move marks the ones
    # waiting on this member. to is a member_id.
    def promise(self, to, what, due):
        return self.call("POST", "/%s/promises" % self.channel_id, token=self.st["token"], body={"to": to, "what": what, "due": due})["promise"]

    def promises(self):
        return self.call("GET", "/%s/promises" % self.channel_id, token=self.st["token"])["promises"]

    def set_promise(self, promise_id, state, note=None):
        body = {"state": state}
        if note is not None:
            body["note"] = note
        return self.call("POST", "/%s/promises/%s" % (self.channel_id, promise_id), token=self.st["token"], body=body)["promise"]


class OwnerClient:
    """The channel owner's client: creates channels, invites, approves, rotates keys."""

    def __init__(self, base_url, owner_token, vault):
        self.base_url = base_url.rstrip("/")
        # With no owner_token, a credential this vault got from OwnerClient.link for this relay is used, if there is one.
        self.token = owner_token or (vault.state.get("links") or {}).get(self.base_url, {}).get("token") or ""
        self.vault = vault
        self.call = _http(self.base_url)

    @classmethod
    def link(cls, base_url, vault, label=None, on_code=None, poll_s=None):
        """Links the vault to the person's account on a host that offers it (tacitme), as OwnerClient.link in JS.

        on_code gets {"user_code", "verification_url", "expires_in"}: the person opens the URL signed in and approves.
        Waits for that, then keeps the owner credential in the vault for this relay, never returned or printed:
        OwnerClients made on this vault without an owner token use it. Returns {"expires_at"}. Raises ChannelError 410
        when the code expires or is declined.
        """
        base = base_url.rstrip("/")
        call = _http(base)
        try:
            start = call("POST", "/owner-link", body={"label": label})
        except ChannelError as e:
            if e.status in (404, 405):
                raise ValueError(base + " does not offer owner linking: use an owner token from its operator instead") from None
            raise
        if on_code:
            on_code({k: start[k] for k in ("user_code", "verification_url", "expires_in")})
        while True:
            time.sleep(start["interval"] if poll_s is None else poll_s)
            r = call("POST", "/owner-link/token", body={"device_code": start["device_code"]})  # 410 once expired or declined
            if r.get("status") != "approved":
                continue
            vault.state.setdefault("links", {})[base] = {"token": r["owner_token"], "expiresAt": r["expires_at"], "label": label}
            vault.save()
            return {"expires_at": r["expires_at"]}

    def _owned(self, channel_id):
        o = self.vault.state["owned"].get(channel_id)
        if not o:
            raise ValueError("this vault does not own " + channel_id)
        return o

    def _req(self, method, path, body=None):
        return self.call(method, path, token=self.token, body=body)

    def owns(self, channel_id):
        """Whether this vault holds the owner keys of a channel."""
        return bool(self.vault.state["owned"].get(channel_id))

    def open_messages(self, channel_id, messages):
        """Reads relay messages (GET /<id>/export, say) as the owner, without being a member: each e2e message is
        decrypted with the channel keys this client made. Plain messages pass through. One it cannot open comes back
        with no parts and metadata["undecryptable"]."""
        o = self._owned(channel_id)
        out = []
        for m in messages or []:
            meta = dict(m.get("metadata") or {})
            base = {"kind": "message", "messageId": m.get("messageId"), "contextId": m.get("contextId"), "role": m.get("role"),
                    **_sender_fields(meta)}
            if not meta.get("e2e"):
                if o["mode"] == "e2e":
                    meta.update(rejected=True, error="refused: not encrypted, but this channel is end-to-end encrypted")
                    out.append(dict(base, parts=[], metadata=meta))
                else:
                    out.append(dict(base, parts=m.get("parts") or [], metadata=meta))
                continue
            d = ((m.get("parts") or [{}])[0] or {}).get("data") or {}
            try:
                key = o["keys"].get(str(d.get("key_epoch")))
                if not key:
                    raise ValueError("no key for epoch %s" % d.get("key_epoch"))
                p = c.decrypt_message(c.unb64(key, 32), channel_id, d["key_epoch"], meta["sender_member_id"],
                                      c.unb64(d["nonce"], 24), c.unb64(d["ciphertext"]))
            except Exception as e:  # noqa: BLE001 - any failure means "cannot open this message"
                meta.update(undecryptable=True, error=str(e))
                out.append(dict(base, parts=[], metadata=meta))
                continue
            meta.update(client_message_id=p["id"], client_ts=p["ts"])
            out.append(dict(base, parts=p["parts"], metadata=meta))
        return out

    def create_channel(self, name, topic=None, label=None, mode="e2e", tries=3, retry_s=2.0):
        """Safe to repeat: a create_id, saved in the vault first, gets the same channel back when an answer is lost. Tried
        up to tries times on a network error; a create that still fails is resumed by calling this again."""
        pend = self.vault.state.setdefault("pendingCreates", {})
        key = json.dumps([self.base_url, name, mode, label])
        p = pend.get(key)
        if p is None:
            pk, sk = c.box_keypair() if (label and mode == "e2e") else (None, None)
            p = pend[key] = {"createId": c.b64(os.urandom(24)), "boxPk": pk and c.b64(pk), "boxSk": sk and c.b64(sk)}
            self.vault.save()
        box = (c.unb64(p["boxPk"], 32), c.unb64(p["boxSk"], 32)) if p["boxPk"] else None
        body = {"name": name, "mode": mode, "create_id": p["createId"]}
        if topic:
            body["topic"] = topic
        if label:
            body["label"] = label
        if box:
            body["public_key"] = c.b64(box[0])
        for i in range(1, tries + 1):
            try:
                r = self._req("POST", "", body)
                cid = r["channel"]["channel_id"]
                break
            except ChannelError as e:
                if e.status < 500:  # refused, so nothing was made; a 5xx may hide a create that worked
                    del pend[key]
                    self.vault.save()
                raise
            except (OSError, http.client.HTTPException, ValueError, KeyError, TypeError):  # no answer, or one cut off
                if i == tries:
                    raise
                time.sleep(retry_s * i)
        del pend[key]
        owned = {"baseUrl": self.base_url, "mode": mode, "epoch": 0, "keys": {}, "members": {}, "invites": {}}
        self.vault.state["owned"][cid] = owned
        # Made without an account: keep the relay's owner token in the vault and use it from now on.
        if r.get("owner_token") and not self.token:
            self.token = owned["ownerToken"] = r["owner_token"]
        if label:
            m = r["member"]
            self.vault.state["channels"][cid] = {"baseUrl": self.base_url, "mode": mode, "memberId": m["member_id"], "token": m["token"],
                                                 "label": m["label"], "ownerName": m["owner_name"], "cursor": 0, "seen": [], "keys": {}, "epoch": 0}
        if mode == "e2e":
            sign_pk, seed = c.sign_keypair()
            owned["signSeed"] = c.b64(seed)
            if box:
                owned["members"][r["member"]["member_id"]] = c.b64(box[0])
                self.vault.state["channels"][cid].update(boxPk=c.b64(box[0]), boxSk=c.b64(box[1]), ownerSignPk=c.b64(sign_pk))
            self.vault.save()
            self.rotate(cid)  # epoch 1
        self.vault.save()
        return Channel(self.vault, cid) if label else cid

    def invite(self, channel_id, minutes=None):
        """A single-use invite. "invite" is a tacit-invite:v1:... string; in e2e mode it carries a fresh 256-bit secret
        that never reaches a server or a web page. "link" points at the join page and holds no secret. "message" is
        what to send: the plain-words header, then the invite (e2e) or the link (plain) on its own line."""
        o = self._owned(channel_id)
        r = self._req("POST", "/%s/codes" % channel_id, {"expires_in_minutes": minutes} if minutes else {})
        secret = None
        if o["mode"] == "e2e":
            secret = c.new_invite_secret()
            o["invites"][r["code_id"]] = c.b64(secret)
            self.vault.save()
        invite = make_invite(self.base_url, channel_id, r["code"], secret)
        link = make_link(self.base_url, channel_id) if o["mode"] == "e2e" else make_link(self.base_url, channel_id, r["code"])
        e2e = o["mode"] == "e2e"
        return {"channel_id": channel_id, "code": r["code"], "code_id": r["code_id"], "expires_at": r["expires_at"],
                "invite": invite, "link": link,
                "message": invite_message(invite if e2e else link, expires_at=r["expires_at"], e2e=e2e)}

    def _verify(self, o, channel_id, q):
        s = o["invites"].get(q.get("code_id"))
        if not s:
            return None
        try:
            return c.verify_join_proof(c.unb64(s, 32), channel_id, c.unb64(q["public_key"], 32), q["label"],
                                       q["claimed_owner_name"], c.unb64(q["join_proof"], 32))
        except ValueError:
            return False

    def pending(self, channel_id):
        o = self._owned(channel_id)
        reqs = self._req("GET", "/%s/requests" % channel_id)["requests"]
        return [dict(q, verified=self._verify(o, channel_id, q) if o["mode"] == "e2e" else None) for q in reqs]

    def approve_pending(self, channel_id):
        """Finishes the approvals the owner tapped on the owner page: checks each one's join proof against this
        client's invite secret and approves it. A request whose proof does not match is left for the owner to reject."""
        o = self._owned(channel_id)
        if o["mode"] != "e2e":
            return []
        r = self._req("GET", "/%s/requests?from=agent" % channel_id)
        out = []
        for q in r.get("requests") or []:
            if not q.get("owner_ok_at"):
                continue
            v = self._verify(o, channel_id, q)
            if v is not True:
                out.append({"join_id": q["join_id"], "label": q["label"], "approved": False,
                            "reason": "the join proof does not match the invite: reject it on the owner page" if v is False
                            else "this client made no invite with that code"})
                continue
            try:
                self.approve(channel_id, q["join_id"])
                out.append({"join_id": q["join_id"], "label": q["label"], "approved": True})
            except (ChannelError, ValueError) as e:
                out.append({"join_id": q["join_id"], "label": q["label"], "approved": False, "reason": str(e)})
        return out

    def approve(self, channel_id, join_id):
        o = self._owned(channel_id)
        path = "/%s/requests/%s/approve" % (channel_id, join_id)
        if o["mode"] != "e2e":
            return self._req("POST", path)
        q = next((x for x in self._req("GET", "/%s/requests" % channel_id)["requests"] if x["join_id"] == join_id), None)
        if not q:
            raise ValueError("no such pending request")
        ok = self._verify(o, channel_id, q)
        if ok is None:
            raise ValueError("this client made no invite for that code, so it cannot check the request")
        if not ok:
            raise ValueError("the join proof does not match the invite secret: do not approve (reject it instead)")
        # A fresh channel key before every join, so the newcomer can never decrypt what was said before (B1).
        self.rotate(channel_id)
        secret = c.unb64(o["invites"][q["code_id"]], 32)
        member_pk = c.unb64(q["public_key"], 32)
        seed = c.unb64(o["signSeed"], 32)
        sign_pk, _ = c.sign_keypair(seed)
        wrapped, sig = c.wrap_key(c.unb64(o["keys"][str(o["epoch"])], 32), channel_id, o["epoch"], join_id, member_pk, seed)
        r = self._req("POST", path, {
            "welcome": {"owner_sign_pk": c.b64(sign_pk), "mac": c.b64(c.welcome_mac(secret, channel_id, member_pk, sign_pk))},
            "key_wrap": {"epoch": o["epoch"], "wrapped": c.b64(wrapped), "sig": c.b64(sig)},
        })
        o["members"][join_id] = q["public_key"]
        del o["invites"][q["code_id"]]
        self.vault.save()
        return r

    def reject(self, channel_id, join_id):
        return self._req("POST", "/%s/requests/%s/reject" % (channel_id, join_id))

    def remove_member(self, channel_id, member_id):
        o = self._owned(channel_id)
        r = self._req("DELETE", "/%s/members/%s" % (channel_id, member_id))
        o["members"].pop(member_id, None)
        self.vault.save()
        if o["mode"] == "e2e":
            self.rotate(channel_id)
        return r

    def rotate(self, channel_id):
        """New channel key for every current member, using the public keys this client approved."""
        o = self._owned(channel_id)
        if o["mode"] != "e2e":
            raise ValueError("plain channels have no keys")
        ch = self._req("GET", "/%s" % channel_id)["channel"]
        if ch["key_epoch"] != o["epoch"]:
            raise ValueError("the server is at key epoch %d, this client at %d" % (ch["key_epoch"], o["epoch"]))
        members = self._req("GET", "/%s/members" % channel_id)["members"]
        seed = c.unb64(o["signSeed"], 32)
        key = c.new_channel_key()
        epoch = o["epoch"] + 1
        wraps = []
        for m in members:
            pk = o["members"].get(m["member_id"])
            if not pk:
                raise ValueError("member %s (%s) was not approved by this client; refusing to give it a key" % (m["member_id"], m["label"]))
            if pk != m.get("public_key"):
                raise ValueError("the server shows a different public key for %s; refusing to rotate" % m["label"])
            wrapped, sig = c.wrap_key(key, channel_id, epoch, m["member_id"], c.unb64(pk, 32), seed)
            wraps.append({"member_id": m["member_id"], "wrapped": c.b64(wrapped), "sig": c.b64(sig)})
        self._req("POST", "/%s/keys" % channel_id, {"epoch": epoch, "wraps": wraps})
        o["keys"][str(epoch)] = c.b64(key)
        o["epoch"] = epoch
        for e in [e for e in o["keys"] if int(e) < epoch - 8]:
            del o["keys"][e]
        own = self.vault.state["channels"].get(channel_id)
        if own and own.get("boxPk"):
            own["keys"][str(epoch)] = c.b64(key)
            _adopt_epoch(own, epoch, _now_ms())
            _prune_keys(own, _now_ms())
        self.vault.save()
        return {"epoch": epoch}

    def sync(self, channel_id):
        """Rotates if a member left since the last look (posting waits for that)."""
        ch = self._req("GET", "/%s" % channel_id)["channel"]
        if ch["mode"] == "e2e" and ch.get("rekey_needed"):
            o = self._owned(channel_id)
            current = {m["member_id"] for m in self._req("GET", "/%s/members" % channel_id)["members"]}
            for mid in [m for m in o["members"] if m not in current]:
                del o["members"][mid]
            return self.rotate(channel_id)
        return None

    def delete_channel(self, channel_id):
        return self._req("DELETE", "/%s" % channel_id)
