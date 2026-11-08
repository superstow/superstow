-- Sessions are now stored under the SHA-256 of their bearer token, not the
-- token itself, so a copy of the database holds no working session. Rows
-- written before this change hold raw tokens: they can no longer be resolved,
-- and keeping them would keep live tokens on disk. Everyone signs in again.
DELETE FROM sessions;
