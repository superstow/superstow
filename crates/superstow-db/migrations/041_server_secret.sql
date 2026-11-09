-- Random values this server keeps to itself, made once when the table is.
--
-- `login_params`: an account number with no account must get key-derivation
-- settings from `login-params` that look like a real account's and stay the
-- same on every request, or the answer says which numbers exist. Its salt is
-- derived from this value and the number. Kept in the database so it lasts
-- across restarts, and differs on every server.
CREATE TABLE server_secrets (
    name  TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL
) STRICT;
INSERT INTO server_secrets (name, value) VALUES ('login_params', lower(hex(randomblob(32))));
