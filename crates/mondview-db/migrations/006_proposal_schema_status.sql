-- Server-computed schema validation, stored on the proposal.
--
-- propose_note runs the schema validator over the proposed type + frontmatter
-- and persists the result here: schema_status is one of clean/soft/hard, and
-- issues_json is the JSON-encoded issue list. These feed the review surface
-- (preferred over its client-side recompute) and the trusted-folder auto-accept
-- gate. Plaintext, same posture as the other proposal metadata columns. Existing
-- rows default to NULL (not yet validated → treated as no server verdict).
ALTER TABLE proposals ADD COLUMN schema_status TEXT;
ALTER TABLE proposals ADD COLUMN issues_json TEXT;
