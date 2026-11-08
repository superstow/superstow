-- Bridges: programs the user runs that serve their shared notes to agents.
--
-- A bridge is a pairing whose wrapped key is the *shared* key sealed to the
-- bridge's own X25519 public key, so it reuses `mcp_pairings` (and with it the
-- proposals' foreign key, rate limits and provenance). The wrap is made in the
-- browser; the server relays it and cannot open it.
ALTER TABLE mcp_pairings ADD COLUMN public_key TEXT;
ALTER TABLE mcp_pairings ADD COLUMN shared_key_version INTEGER;

-- Which shared key is current. Revoking a bridge moves to the next one.
ALTER TABLE accounts ADD COLUMN shared_key_version INTEGER NOT NULL DEFAULT 1;

-- Which key sealed a note's head and metadata, and each snapshot: 0 is the
-- content key, n is shared key version n.
ALTER TABLE notes ADD COLUMN seal_key INTEGER NOT NULL DEFAULT 0;
ALTER TABLE snapshots ADD COLUMN seal_key INTEGER NOT NULL DEFAULT 0;

-- A proposal from a bridge is sealed under a shared key version, and carries
-- its path, frontmatter and summary sealed too rather than readable.
ALTER TABLE proposals ADD COLUMN seal_key INTEGER NOT NULL DEFAULT 0;
ALTER TABLE proposals ADD COLUMN meta TEXT;

-- A bridge asking to be approved. It lives ten minutes. The bridge proves it
-- is the one that asked with a secret only it holds (stored hashed).
CREATE TABLE bridge_requests (
    request_id        TEXT PRIMARY KEY NOT NULL,
    public_key        TEXT NOT NULL,
    fingerprint       TEXT NOT NULL,
    label             TEXT NOT NULL,
    poll_secret_hash  TEXT NOT NULL,
    status            TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'approved', 'denied', 'collected')),
    account_id        TEXT REFERENCES accounts(account_id) ON DELETE CASCADE,
    pairing_id        TEXT REFERENCES mcp_pairings(pairing_id) ON DELETE CASCADE,
    created_at        TEXT NOT NULL,
    expires_at        TEXT NOT NULL
) STRICT;
CREATE INDEX bridge_requests_fingerprint ON bridge_requests (fingerprint);

-- The shared rules document joins the sealed documents. A CHECK on a STRICT
-- table cannot be altered in place, so the table is rebuilt.
CREATE TABLE vault_docs_new (
    account_id  TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
    name        TEXT NOT NULL CHECK (name IN ('folders', 'access_rules', 'shared_rules', 'bridges')),
    payload     TEXT NOT NULL,
    version     INTEGER NOT NULL,
    updated_at  TEXT NOT NULL,
    PRIMARY KEY (account_id, name)
) STRICT;
INSERT INTO vault_docs_new SELECT account_id, name, payload, version, updated_at FROM vault_docs;
DROP TABLE vault_docs;
ALTER TABLE vault_docs_new RENAME TO vault_docs;
