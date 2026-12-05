-- The history sweep reads each note's snapshot times and body ids. In the
-- table row the sealed payload sits ahead of those columns, so reading them
-- there reads every payload too; this index holds all of them.
CREATE INDEX idx_snapshots_note_history ON snapshots(note_id, created_at, snapshot_id, body_of);

-- Before deleting an earlier version, the sweep asks whether an accept on
-- that note could still be undone: found by note, not by reading every
-- proposal.
CREATE INDEX idx_proposals_target ON proposals(target_note_id, status, resolved_at);
