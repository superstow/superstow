-- A passphrase guess made from a signed-in session (unlock, change passphrase,
-- delete account) counts against that session's own budget, kept apart from
-- the account's, so someone who only knows an account number cannot lock the
-- signed-in owner out. NULL means the guess came with no session.
ALTER TABLE auth_failures ADD COLUMN session_id TEXT;

-- The periodic sweep deletes by age alone; without this it scans the table.
CREATE INDEX idx_auth_failures_failed_at ON auth_failures(failed_at);
