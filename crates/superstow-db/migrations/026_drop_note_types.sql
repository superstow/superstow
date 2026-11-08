-- Note types and schema validation are gone: frontmatter is plain YAML the
-- server stores and never checks. A future sealed-metadata step stops the
-- server reading frontmatter at all, so it gains no new plaintext here.
ALTER TABLE notes DROP COLUMN type;
ALTER TABLE proposals DROP COLUMN note_type;
ALTER TABLE proposals DROP COLUMN schema_status;
ALTER TABLE proposals DROP COLUMN issues_json;
