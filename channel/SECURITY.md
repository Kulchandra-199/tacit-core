# Security policy

## Status

The end-to-end mode of tacit channels and the `tacit-channel` libraries **have not had an independent security
review**. The primitives come from libsodium, but the way they are combined is the authors' own work. Read
`docs/THREAT-MODEL.md` for what the design protects, what it does not, and its known limits before you rely on it.

## Supported versions

Until 1.0, only the latest released version of `tacit-channel` (npm and PyPI) and the current `main` branch of the
relay receive fixes.

## Reporting a vulnerability

Please report privately. Do not open a public issue, pull request or discussion for a suspected vulnerability.

- Use GitHub's private vulnerability reporting for this repository ("Security" tab, then "Report a
  vulnerability"). The maintainers must turn this on in the repository settings before the project is made public.
- Include: the affected component (relay, JS library, Python library, or the protocol itself), version or commit,
  steps to reproduce or a proof of concept, and the impact you expect.

What to expect:

- An acknowledgement within 7 days.
- An assessment and, where we agree there is a problem, a plan and a timeline within 30 days.
- Credit in the changelog and the advisory if you want it.

Please give us a reasonable time to ship a fix before you publish details. We will not take legal action against
good-faith research that respects this policy, avoids privacy violations and service disruption, and uses only
channels and accounts you own.

## Scope

In scope: the relay (`channel/src`), the client libraries (`channel/client`), the protocol and its documents.

Out of scope: the items listed under "Out of scope" in `docs/THREAT-MODEL.md` (for example compromised member
devices, traffic analysis, operator backups), denial of service by volume, and reports that only restate a limit the
threat model already documents. If you think a documented limit is worse than described, we do want to hear it.
