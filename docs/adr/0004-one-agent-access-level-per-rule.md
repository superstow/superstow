# 0004. One agent access level per rule

- Status: accepted
- Date: 2026-10-09

## Context

Each rule carried two independent flags: `agent_readable` (a tri-state for
sharing) and `auto_accept` (the review-queue bypass). People think about a
folder or a note in one step -- agents cannot see it, agents can see it and
suggest, or agents can see it and change it -- and the two flags allowed states
nobody wanted, such as trusted but unreadable. The code spent effort refusing
and cleaning those up, and "untrust" deleted the whole row, which also unshared
it.

## Decision

Each rule holds one level: `private`, `shared` or `trusted`. The nearest rule
covering a path decides, in either direction; with no covering rule, or for an
unfiled note, the level is private.

- `shared`: agents read it; their writes go to the review queue.
- `trusted`: agents read it and their writes land directly, with provenance and
  undo, under the per-pairing hourly cap. An edit written against an older
  snapshot than the note now holds goes to review instead.

Clearing a rule (`null` on the wire) is distinct from setting `private`: a
cleared item inherits again, a private one stays closed inside a shared or
trusted parent. A request that omits the level is refused rather than read as
"clear", so an older client cannot silently open what a private rule held back.

A note and a folder can share a path (`work.md` beside `work/`), and the table
holds one row per path. Setting a level of the other kind on an occupied path is
refused rather than overwriting the existing rule.

## Consequences

**Impossible states are gone.** There is no trusted-but-unreadable row, so the
code that refused and repaired them is deleted.

**Stepping down keeps the rule.** Choosing shared on a trusted item leaves it
shared, where turning trust off used to make it private.

**The resolver has one rule to mirror.** The web client keeps a copy for
labelling; both are tested against one shared case file
(`fixtures/access-resolution-cases.json`).

**Migration.** Withheld rows became private whatever their trust said; trust on
a shared or inheriting row became trusted; shared rows without trust stayed
shared; rows that said nothing were dropped.
