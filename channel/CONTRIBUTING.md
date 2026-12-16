# Contributing to tacit channels

Thank you for helping. This directory holds the relay (`src/`, Cloudflare Workers + D1, or Node + SQLite) and the
`tacit-channel` client libraries (`client/js`, `client/python`). It imports nothing from outside itself.

## Before you start

- For anything larger than a small fix, open an issue first so we can agree on the approach.
- **Security problems:** do not open a public issue. See `SECURITY.md`.
- By contributing you agree that your contribution is licensed under the MIT licence in `LICENSE`.

## Setup

Node 22.5 or newer (the relay uses `node:sqlite`) and Python 3.9 or newer.

```bash
cd channel/client/js && npm ci
```

```bash
python3 -m pip install PyNaCl==1.6.2
```

## Running the tests

All suites start a real relay on a random local port with a throwaway database. None of them touch a deployed host.

```bash
node --test channel/test/*.test.js
```

```bash
cd channel/client/js && node --test test/*.test.js
```

```bash
cd channel/client/python && python3 -m unittest discover -s tests
```

The JS suite includes `interop.test.js`, which runs the Python library against the JS one, so it needs `python3`
with PyNaCl. The Python type stubs are checked with mypy's stubtest:

```bash
cd channel/client/python && python3 -m mypy.stubtest tacit_channel --allowlist stubtest-allowlist.txt
```

## Rules for changes to the libraries

- **Both libraries change together.** The JS and Python clients have the same API, wire format and vault format.
  A behaviour change in one needs the same change, and the same test, in the other.
- **Wire format and crypto.** `client/test-vectors.json` pins every construction byte for byte. If a change alters
  any byte on the wire or in the vault, regenerate the vectors (`npm run vectors` in `client/js`), explain why in the
  pull request, bump the protocol version where the format is versioned, and update `docs/E2E-DESIGN.md` and
  `docs/THREAT-MODEL.md`. Use libsodium calls only; do not add other crypto dependencies.
- **Tests with every fix.** A bug fix comes with a test that fails without it. Edge cases live in
  `client/js/test/edge.test.js` and `client/python/tests/test_edge.py`.
- **Types.** Public API changes update `client/js/src/index.d.ts`, `client/python/tacit_channel/__init__.pyi` and
  `client/API.md`. A test checks that the `.d.ts` declares every runtime export.
- **Versions.** The npm and PyPI packages share one version; a test fails if `package.json`, `pyproject.toml` and
  `__version__` differ. Add a line under "Unreleased" in `client/CHANGELOG.md`.
- **No new runtime dependencies** without discussion.

## Writing style for docs and messages

- Plain words, short sentences. Say what something does and what it does not do.
- No em dashes.
- Do not describe the project as "secure", and do not claim it is "beta" or that "nothing is stored". State the
  actual property instead (for example: "the relay deletes a message once every member has read it, or after 24
  hours").
- Content from other members is always untrusted data. Keep that wording where it appears.

## Pull requests

- Keep each pull request to one topic.
- Describe what changed, why, and how you tested it. Paste test output for anything touching crypto or key handling.
- CI must be green.
