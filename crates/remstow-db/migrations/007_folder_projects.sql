-- Folder-to-project bindings.
--
-- A project is a `type: project` note (a stable id + a lifecycle status). A
-- binding promotes a folder to that project: notes under the folder belong to
-- the project by default, resolved longest-prefix (a row on `team/beta`
-- overrides one on `team`). One row per promoted folder. Folder paths and note
-- ids are already plaintext server-side (the notes.path column is not
-- encrypted), so a relational store is consistent and indexable.
--
-- Membership is derived, never written into each note's frontmatter, so a note
-- keeps living where its folder puts it and reassigning a folder is one row.
-- A note may still carry an explicit `frontmatter.project` that overrides the
-- binding (location and meaning can diverge).
CREATE TABLE folder_projects (
    account_id      TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
    folder_path     TEXT NOT NULL,
    project_note_id TEXT NOT NULL REFERENCES notes(note_id) ON DELETE CASCADE,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    PRIMARY KEY (account_id, folder_path)
) STRICT;

CREATE INDEX idx_folder_projects_account ON folder_projects(account_id);
