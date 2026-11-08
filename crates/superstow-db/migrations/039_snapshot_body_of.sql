-- A share, an un-share or a rotation re-seals a note's head under another key:
-- a new snapshot with the same text. `body_of` names the snapshot whose text it
-- carries, the first in a chain of re-seals, so the server can tell a re-seal
-- from an edit without reading either. NULL for a snapshot that wrote new text.
--
-- Read by an accept, which lands only when the body its proposal read is still
-- the head's, and by an undo, which a re-seal after the accept would turn into
-- a no-op.
ALTER TABLE snapshots ADD COLUMN body_of TEXT;
