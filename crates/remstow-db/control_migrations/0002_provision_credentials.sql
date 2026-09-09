-- Per-account provision credentials.
--
-- The desktop registers its relay pairing by presenting its account's
-- provision credential once. The credential is keyed BY account: there is no
-- server-wide bootstrap token, so a leaked credential is one tenant's
-- problem, never every tenant's. Rotation replaces the hash; expiry is
-- optional and enforced at verification.
CREATE TABLE provision_credentials (
    account_id TEXT PRIMARY KEY REFERENCES control_accounts(account_id) ON DELETE CASCADE,
    secret_hash TEXT NOT NULL,
    expires_at TEXT,
    created_at TEXT NOT NULL
) STRICT;
