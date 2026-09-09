-- The content key, stored wrapped rather than derived.
--
-- Until now the content key *was* the Argon2id output of the user's secret, so
-- changing the secret changed the key and would have required re-encrypting
-- every sealed row. Nothing did that, which meant a secret was fixed forever:
-- a passphrase could not be rotated, and a keyring-only vault could never gain
-- one (and therefore could never sync).
--
-- Now a random content key is generated once and stored here, encrypted under a
-- key-encryption key derived from the secret. Changing a secret re-wraps one
-- row; the notes never move.
--
-- Multiple rows per account is the point, not an accident: a vault can have a
-- keyring door and a passphrase door onto the same content key, which is what
-- lets a frictionless vault later opt into sync.
CREATE TABLE key_wraps (
    account_id      TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
    -- 'passphrase' | 'keyring'. One row of each kind at most; re-wrapping
    -- replaces rather than accumulates.
    method          TEXT NOT NULL,
    -- The content key sealed under the KEK, as a versioned envelope bound to
    -- ad_for_key_wrap(account_id).
    wrapped_key     TEXT NOT NULL,
    -- The Argon2id parameters that produced the KEK for *this* wrap. Stored per
    -- wrap, not per account: two doors may legitimately use different costs, and
    -- reading them from the account would silently break the weaker one.
    kdf_params      TEXT NOT NULL,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    PRIMARY KEY (account_id, method)
) STRICT;

CREATE INDEX idx_key_wraps_account ON key_wraps(account_id);
