# Security

## Supported versions

| Version | Supported |
| ------- | --------- |
| latest  | ✅        |

mondview is pre-1.0 and follows a rolling-latest support window. Older builds are unsupported.

## Threat model

mondview holds ciphertext at rest and in transit. Note content is end-to-end encrypted; the server stores only ciphertext, metadata envelopes (note IDs, timestamps, byte lengths), and (when embeddings are enabled) encrypted vectors. The one bounded plaintext moment is in-process embedding generation — never persisted, never logged, never transmitted.

**mondview does not accept security reports by email.** No email channel exists anywhere in v1.

## Reporting a vulnerability

Report privately through GitHub's private vulnerability reporting on the canonical repository — the **Security** tab, then **Report a vulnerability**. That opens a draft advisory visible only to you and the maintainer, so a report never sits in a public issue while a fix is being written.

Please include what you did, what you observed, and what you expected. A proof of concept helps but is not required.

Do not open a public issue for anything that affects confidentiality or integrity of user data. Public issues are the right place for everything else, including hardening suggestions that are not exploitable.

## Maintenance posture

Critical vulnerabilities (anything that breaks confidentiality, integrity, or availability for users) get patched as a priority release. Sub-critical issues are batched into the next regular release. CalVer (`YYYY.M.PATCH`) means dates are visible at a glance; the latest tag on GitHub is always the supported build.
