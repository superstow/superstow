-- One agent access level per rule replaces the two independent flags
-- (agent_readable, auto_accept). A rule is private, shared or trusted; the
-- nearest rule covering a path decides, and no rule at all means private.
--
-- The table is rebuilt rather than altered: both old columns carry CHECK
-- constraints, and a rebuild is the form every SQLite version accepts.
CREATE TABLE folder_settings_new (
    account_id   TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
    folder_path  TEXT NOT NULL,
    access       TEXT NOT NULL CHECK (access IN ('private', 'shared', 'trusted')),
    kind         TEXT NOT NULL DEFAULT 'folder' CHECK (kind IN ('folder', 'file')),
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    PRIMARY KEY (account_id, folder_path)
) STRICT;

-- Withheld stays withheld whatever its trust said. Trust on a readable (or
-- inheriting) row becomes trusted; a shared row without trust stays shared.
-- A row with no sharing opinion and no trust said nothing, so it is dropped.
INSERT INTO folder_settings_new
    (account_id, folder_path, access, kind, created_at, updated_at)
SELECT account_id, folder_path,
       CASE
           WHEN agent_readable = 0 THEN 'private'
           WHEN auto_accept = 1 THEN 'trusted'
           ELSE 'shared'
       END,
       kind, created_at, updated_at
FROM folder_settings
WHERE agent_readable IS NOT NULL OR auto_accept = 1;

DROP TABLE folder_settings;
ALTER TABLE folder_settings_new RENAME TO folder_settings;
