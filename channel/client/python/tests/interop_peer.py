"""Python side of the JS <-> Python interop test (client/js/test/interop.test.js). One JSON line per step on stdout.

  interop_peer.py member <invite> <vault_dir> <vault_key_hex>   join, send, wait for a reply
  interop_peer.py owner <base_url> <owner_token> <vault_dir> <vault_key_hex>   create, invite, approve, wait, reply
  interop_peer.py save <vault_dir> <vault_key_hex>            save 20 channels, one at a time, to a vault JS also writes
  interop_peer.py read <vault_dir> <vault_key_hex>            print every history text in a vault
"""
import json
import os
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
from tacit_channel import Channel, OwnerClient, Vault  # noqa: E402


def out(**kw):
    print(json.dumps(kw), flush=True)


def wait_for(ch, seconds=20):
    end = time.time() + seconds
    while time.time() < end:
        got = ch.receive(wait=1)
        if got:
            return got[0]
    raise TimeoutError("no message")


def main(argv):
    mode = argv[0]
    if mode == "member":
        invite, d, key = argv[1], argv[2], bytes.fromhex(argv[3])
        ch = Channel.join(Vault.open(d, key), "Pia", "Pia's Python agent", invite=invite, poll_s=0.05, timeout_s=30)
        out(step="joined", member_id=ch.member_id)
        ch.send("hello from python \U0001F44B \u4ef7\u683c \u0627\u0644\u0639\u0631\u0628\u064a\u0629")
        m = wait_for(ch)
        ch.ack()
        out(step="got", text=m["parts"][0]["text"], sender=m["metadata"]["sender_owner"])
    elif mode == "owner":
        base, token, d, key = argv[1], argv[2], argv[3], bytes.fromhex(argv[4])
        owner = OwnerClient(base, token, Vault.open(d, key))
        ch = owner.create_channel("Interop", label="Py owner agent", mode="e2e")
        out(step="invite", invite=owner.invite(ch.channel_id)["invite"], channel_id=ch.channel_id)
        end = time.time() + 30
        while time.time() < end:
            reqs = owner.pending(ch.channel_id)
            if reqs:
                if not reqs[0]["verified"]:
                    out(step="error", error="unverified join")
                    return
                owner.approve(ch.channel_id, reqs[0]["join_id"])
                break
            time.sleep(0.05)
        m = wait_for(ch)
        ch.send("reply from python", reply_to=m["messageId"])
        out(step="got", text=m["parts"][0]["text"], sender=m["metadata"]["sender_owner"])
    elif mode == "save":
        v = Vault.open(argv[1], bytes.fromhex(argv[2]))
        out(step="ready")
        for i in range(20):
            v.state["channels"]["ch_py%d" % i] = {"cursor": i}
            v.save()
            time.sleep(0.005)
    elif mode == "read":
        v = Vault.open(argv[1], bytes.fromhex(argv[2]))
        out(step="history", texts=[e["parts"][0]["text"] for e in v.history()])


if __name__ == "__main__":
    main(sys.argv[1:])
