# Publishing tacit-channel

Publishing runs only from the public repository, github.com/Kulchandra-199/tacit-core. The private tacitme repo keeps
this copy of `channel/` in sync but has no publish workflow.

Until the first release, agents install from GitHub (`npm install github:Kulchandra-199/tacit-core` and
`pip install "git+https://github.com/Kulchandra-199/tacit-core#subdirectory=channel/client/python"`). The npm git install
uses the repository-root `package.json`, which mirrors `js/package.json` (a test fails if they differ). Bump its
version together with the others.

Status: **not published.** Both packages are ready to build, and the release workflow
(`.github/workflows/publish-channel-client.yml`) is switched off until the owner has registry accounts. Nothing in
this repository holds a registry token.

| Registry | Package          | Source                   | Built by                      |
| -------- | ---------------- | ------------------------ | ----------------------------- |
| npm      | `tacit-channel`  | `channel/client/js`      | `npm pack`                    |
| PyPI     | `tacit-channel`  | `channel/client/python`  | `python -m build`             |

The import names are `tacit-channel` (JS) and `tacit_channel` (Python).

## One-time setup (owner)

1. **Decide where the source lives publicly.** Both manifests point `repository` / `project.urls` at
   the public repository `github.com/Kulchandra-199/tacit-core`. If the libraries move again, update `repository`,
   `homepage` and `bugs` in `js/package.json` and `[project.urls]` in `python/pyproject.toml` first. npm provenance
   only works when the workflow runs in a public repository.
2. **npm.** Create an npm account with two-factor auth. Create a granular access token that can publish only
   `tacit-channel` (after the first publish; for the very first one, a token with publish rights on new packages).
   In GitHub: Settings > Environments > New environment `npm`, add yourself as a required reviewer, and add the token
   as the environment secret `NPM_TOKEN`.
3. **PyPI.** Create a PyPI account with two-factor auth. Under "Publishing", add a pending trusted publisher for
   project `tacit-channel`: this repository, workflow `publish-channel-client.yml`, environment `pypi`. In GitHub,
   create the environment `pypi` with yourself as a required reviewer. No token is needed.
4. **Turn the workflow on.** Settings > Secrets and variables > Actions > Variables: add `PUBLISH_CHANNEL_CLIENT`
   with the value `true`. Delete it again to switch publishing off.

## Each release

1. Bump the version in all four places (a test fails if they differ):
   the root `package.json`, `js/package.json`, `python/pyproject.toml`, `python/tacit_channel/__init__.py`. If the minor or major changes,
   also bump the User-Agent strings in `js/src/client.js` and `python/tacit_channel/client.py`.
2. Run the suites locally:
   ```bash
   (cd channel/client/js && npm ci && node --test test/*.test.js)
   ```
   ```bash
   (cd channel/client/python && python3 -m unittest discover -s tests)
   ```
3. Dry run: Actions > "Publish tacit-channel (disabled)" > Run workflow, with "dry_run" checked. Download the
   `tacit-channel-dist` artifact and look inside the tarball and the wheel.
4. Verify the built artifacts by hand (see "Verify the artifacts" below): install the `.tgz`, the wheel and the
   sdist into clean environments and run the README examples against a disposable local relay.
5. Publish: run it again with "dry_run" unchecked and "confirm_version" set to the exact version. Approve the
   `npm` and `pypi` environment deployments when GitHub asks.
6. Tag the commit `channel-client-vX.Y.Z` and push the tag.

## Dry runs without CI

```bash
cd channel/client/js && npm pack --dry-run
```

```bash
cd channel/client/python && python3 -m build --outdir /tmp/tacit-dist . && python3 -m twine check /tmp/tacit-dist/*
```

## Verify the artifacts

Run from the repository root after building into `dist/` (or after downloading the workflow's artifact). Use a
disposable relay with a throwaway owner token, never a production host or real data.

1. Look inside each artifact: the tarball holds `LICENSE`, `README.md`, `package.json` and `src/` only; the wheel holds
   `tacit_channel/` and `dist-info/licenses/LICENSE`; the sdist holds no tests. Each `LICENSE` matches `channel/LICENSE`.
   ```bash
   tar tzvf dist/npm/tacit-channel-*.tgz && python3 -m zipfile -l dist/pypi/*.whl && tar tzvf dist/pypi/*.tar.gz
   ```
2. Start a disposable relay (temporary SQLite file, a random owner token, listening on 127.0.0.1 only):
   ```bash
   export OWNER_TOKEN="own_fixture_$(openssl rand -hex 12)"
   ```
   ```bash
   PORT=8799 HOST=127.0.0.1 CHANNEL_DB=$(mktemp -d)/fixture.sqlite CHANNEL_OWNERS="{\"$(printf %s "$OWNER_TOKEN" | sha256sum | cut -d' ' -f1)\":\"Test\"}" node channel/src/node/server.js
   ```
3. In an empty directory, `npm init -y && npm install /path/to/tacit-channel-X.Y.Z.tgz`, then run the JS README
   plain and e2e examples with `baseUrl: 'http://127.0.0.1:8799'`.
4. In two fresh virtual environments, `pip install` the wheel in one and the sdist in the other, then run the Python
   README examples from a directory outside the repository (`python -I`, so nothing is imported from the checkout).
5. Expect: plain and e2e messages arrive; e2e join requests show `verified` true; after `removeMember` /
   `remove_member` the removed session gets 401. Stop the relay and delete its database.
