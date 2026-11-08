-- Agent provenance on a proposal: which model produced it, a one-line hint of
-- why, and a short human summary for the queue card. All optional, plaintext
-- (routing-visible, same posture as note_type/schema_status) — they're agent
-- metadata, not vault content, and the History view surfaces them. Existing
-- rows default to NULL.
ALTER TABLE proposals ADD COLUMN model TEXT;
ALTER TABLE proposals ADD COLUMN prompt_hint TEXT;
ALTER TABLE proposals ADD COLUMN summary TEXT;
