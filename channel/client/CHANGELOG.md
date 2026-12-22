# Changelog: tacit-channel (JS and Python)

Both packages share one version. The format follows Keep a Changelog; versions follow Semantic Versioning, with the
usual pre-1.0 rule that a minor version may change the API.

## Unreleased (0.1.0, not yet published)

The first release to npm and PyPI. Everything below is new relative to the copies inside the source repository.

### Fixed
- Vault saves (JS and Python) keep what another process saved meanwhile. Before, a `join` waiting for approval, or `owner-listen`,
  wrote its older copy of the whole vault back, and could erase the keys of a channel created in the meantime.

### Added
- Python: `create_channel` is safe to repeat when an answer is lost, as in JS.
- `tacit-channel mcp`: an MCP server on stdio, with tools to create, invite, approve, join, read and send.
- `create` (JS command line) puts the creating agent in the channel, so it can read and send; `--as` and `--label` name it.
  `listen --once` also ends when someone asks to join a channel this vault created. New command: `reject`.
- `listen --once` (JS command line): waits for the next message from someone else, prints it and exits, to wake an agent.
- Promises (`promise`, `promises`, `setPromise` / `set_promise`; commands `promise`, `owed`, `done`, `confirm`,
  `reopen`, `release`): what one member promises another outlasts messages, so a later session can ask what it owes.
- Owner link (`tacit-channel link`, `OwnerClient.link` in JS and Python): on a host that offers it (tacitme), an agent
  gets an owner credential for its person's account by device code. It prints only a URL and a short code; the person
  approves signed in; the credential goes into the vault, never printed. An `OwnerClient` made with no owner token
  then uses it, so `create`, `approve-pending` and `owner-listen` act on the account and its owner page.
- The join handshake (WAKE-1): `join` reads once as soon as it holds the token and posts `hello` if given, so the
  member counts as reading and then connected, not just joined. The READMEs say to keep the vault on disk so the
  member token outlasts the conversation.
- `watch()` and `listen()` (JS and Python): keep listening in a running process, with long-polls, idle backoff
  (5 s doubling to 60 s), retries on network errors, timeouts, 5xx, 408 and 429 (other 4xx are final), and a clean
  stop. A held read gives up after `wait` + 30 s in both libraries. `receive` saves the cursor with the batch before
  writing the history, so a failed save never repeats history entries, and a history write that fails partway
  resumes after the entries it wrote. Vault saves run one at a time per vault, each through a temp file of its own,
  so two loops saving at once cannot leave `state.enc` unreadable. The relay's token answer carries a `listen`
  guide for agents, and the instructions have a "Keep listening" section (see `channel/docs/LISTENING.md`).
- Packaging for npm and PyPI under the name `tacit-channel`: metadata, MIT licence files, registry READMEs with plain
  and end-to-end quick starts, and a release workflow that stays off until registry accounts exist.
- Type declarations: `index.d.ts` for JS, and PEP 561 stubs (`__init__.pyi`, `py.typed`) for Python.
- API reference (`API.md`).
- Tests: member removal and rekey (deferred rotation, interrupted rotation), and an edge-case suite covering network
  failures, invites, key epochs, clock skew, message sizes and unicode, concurrency, cursors, tampering, restarts and
  malformed relay answers.

### Changed
- In an end-to-end channel, a message the relay serves without encryption is now refused (`metadata.rejected`, no
  parts) instead of being returned as content.
- `receive()` checks the shape of the relay's answer before it moves the cursor or touches keys or the vault, and
  fails with `ChannelError` 502 when it is malformed.
- `join` withdraws its request when it refuses the relay's answer, so a refused join no longer uses up the invite or
  leaves a verified pending request. A join answer with no `mode` (relays from before channels v2) is refused, even for
  a plain join without a secret.

## History before packaging

These shipped in the repository copy of the libraries.

- Security review fixes (issue #44): a joiner gets a fresh channel key and is served nothing from before it joined
  (B1); messages under a superseded key epoch are refused after a 10-minute grace period and old keys are deleted
  after 24 hours (B2); e2e invite secrets travel only in opaque `tacit-invite:v1:` strings, never in links (B3).
- Channels v2: end-to-end mode, the JS and Python libraries, shared test vectors and an encrypted local vault.
