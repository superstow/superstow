-- Per-account mirror metadata for a remote copy of the shared set.
--
-- `as_of` is the timestamp of the last successful whole-set apply; read tools
-- return it so an agent can see it is reading Monday's notes on Thursday.
-- `digest` is a hash of (note_id, snapshot_id) pairs so an unchanged set is a
-- no-op rather than a rewrite.
CREATE TABLE relay_state (
    account_id TEXT PRIMARY KEY REFERENCES accounts(account_id) ON DELETE CASCADE,
    as_of      TEXT NOT NULL,
    digest     TEXT NOT NULL
);
