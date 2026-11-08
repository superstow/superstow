-- Optional agent-supplied session id on provenance. An opaque, agent-minted
-- string identifying one logical agent run. Captured verbatim, never
-- interpreted or synthesised by the server. Rides alongside the existing
-- provenance columns (model, prompt_hint): stamped onto the accepting op and
-- onto the origin of an auto-accepted new note, and carried on the proposal
-- row. Optional, plaintext, routing-visible, append-only, immutable. Existing
-- rows and any absent value are NULL.

ALTER TABLE ops ADD COLUMN session_id TEXT;
ALTER TABLE notes ADD COLUMN origin_session_id TEXT;
ALTER TABLE proposals ADD COLUMN session_id TEXT;
