# Security

## Supported versions

| Version | Supported |
| ------- | --------- |
| latest  | ✅        |

remstow is pre-1.0 and follows a rolling-latest support window. Older builds are unsupported.

## Threat model

remstow is a web app. Notes, their titles, folder names and frontmatter are encrypted in your browser before they are uploaded, under a key the server never holds: the server stores that key only wrapped under one derived from your passphrase, and it stores a hash of your login hash rather than the value your browser sends. A copy of the server's database therefore does not let anyone read notes or sign in without guessing your passphrase; the database holds what is needed to test a guess offline, and Argon2id makes each guess slow, so a long passphrase matters.

What the server can read today: note ids, how many notes there are, the size of each sealed record (the folder list and the access rules are one sealed record each), timestamps, each note's agent access level (private, shared or trusted, but not why), the shape of the edit history (kinds and times, not contents), proposal metadata, your key-derivation parameters, and account and session records, including each session's browser user agent. Search runs in the browser, so queries never reach the server. A sealed record is bound to its note, so the server cannot move one note's title onto another, but it could serve an older copy of one.

A web app runs whatever code its server sends, so a compromised or compelled operator could ship code that leaks keys. Open source and reproducible builds are the mitigation; it is the same trade-off every end-to-end encrypted web app makes.

The server never serves notes to agents. Agents will connect through a bridge you run yourself, which can read only what you share with it.

**remstow does not accept security reports by email.** No email channel exists anywhere in v1.

## Reporting a vulnerability

Report privately through GitHub's private vulnerability reporting on the canonical repository — the **Security** tab, then **Report a vulnerability**. That opens a draft advisory visible only to you and the maintainer, so a report never sits in a public issue while a fix is being written.

Please include what you did, what you observed, and what you expected. A proof of concept helps but is not required.

Do not open a public issue for anything that affects confidentiality or integrity of user data. Public issues are the right place for everything else, including hardening suggestions that are not exploitable.

## Maintenance posture

Critical vulnerabilities (anything that breaks confidentiality, integrity, or availability for users) get patched as a priority release. Sub-critical issues are batched into the next regular release. CalVer (`YYYY.M.PATCH`) means dates are visible at a glance; the latest tag on GitHub is always the supported build.
