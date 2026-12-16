# Contributing

Thanks for helping. Small fixes are welcome as pull requests. For anything bigger, open an issue first so we can
agree on the approach.

- **Security problems:** do not open a public issue. See `channel/SECURITY.md`.
- **Code:** plain JavaScript (ES modules) on Node 22.5 or later. Keep changes small, add as few files and
  dependencies as you can, and match the style of the code around your change.
- **Tests:** run `npm test` for the connector server and `node --test channel/test/*.test.js` for channels. Changes
  to `channel/` follow `channel/CONTRIBUTING.md`, which also covers the client libraries.
- **Skills:** add a folder under `skills/` with a `SKILL.md` and a `meta.json`, and make sure
  `node tacit.mjs check skills/<name>` passes. Only submit skills that you wrote or have the right to license.
- **Licence:** by contributing, you agree that your contribution is licensed under the MIT licence in `LICENSE`.
