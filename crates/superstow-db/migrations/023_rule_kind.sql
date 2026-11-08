-- What a sharing/trust rule is attached to: a folder, or a single file.
--
-- Until now every rule was a folder rule, and sharing one note meant sharing
-- the folder it sat in. That is the wrong granularity for the thing people
-- actually ask for -- "let the agent read this one note" -- and there was no
-- way to express it at all.
--
-- One table rather than two, because the resolution rule is subtle enough
-- (nearest-covering-rule-wins, default refuse) that a second implementation of
-- it would drift. A file rule is just a rule whose key is a note path instead
-- of a folder path, and the longest-key tiebreak already makes it beat the
-- folder rule above it.
--
-- The column is what tells the two apart where it matters:
--
--   'folder'  the key covers itself and everything beneath it
--   'file'    the key covers exactly itself, nothing beneath
--
-- Without it, a rule keyed on a note path would also cover anything filed
-- underneath that path, which for a note is nonsense, and neither the settings
-- UI nor the agent summary could classify a row without guessing from whether
-- a note happens to exist at that path today.
--
-- Every existing row is a folder rule, which is what the default says. No
-- backfill, no behaviour change on upgrade.
ALTER TABLE folder_settings
    ADD COLUMN kind TEXT NOT NULL DEFAULT 'folder'
    CHECK (kind IN ('folder', 'file'));
