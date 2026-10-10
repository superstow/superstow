-- Sealed note metadata. The web app seals each note's path, frontmatter and
-- structure into one blob the server stores and cannot read. The server keeps
-- only what it needs to coordinate: a version for optimistic concurrency, and
-- the note's effective agent access level, which the browser computes.
--
-- The plaintext columns stay for the parked desktop app, whose engine keeps
-- notes as files on the user's own disk. A web write of `meta` clears them.
ALTER TABLE notes ADD COLUMN meta TEXT;
ALTER TABLE notes ADD COLUMN meta_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE notes ADD COLUMN access TEXT NOT NULL DEFAULT 'private'
    CHECK (access IN ('private', 'shared', 'trusted'));

-- Sealed per-account documents: the declared folders and the access rules.
-- One row per kind; `version` is the optimistic-concurrency counter.
CREATE TABLE vault_docs (
    account_id  TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
    name        TEXT NOT NULL CHECK (name IN ('folders', 'access_rules')),
    payload     TEXT NOT NULL,
    version     INTEGER NOT NULL,
    updated_at  TEXT NOT NULL,
    PRIMARY KEY (account_id, name)
) STRICT;
