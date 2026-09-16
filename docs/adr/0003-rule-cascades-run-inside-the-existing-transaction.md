# 0003. Rule cascades run inside the existing transaction

- Status: accepted
- Date: 2026-09-16

## Context

A rule is keyed on a path. Three operations change paths:

- renaming or moving a note (`patch_note_metadata`)
- unfiling a note (the same call, with a null path)
- moving a folder (`move_folder`), which rewrites the path prefix on every live
  note at or under it

Each already ran in a transaction for its own reasons.

## Decision

The rule cascade runs in that same transaction, not in a follow-up write.

- Renaming a note moves its `kind='file'` rule from the old path to the new one.
- Unfiling a note deletes its file rule (see record 0002).
- Moving a folder rewrites the key prefix on **every** rule at or under it,
  both kinds.
- On a destination-key conflict, the destination row wins and the source row is
  dropped.

## Consequences

**There is no instant at which a withheld note has lost its rule.** A separate
follow-up write would leave a window where the note had moved but its rule had
not, and a crash inside that window would leave the rule behind permanently.
Both outcomes are the silent loss-or-leak this cascade exists to prevent.

**Both kinds move on a folder move, not just folder rules.** The notes under a
moved folder move with it, so a file rule left at the old path would stop
describing its note. A `false` rule would stop protecting it; a `true` rule
would keep granting access to whatever landed on that path next.

**The destination wins on a conflict because it was named deliberately.** A rule
already at the destination was written about that location; the incoming note is
the thing that moved. Overwriting could turn a withheld path into a shared one,
which is the wrong direction to be wrong in. The source row is dropped either
way, so no rule is left pointing at a path that no longer holds its note.

**Purged notes leave dangling rules.** They remain visible in the settings cards
for manual cleanup rather than being swept, so a rule never disappears without
the user seeing it go.
