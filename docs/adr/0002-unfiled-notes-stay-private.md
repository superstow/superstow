# 0002. Unfiled notes stay private

- Status: accepted
- Date: 2026-09-16

## Context

A note can have no path. Per-file sharing raised the question of whether such a
note can be shared with an agent.

## Decision

It cannot. A note with no path has no key a rule could attach to, and the
share/trust controls are hidden for it rather than disabled.

Unfiling a note deletes its file rule.

## Consequences

**It matches the default-refuse rationale already in place.** An unfiled note
sits in no folder, so no folder can have shared it, and defaulting the other way
would make "share a folder" quietly mean "share a folder and everything
homeless".

**There is no ambiguous disclosure state.** The alternative -- keeping a rule
aside while the note is unfiled -- would silently re-grant access the moment the
note was filed anywhere at all, including somewhere the user considers private.

**The controls are hidden, not greyed out.** A disabled "Share with agents"
would suggest the note is merely ineligible today. Hiding it says the question
does not apply, and the way to ask it is to file the note.

**Restoring a trashed note keeps its rule.** Trash is not unfiling: a restored
note comes back at its own path and re-enters with the share it had.
