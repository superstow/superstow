-- Browsers that have signed in to an account before. A sign-in that carries a
-- known device's cookie spends that device's own guess budget, as a live session
-- does, so someone who knows only the account number cannot keep the owner out
-- of a device whose session has lapsed. Only devices that never signed in share
-- the account's budget. The budget is kept in `auth_failures.session_id` as
-- `device:` and the hash, which no session id (hex) can equal.
--
-- Only the SHA-256 of the cookie is stored. A device may be known to several
-- accounts. A passphrase change forgets an account's devices.
CREATE TABLE known_devices (
    device_hash  TEXT NOT NULL,
    account_id   TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
    created_at   TEXT NOT NULL,
    last_used_at TEXT NOT NULL,
    PRIMARY KEY (device_hash, account_id)
) STRICT;
CREATE INDEX idx_known_devices_account ON known_devices(account_id, last_used_at);
CREATE INDEX idx_known_devices_last_used ON known_devices(last_used_at);
