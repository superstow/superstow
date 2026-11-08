# Security

## Supported versions

| Version | Supported |
| ------- | --------- |
| latest  | ✅        |

superstow is pre-1.0 and follows a rolling-latest support window. Older builds are unsupported.

## Threat model

superstow is a web app. Notes, their titles, folder names and frontmatter are encrypted in your browser before they are uploaded, under a key the server never holds: the server stores that key only wrapped under one derived from your passphrase, and it stores a hash of your login hash rather than the value your browser sends. A copy of the server's database therefore does not let anyone read notes or sign in without guessing your passphrase; the database holds what is needed to test a guess offline, and Argon2id makes each guess slow, so a long passphrase matters.

What the server can read today: note ids, how many notes there are, the size of each sealed record (the folder list and the access rules are one sealed record each), timestamps, each note's agent access level (private, shared or trusted, but not why), which key each record is sealed under, the shape of the edit history (kinds and times, not contents), the model and session id an agent's bridge reports with a note or edit, proposal metadata, your key-derivation parameters, each bridge's label, public key, fingerprint and last use, the IP address of each request, the current shared key's version number, payment records, and account and session records, including each session's browser user agent. Search runs in the browser, so queries never reach the server.

A web app runs whatever code its server sends, so a compromised or compelled operator could ship code that leaks keys. Publishing the source and reproducible builds are the intended mitigation, and neither is in place yet; it is the same trade-off every end-to-end encrypted web app makes. Everything below assumes the server sends honest code and is only tampering with your data.

The server never serves notes to agents. Agents connect through a bridge you run yourself, which can read only what you share with it. A connected bridge holds a shared key, so it reads everything you share with it, by design.

### What the server cannot do

- **Read what you wrote.** It holds only sealed copies. A note's title and details are bound to that note, so it cannot move one note's title onto another.
- **Choose the key a note is sealed under.** Your browser works that out from the note's sharing and the newest shared key it knows. A key the server names for a note is never used for a new seal. Re-secure sharing does take the server's version number, only to move past it, so that number can decide the next key's number.
- **Share a private note, except by serving an old copy of it.** That case is covered below. Otherwise a note moves toward agents only when you change or set the sharing rule that decides it, or when a note agents can already read moves or returns from the trash to somewhere more open. A private note stays private when you move it, rename it or restore it, even into a shared folder.
- **Give the shared key to a bridge you did not approve.** The key goes only to bridges on your own sealed list, and a device that saw you disconnect one never gives it the key again unless you approve it again. A bridge the server adds gets nothing, and you are told at the next key change or when you choose Re-secure sharing. Until then it can sit in your list of bridges looking like any other.
- **Give a bridge a key your browser did not make.** A bridge takes only a key authenticated with the secret it gave your browser when you approved it. It also refuses a key older than the highest it has used, and remembers that on disk across restarts. It remembers the newest sharing rules it has read the same way: an older copy trusts no folder, so everything it sends waits for your review. One gap: the approval secret travels in the link the bridge opens. Your browser's history keeps it, and on a shared machine another user can read it from the process list while the opener, or a browser it started, runs. Anyone signed in to superstow who has that link can approve a bridge that has never been connected onto their own account while it waits for you: the bridge then works for their account, its first tool result names that account, and your own approve fails. A bridge that was connected to your account before, such as one you disconnected that is asking again, refuses an approval from another account, drops it, and asks you for a new one. A server with the link could also make a key this bridge takes. That is accepted: the cure is no link to click.
- **Roll this device back.** Your browser keeps a sealed record of the newest shared key, bridge list and sharing settings it has seen for your account, across reloads and in every tab. If the server sends anything older, nothing new is shared from this device until the server catches up or you choose Re-secure sharing in Settings, Agents. Private notes keep saving. One copy is only partly caught: an old copy of the rules your bridges read, resent under a new number, stops a shared save but not a new shared note or a rule edit, which go under the newest key you know.

### What the server can do, and what we accept

- **Serve a note as it was earlier.** Its old folder, title and text. This is not caught, and you would see the old version. If that copy was shared at the time and you edit it, your bridges can read the edit. Restoring the server from a backup has this effect, so choose Re-secure sharing after a restore. A proposal a bridge filed under the restored key is then refused as behind: discard it and ask again.
- **Show a new device an old world.** A device or browser profile that has never seen the newer state believes the first state it is shown. A full, consistent rollback is caught only on a device that saw something newer.
- **Show two of your devices different histories.** This is not caught.
- **Use a connected bridge to make a private note look shared.** A bridge you still have connected holds the shared key, so it can give the server a copy of a note sealed under it. A device that has seen that note under your own key since its record began keeps its text private. It keeps its details private too, with one gap: if another device moved the note out of a folder that is shared today and the server hides that move from this device, this device still places the note in that folder, so a rename, a change you accept, or Keep mine can go where your bridges can read it. A device that has not seen the note that way takes it as shared, and your next edit is readable by agents. If you open a copy under the shared key, you see that text, and from then on this device treats the note as shared.
- **Leave one damaged note shared.** If the server damages the text of a shared note so that it will not open, un-sharing its folder still works for everything else and that one note stays shared. Your bridges already held it, nothing new is sealed for it, and it is shown as unreadable with Remove. A note that will not open stays held back until you set the sharing rule that decides it, or remove it. A lock or a reload does not end that, so a note held back by mistake stays that way until you do. If the server damages the details of a shared note you have already confirmed, the note drops out of your list and cannot be removed from there, and disconnecting a bridge cannot finish moving your notes to a new key until the server serves it properly.
- **Keep a bridge on an old key.** After you disconnect one bridge, the server can hide the key change from another and keep it on the old key, which the disconnected bridge still holds. What that bridge's agent then proposes can be read by the disconnected bridge with the server's help. This is detected when the proposal arrives, not prevented: your browser never accepts a proposal under an older key than it knows is current, and the review card names the bridge and offers Disconnect, then approve it again. Four gaps: a proposal in a trusted folder lands with no review, so it never reaches that check; a note such a bridge files directly waits for you as a note, not a proposal, and keeping it has no such check; a proposal already waiting when the key changed passes it, so a disconnected bridge and the server could change one before you review it; and a device that never learned of the key change has nothing to compare against.
- **Refuse or ignore a Disconnect.** Your browser takes the bridge off your list at the click, whatever the server answers. Until a Disconnect is seen to land, nothing new is shared from this device, the bridge's row says the Disconnect is not confirmed, and retrying is the way out. Private notes keep saving.
- **Refuse service.** It can stop answering, or send documents that will not open. If it sends one of those in place of your folders or sharing settings, most changes stop until you choose Re-secure sharing, though private notes that are already open keep saving.

### For developers

Every seal under a shared key and every wrap for a bridge goes through one module, `apps/shell/src/lib/transport/seal-gate.ts`, whose header has the rule table. What it must not forget is the device record, `apps/shell/src/lib/transport/device-record.ts`: one record per account in IndexedDB (database `superstow-device`), named by an HMAC of the account id under the content key and sealed under the content key. Sign-out and erasing drafts leave it. **Settings, Agents, Forget this device** deletes it and locks, and its confirm says what is forgotten. Where there is no record, or one that will not open or be written, every shared seal, wrap and sharing edit is refused and private work runs. A proposal goes on the sealed list held over a rotation only if its body opens under the key listed for it, so one read of the queue cannot put it there.

| Claim | Where | Test |
| --- | --- | --- |
| A key the server names for a note is never used for a new seal. Re-secure sharing goes past the number the server reports (`past`) | `seal-gate.ts`, `version` and `shared` | `seal-gate.test.ts` |
| Rollback on this device is refused, across reloads | `refreshDocs` in `sealed-vault.ts`, `observeDocs` in `seal-gate.ts` | `device-record.test.ts`, "spec 26 case 2 and spec 69 across a reload" |
| Each sealed document is bound to its version, and one that is not will not open | `adForVaultDoc` in `envelope.ts`, `openDoc` in `sealed-vault.ts`, the bridge's `ad_for_vault_doc` | `device-record.test.ts`, "old documents", `shared_rules_open_only_at_the_version_they_were_sealed_for` |
| A bridge takes only an authenticated wrap | `open_shared_key` in `crates/superstow-crypto` | `crates/superstow-bridge/src/vault.rs` |
| A bridge's floors (key and sharing rules) survive restarts, and a run keeps what another saved. No file lock: two saves in the same moment can lose one raise | `Live::save` in `crates/superstow-bridge/src/main.rs`, `rules` in `vault.rs` | `the_highest_rules_read_survive_a_restart`, `a_stale_runs_revoke_keeps_the_marks_another_run_saved`, `shared_rules_below_the_highest_read_trust_nothing` |
| A proposal waiting for review under an older key is never accepted, unless it was waiting when the key moved. The gaps above apply | `keptBehind` in `sealed-vault.ts`, `refuseKeptBehind` in `http.ts`, the `held_over` list in the `bridges` document | `device-record.test.ts`, "a bridge kept on an old key" |
| A server that is honest and has not been restored from a backup cannot trigger that refusal | `apply_rotation` in `crates/superstow-engine/src/sealed.rs` refuses a rotation that leaves out a proposal waiting under its key, the propose path refuses any key but the current one, and an undo refuses a key that moved on. A read that crosses another device's rotation is refused as a stale read, and an old row of a proposal settled elsewhere as settled, not as this | `a_rotation_refuses_to_leave_out_a_proposal_waiting_under_its_key`, `a_proposal_under_a_key_that_moved_on_cannot_be_undone`, "while a read crosses another device's rotation", "an old row of one settled elsewhere" |
| A Disconnect holds whatever the server answers | `revoke` in `http.ts`, rule W5 in `seal-gate.ts` | `bridge-pins.test.ts`, `device-record.test.ts` |
| Forget leaves nothing, and a tab that had read the record does not put it back | `forgetRecord` and `syncRecord` in `sealed-vault.ts`, the record's `epoch` | `device-record-store.test.ts`, "Forget this device"; `device-record.test.ts`, "forgetting this device" |

**superstow does not accept security reports by email.** No email channel exists anywhere in v1.

## Reporting a vulnerability

Report privately through GitHub's private vulnerability reporting on the canonical repository — the **Security** tab, then **Report a vulnerability**. That opens a draft advisory visible only to you and the maintainer, so a report never sits in a public issue while a fix is being written.

Please include what you did, what you observed, and what you expected. A proof of concept helps but is not required.

Do not open a public issue for anything that affects confidentiality or integrity of user data. Public issues are the right place for everything else, including hardening suggestions that are not exploitable.

## Maintenance posture

Critical vulnerabilities (anything that breaks confidentiality, integrity, or availability for users) get patched as a priority release. Sub-critical issues are batched into the next regular release. CalVer (`YYYY.M.PATCH`) means dates are visible at a glance; the latest tag on GitHub is always the supported build.
