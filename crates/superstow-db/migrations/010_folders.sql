-- Declared folders.
--
-- Folders are otherwise virtual — derived from the plaintext `notes.path`
-- column. This table lets a folder exist with no notes in it (an empty folder
-- the user created), so the explorer can show it. One row per declared folder
-- path. Folder paths are already plaintext server-side (notes.path is not
-- encrypted), so a relational store is consistent and indexable.
CREATE TABLE folders (
    account_id   TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
    folder_path  TEXT NOT NULL,
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    PRIMARY KEY (account_id, folder_path)
) STRICT;

CREATE INDEX idx_folders_account ON folders(account_id);
