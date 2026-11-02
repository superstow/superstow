# Security

## Supported versions

| Version | Supported |
| ------- | --------- |
| latest  | ✅        |

remstow is pre-1.0 and follows a rolling-latest support window. Older builds are unsupported.

## Threat model

remstow is a web app. Notes, their titles, folder names and frontmatter are encrypted in your browser before they are uploaded, under a key the server never holds: the server stores that key only wrapped under one derived from your passphrase, and it stores a hash of your login hash rather than the value your browser sends. A copy of the server's database therefore does not let anyone read notes or sign in without guessing your passphrase; the database holds what is needed to test a guess offline, and Argon2id makes each guess slow, so a long passphrase matters.

What the server can read today: note ids, how many notes there are, the size of each sealed record (the folder list and the access rules are one sealed record each), timestamps, each note's agent access level (private, shared or trusted, but not why), the shape of the edit history (kinds and times, not contents), proposal metadata, your key-derivation parameters, and account and session records, including each session's browser user agent. Search runs in the browser, so queries never reach the server. A sealed record is bound to its note, so the server cannot move one note's title onto another. It can serve an older copy of a sealed record. When it reads your sharing settings, the browser refuses a shared key older than one it has used while the vault stays unlocked, or older than a key any note it lists is sealed under. Saving a note's text and accepting a proposal also refuse a shared key older than the one this session holds, and an accept never moves a note this tab last saw under your own key onto a shared key, with these gaps: a bridge you still have connected can help the server do it; so can a server that lists the note with its details missing, since the browser then takes the key the server names; and so can a server that serves the note's details or text as they were while it was shared, as described for rolled-back notes below. It never wraps a new key for a bridge you revoked since the page loaded, as long as the server showed that bridge's real key when you revoked it; after a reload it wraps only for the bridges on your sealed list of approved ones, which the server could serve an older copy of. A revoke takes the bridge off that list before it asks the server to revoke it, and puts it back only if the revoke fails, the server still lists the bridge as connected, and you had not already revoked it since the page loaded. If the key change after a revoke does not finish, the page seals nothing new under a shared key until it does, except that a bridge you approve in that time is given the current key; private notes still save, and un-sharing still works except for a folder holding a note this browser cannot open, which is refused until you remove that note; your bridges see the new sharing rules only once it does. A note filed by a bridge whose text this browser cannot open stays where it is when you un-share its folder, as long as it is still waiting for review, shown as unreadable in the review queue; while the page stays unlocked, no new text is saved into it under a shared key, but details you change on it (its title, folder or properties) still are, and removing it takes it away from agents. Once the browser has confirmed such a note where it landed, which it does on its own in a trusted folder, un-sharing its folder is refused until you remove the note. An existing note moves toward agents only when you change or set the sharing rule that decides it, or when a note agents can already read moves or returns from the trash to somewhere more open. A private note stays private when you move it, rename it or restore it, even into a shared folder. A new note takes its folder's sharing as the server serves it then, older copy or not. What it cannot catch: a note's details served as they were earlier (its old folder, title and body), and older folder sharing settings that you then edit or move a note into. You would see the old version. A rolled-back note in a folder that was shared then is readable to your bridges again if you edit or restore it. Restoring the server from a backup has the same effect, so revoke the bridge again after a restore. The bridge also refuses an older shared key than it has used, and keeps the highest one it has opened on disk, so that holds across restarts.

A web app runs whatever code its server sends, so a compromised or compelled operator could ship code that leaks keys. Open source and reproducible builds are the mitigation; it is the same trade-off every end-to-end encrypted web app makes.

The server never serves notes to agents. Agents will connect through a bridge you run yourself, which can read only what you share with it.

**remstow does not accept security reports by email.** No email channel exists anywhere in v1.

## Reporting a vulnerability

Report privately through GitHub's private vulnerability reporting on the canonical repository — the **Security** tab, then **Report a vulnerability**. That opens a draft advisory visible only to you and the maintainer, so a report never sits in a public issue while a fix is being written.

Please include what you did, what you observed, and what you expected. A proof of concept helps but is not required.

Do not open a public issue for anything that affects confidentiality or integrity of user data. Public issues are the right place for everything else, including hardening suggestions that are not exploitable.

## Maintenance posture

Critical vulnerabilities (anything that breaks confidentiality, integrity, or availability for users) get patched as a priority release. Sub-critical issues are batched into the next regular release. CalVer (`YYYY.M.PATCH`) means dates are visible at a glance; the latest tag on GitHub is always the supported build.
