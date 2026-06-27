-- Note-level provenance (decision 048). Persist an agent proposal's authoring
-- origin onto the note's own history on accept, so it survives as immutable
-- record rather than only on the (mutable) proposal row.
--
-- Edits become ops, so the accepting op carries the provenance. New agent notes
-- are created server-side only via the trusted-folder auto-accept path with a
-- snapshot (no op), so their origin lives on the note row.
--
-- All optional, plaintext, routing-visible — same posture as the proposal
-- provenance columns (migration 008) and note `type`: agent metadata, not vault
-- content. `session_id` is intentionally omitted (no server session concept yet;
-- deferred per the note-provenance spec's open question). Existing rows NULL.

ALTER TABLE ops ADD COLUMN pairing_id TEXT;
ALTER TABLE ops ADD COLUMN model TEXT;
ALTER TABLE ops ADD COLUMN prompt_hint TEXT;

ALTER TABLE notes ADD COLUMN origin_pairing_id TEXT;
ALTER TABLE notes ADD COLUMN origin_model TEXT;
ALTER TABLE notes ADD COLUMN origin_prompt_hint TEXT;
