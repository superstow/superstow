-- Drop what the server kept from before the browser sealed note metadata.
--
-- Since then a note's path, frontmatter and structure travel sealed in
-- `notes.meta`, declared folders and access rules in sealed documents, and a
-- bridge proposal's path, frontmatter and summary in its sealed `meta`. No
-- code reads or writes anything dropped here, and whatever an older build left
-- in it is readable metadata the server should not hold.
--
-- Order matters: SQLite refuses to drop a column a trigger names, so the
-- full-text triggers go before the note columns they index. Dropping a table
-- takes its indexes with it.

-- The full-text index over the plaintext note columns, rebuilt by a delete and
-- an insert on every note write for nothing. Its shadow tables go with it.
DROP TRIGGER notes_fts_ai;
DROP TRIGGER notes_fts_au;
DROP TRIGGER notes_fts_ad;
DROP TABLE notes_fts;

-- The plaintext note columns.
ALTER TABLE notes DROP COLUMN path;
ALTER TABLE notes DROP COLUMN frontmatter;
ALTER TABLE notes DROP COLUMN structure;

-- Declared folders and folder rules, keyed by plaintext folder paths.
DROP TABLE folders;
DROP TABLE folder_settings;

-- A proposal's plaintext path, frontmatter and summary, the hints stored
-- with it, and `sealed_under`, which `seal_key` replaced.
ALTER TABLE proposals DROP COLUMN hints_json;
ALTER TABLE proposals DROP COLUMN frontmatter_json;
ALTER TABLE proposals DROP COLUMN path;
ALTER TABLE proposals DROP COLUMN summary;
ALTER TABLE proposals DROP COLUMN sealed_under;
