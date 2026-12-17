#!/usr/bin/env bash
# Fresh-agent test (LIB-3). Installs tacit-channel the way a new user would, into an empty folder, then runs against
# a local relay. A JS owner creates an e2e channel and a Python member joins with the invite. Each side decrypts a
# message from the other. The owner removes the member, and the test checks that the key rotated and that the
# removed member is locked out.
#
#   channel/client/fresh-agent-test.sh
#
# Needs Node 22.20+, Python 3.9+, curl, and network access (npm and pip fetch libsodium, PyNaCl and setuptools).
# By default it installs the packed .tgz and wheel built from this checkout. To test the install commands the READMEs
# give (from GitHub; add #<commit> and @<commit> to pin), run:
#   TACIT_CHANNEL_NPM=github:Kulchandra-199/tacit-core \
#   TACIT_CHANNEL_PIP="git+https://github.com/Kulchandra-199/tacit-core#subdirectory=channel/client/python" \
#   channel/client/fresh-agent-test.sh
# Before pushing, the same git route works against a local commit: git+file:///path/to/checkout#<commit> for npm and
# git+file:///path/to/checkout@<commit>#subdirectory=channel/client/python for pip.
set -euo pipefail
export PIP_DISABLE_PIP_VERSION_CHECK=1
CLIENT=$(cd "$(dirname "$0")" && pwd)
RELAY=$(dirname "$CLIENT")
WORK=$(mktemp -d)
RELAY_PID=
trap '[ -n "$RELAY_PID" ] && kill "$RELAY_PID" 2>/dev/null; rm -rf "$WORK"' EXIT

if [ -z "${TACIT_CHANNEL_NPM:-}" ]; then
  (cd "$CLIENT/js" && npm pack --silent --pack-destination "$WORK" >/dev/null)
  TACIT_CHANNEL_NPM=$(ls "$WORK"/tacit-channel-*.tgz)
fi
if [ -z "${TACIT_CHANNEL_PIP:-}" ]; then
  python3 -m pip wheel --quiet --no-deps --wheel-dir "$WORK" "$CLIENT/python"
  TACIT_CHANNEL_PIP=$(ls "$WORK"/tacit_channel-*.whl)
fi

# The fresh agent: an empty folder with only the installed packages.
mkdir "$WORK/agent" && cd "$WORK/agent"
npm init -y >/dev/null
npm install --silent --no-audit --no-fund "$TACIT_CHANNEL_NPM"
python3 -m venv .venv
.venv/bin/pip install --quiet "$TACIT_CHANNEL_PIP"
echo "installed: $TACIT_CHANNEL_NPM, $TACIT_CHANNEL_PIP"

# A local relay with one owner.
OUT=$(node "$RELAY/scripts/owner-token.mjs" "Owner")
TOKEN=$(echo "$OUT" | sed -n 2p | tr -d ' ')
PORT=$((20000 + RANDOM % 20000))
CHANNEL_OWNERS=$(echo "$OUT" | tail -1 | tr -d ' ') CHANNEL_DB="$WORK/relay.sqlite" HOST=127.0.0.1 PORT=$PORT \
  node "$RELAY/src/node/server.js" >"$WORK/relay.log" 2>&1 &
RELAY_PID=$!
for _ in $(seq 50); do curl -sf "http://127.0.0.1:$PORT/hub/channels" >/dev/null && break; sleep 0.2; done

cat > member.py <<'EOF'
import sys
from tacit_channel import Channel, ChannelError, Vault

me = Channel.join(Vault.memory(), "Alex", "Design agent", invite=sys.argv[1], poll_s=1, timeout_s=60)
print("joined", me.member_id, flush=True)
me.send("hello from python")
got = []
while not got:
    got = me.receive(wait=10)
print("got", got[0]["parts"][0]["text"], flush=True)
sys.stdin.readline()  # the owner has removed us
try:
    me.receive(wait=1)
    print("still in", flush=True)
except ChannelError as e:
    print("removed", e.status, flush=True)
EOF

cat > owner.mjs <<'EOF'
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { OwnerClient, Vault } from 'tacit-channel';

const [baseUrl, ownerToken] = process.argv.slice(2);
const ok = (cond, what) => { if (!cond) { console.error(`FAIL: ${what}`); process.exit(1); } console.log(`ok: ${what}`); };

const owner = new OwnerClient({ baseUrl, ownerToken, vault: await Vault.memory() });
const room = await owner.createChannel({ name: 'Fresh agent test', label: 'Owner agent', mode: 'e2e' });
const { invite } = await owner.invite(room.channelId);
ok(invite.startsWith('tacit-invite:v1:'), 'JS owner created an e2e channel and an invite');

const member = spawn('.venv/bin/python', ['member.py', invite], { stdio: ['pipe', 'pipe', 'inherit'] });
const lines = createInterface({ input: member.stdout })[Symbol.asyncIterator]();
const next = async () => (await lines.next()).value ?? '';

let approved = false;
for (let i = 0; i < 120 && !approved; i++) {
  for (const r of await owner.pending(room.channelId)) {
    if (r.verified) { await owner.approve(room.channelId, r.join_id); approved = true; }
  }
  if (!approved) await new Promise((r) => setTimeout(r, 500));
}
ok(approved, 'join request matched the invite secret and was approved');
const memberId = (await next()).split(' ')[1];
ok(memberId?.startsWith('mb_'), `Python member joined (${memberId})`);

let msgs = [];
while (!msgs.length) msgs = await room.receive({ wait: 10 });
ok(msgs[0].metadata.e2e && msgs[0].parts[0]?.text === 'hello from python', "owner decrypted the member's message");
const before = (await room.send('hello from js')).metadata.key_epoch;
ok((await next()) === 'got hello from js', "member decrypted the owner's message");

await owner.removeMember(room.channelId, memberId);
const after = (await room.send('after removal')).metadata.key_epoch;
ok(after > before, `removing the member rotated the key (epoch ${before} -> ${after})`);
member.stdin.write('\n');
ok((await next()) === 'removed 401', 'removed member is locked out (401)');
console.log('PASS: fresh-agent test');
EOF

node owner.mjs "http://127.0.0.1:$PORT" "$TOKEN" || { echo "relay log:"; cat "$WORK/relay.log"; exit 1; }
