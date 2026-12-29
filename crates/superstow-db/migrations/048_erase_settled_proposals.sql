-- A proposal goes when its note is erased, or 30 days after it was accepted or
-- discarded. History has to read the same afterwards, so what it took from the
-- proposal moves onto the snapshot the proposal wrote.

-- The agent whose edit wrote a snapshot: set only by an accept of an edit, or
-- by an edit that landed without review. NULL for a person's save, a re-seal,
-- and the first snapshot of a new note, whose agent is on the note itself.
-- History names the agent from these, and never removes the text below a run
-- of such snapshots at the top of a note.
ALTER TABLE snapshots ADD COLUMN origin_pairing_id TEXT;
ALTER TABLE snapshots ADD COLUMN origin_model TEXT;

-- An accept gave its snapshot and its proposal the same time.
UPDATE snapshots
SET origin_pairing_id = p.pairing_id, origin_model = p.model
FROM proposals p
WHERE p.target_note_id = snapshots.note_id
  AND p.status = 'accepted'
  AND p.resolved_at = snapshots.created_at;

-- The history reads take these from the index too, never from the table row,
-- where they sit behind the sealed payload.
DROP INDEX idx_snapshots_note_history;
CREATE INDEX idx_snapshots_note_history
    ON snapshots(note_id, created_at, snapshot_id, body_of, origin_pairing_id, origin_model);

-- The note an accepted new-note proposal became, so that erasing the note
-- finds it. Cleared when the accept is undone. NULL where it is not known.
ALTER TABLE proposals ADD COLUMN created_note_id TEXT;
CREATE INDEX idx_proposals_created_note ON proposals(created_note_id)
    WHERE created_note_id IS NOT NULL;

-- Filled in only where there is no doubt: a new note that landed without
-- review was made by the same agent at the very time its proposal records.
UPDATE proposals
SET created_note_id = (SELECT n.note_id FROM notes n
                       WHERE n.account_id = proposals.account_id
                         AND n.origin_pairing_id = proposals.pairing_id
                         AND n.created_at = proposals.resolved_at)
WHERE auto_accepted = 1 AND status = 'accepted' AND target_note_id IS NULL
  AND 1 = (SELECT COUNT(*) FROM notes n
           WHERE n.account_id = proposals.account_id
             AND n.origin_pairing_id = proposals.pairing_id
             AND n.created_at = proposals.resolved_at);

-- Proposals for notes erased before this.
DELETE FROM proposals
WHERE target_note_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM notes n WHERE n.note_id = proposals.target_note_id);

-- Every way of erasing a note erases its proposals with it, in the same
-- transaction. Only an accepted proposal goes by the note it became: one put
-- back to pending waits for review and outlives that note. Dropping `notes`
-- drops this trigger, so a later rebuild of that table must create it again.
-- The `+` keeps each delete on the index by note: by account, it would read
-- every proposal the account has.
CREATE TRIGGER erase_proposals_with_note AFTER DELETE ON notes
BEGIN
    DELETE FROM proposals
    WHERE target_note_id = OLD.note_id AND +account_id = OLD.account_id;
    DELETE FROM proposals
    WHERE created_note_id = OLD.note_id AND +account_id = OLD.account_id
      AND +status = 'accepted';
END;

-- What the timed clean-up reads: settled proposals by when they were settled,
-- and the copies of accepted text in the op log by when they were written.
CREATE INDEX idx_proposals_settled ON proposals(COALESCE(resolved_at, created_at))
    WHERE status <> 'pending';
CREATE INDEX idx_ops_accepted ON ops(created_at) WHERE pairing_id IS NOT NULL;
