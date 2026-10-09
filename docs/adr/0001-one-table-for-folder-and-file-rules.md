# 0001. One table for folder rules and file rules

- Status: accepted
- Date: 2026-09-16
- Updated: 2026-10-09. The two flags described below were later replaced by one
  access level per rule (see 0004). The decision here, one table with a `kind`
  column, is unchanged.

## Context

Sharing and trust were folder-scoped only. To let an agent read or auto-accept
one note, a user had to share the whole folder it sat in.

The enforcement core did not need to change to support per-file rules. Rules
live in `folder_settings` keyed `(account_id, folder_path)` with two independent
flags: `auto_accept` (the review-queue bypass) and the tri-state
`agent_readable` (sharing). `resolve_agent_readable` applies
nearest-covering-rule-wins with default-refuse, and the key-matching helper
already matched an exact path. A rule keyed on a note path therefore already
beat the folder rule above it, because the note's key is strictly longer.

What was missing was a way to tell the two apart.

## Decision

Add a `kind` column to `folder_settings`, `'folder' | 'file'`, defaulting to
`'folder'`. One table, one resolution path.

A folder rule covers its key and everything beneath it. A file rule covers
exactly its key.

## Consequences

**A second table would have meant a second implementation of nearest-wins.**
That rule is subtle enough -- longest key decides, an explicit `false` beats a
shared parent, absence is refusal -- that two copies would eventually disagree,
and a disagreement here is a disclosure, not a display bug.

**Reach stops being ambiguous.** Note paths and folder paths share one
namespace. Without `kind`, a rule on `work/report` would also decide
`work/report/appendix`, which is a different note the user never named.

**The settings list and the agent summary can classify a row without
guessing.** The alternative was inferring "this is a note" from whether a note
happens to exist at that path today, which is wrong the moment one is renamed.

**The rename cascade is unambiguous.** Renaming a note moves its `kind='file'`
rule; moving a folder rewrites the key prefix. Without the column, a cascade
would have to guess which rows were about the thing that moved.

**The column name `folder_path` now sometimes holds a note path.** Renaming it
would break the established wire contract on both the HTTP routes and the
desktop commands for no behavioural gain, so it stays and is documented as "the
rule key".

**Existing rows are folder rules, which is what they always meant.** No
backfill; no behaviour change on upgrade.
