# Security

## Supported versions

| Version | Supported |
| ------- | --------- |
| latest  | ✅        |

mondview is pre-1.0 and follows a rolling-latest support window. Older builds are unsupported.

## Threat model

Notes are plaintext Markdown files in a folder on your machine — that is the point: your tools, your files. What protects them at rest is your operating system's disk encryption and file permissions, the same things that protect any local document. mondview adds no second layer on your own disk, because a second key you never type duplicates full-disk encryption while making your notes unreadable to everything else.

What does leave the machine is sealed. Sync and the agent relay are the only paths off the device, and both carry ciphertext under keys the server never holds: the relay stores note bodies encrypted (metadata such as paths and timestamps is plaintext, because search and review need it) and embeddings are stored encrypted. Unshared folders are absent from the relay entirely rather than filtered there. Desktop-side embedding generation over local files happens in-process and persists only an encrypted vector.

**mondview does not accept security reports by email.** No email channel exists anywhere in v1.

**mondview does not accept security reports by email.** No email channel exists anywhere in v1.

## Reporting a vulnerability

Report privately through GitHub's private vulnerability reporting on the canonical repository — the **Security** tab, then **Report a vulnerability**. That opens a draft advisory visible only to you and the maintainer, so a report never sits in a public issue while a fix is being written.

Please include what you did, what you observed, and what you expected. A proof of concept helps but is not required.

Do not open a public issue for anything that affects confidentiality or integrity of user data. Public issues are the right place for everything else, including hardening suggestions that are not exploitable.

## Maintenance posture

Critical vulnerabilities (anything that breaks confidentiality, integrity, or availability for users) get patched as a priority release. Sub-critical issues are batched into the next regular release. CalVer (`YYYY.M.PATCH`) means dates are visible at a glance; the latest tag on GitHub is always the supported build.
