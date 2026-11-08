-- What each account stores against its plan, kept current instead of counted on
-- every write. Counting reads every note's body, and it ran inside the write
-- transaction, so one large account's save held up everyone else's.
--
-- The rule is `storage_bytes` in `billing.rs`, which stays as the full count the
-- tests compare this figure against: each note's newest snapshot, its sealed
-- metadata, the sealed documents, and proposals still waiting. Triggers rather
-- than code in each write path, so they run in the same transaction as the write
-- and no path can miss one, including deletes that reach these rows by cascade.
ALTER TABLE accounts ADD COLUMN storage_bytes INTEGER NOT NULL DEFAULT 0;

UPDATE accounts SET storage_bytes =
    COALESCE((SELECT SUM(length(s.payload)) FROM notes n JOIN snapshots s
                ON s.rowid = (SELECT s2.rowid FROM snapshots s2 WHERE s2.note_id = n.note_id
                              ORDER BY s2.created_at DESC, s2.rowid DESC LIMIT 1)
              WHERE n.account_id = accounts.account_id), 0)
  + COALESCE((SELECT SUM(length(COALESCE(n.meta, ''))) FROM notes n
              WHERE n.account_id = accounts.account_id), 0)
  + COALESCE((SELECT SUM(length(d.payload)) FROM vault_docs d
              WHERE d.account_id = accounts.account_id), 0)
  + COALESCE((SELECT SUM(length(p.body_ciphertext) + length(COALESCE(p.meta, ''))) FROM proposals p
              WHERE p.account_id = accounts.account_id AND p.status = 'pending'), 0);

-- Snapshots are only ever inserted and deleted, never rewritten. Only a change of
-- head moves the figure. Reading the replaced head costs one note's body at most.
CREATE TRIGGER storage_usage_snapshot_ai AFTER INSERT ON snapshots
WHEN NEW.rowid = (SELECT s.rowid FROM snapshots s WHERE s.note_id = NEW.note_id
                  ORDER BY s.created_at DESC, s.rowid DESC LIMIT 1)
BEGIN
    UPDATE accounts SET storage_bytes = storage_bytes + length(NEW.payload)
        - COALESCE((SELECT length(s.payload) FROM snapshots s
                    WHERE s.note_id = NEW.note_id AND s.rowid <> NEW.rowid
                    ORDER BY s.created_at DESC, s.rowid DESC LIMIT 1), 0)
    WHERE account_id = (SELECT n.account_id FROM notes n WHERE n.note_id = NEW.note_id);
END;

-- When a note is deleted its snapshots go by cascade after its row has gone, so
-- this finds no account and the note's own trigger below has counted them.
CREATE TRIGGER storage_usage_snapshot_ad AFTER DELETE ON snapshots
WHEN NOT EXISTS (SELECT 1 FROM snapshots s WHERE s.note_id = OLD.note_id
                 AND (s.created_at > OLD.created_at
                      OR (s.created_at = OLD.created_at AND s.rowid > OLD.rowid)))
BEGIN
    UPDATE accounts SET storage_bytes = storage_bytes - length(OLD.payload)
        + COALESCE((SELECT length(s.payload) FROM snapshots s WHERE s.note_id = OLD.note_id
                    ORDER BY s.created_at DESC, s.rowid DESC LIMIT 1), 0)
    WHERE account_id = (SELECT n.account_id FROM notes n WHERE n.note_id = OLD.note_id);
END;

CREATE TRIGGER storage_usage_note_ai AFTER INSERT ON notes
WHEN NEW.meta IS NOT NULL
BEGIN
    UPDATE accounts SET storage_bytes = storage_bytes + length(NEW.meta)
    WHERE account_id = NEW.account_id;
END;

CREATE TRIGGER storage_usage_note_au AFTER UPDATE OF meta ON notes
WHEN NEW.meta IS NOT OLD.meta
BEGIN
    UPDATE accounts
    SET storage_bytes = storage_bytes + length(COALESCE(NEW.meta, ''))
        - length(COALESCE(OLD.meta, ''))
    WHERE account_id = NEW.account_id;
END;

CREATE TRIGGER storage_usage_note_bd BEFORE DELETE ON notes
BEGIN
    UPDATE accounts SET storage_bytes = storage_bytes - length(COALESCE(OLD.meta, ''))
        - COALESCE((SELECT length(s.payload) FROM snapshots s WHERE s.note_id = OLD.note_id
                    ORDER BY s.created_at DESC, s.rowid DESC LIMIT 1), 0)
    WHERE account_id = OLD.account_id;
END;

CREATE TRIGGER storage_usage_doc_ai AFTER INSERT ON vault_docs
BEGIN
    UPDATE accounts SET storage_bytes = storage_bytes + length(NEW.payload)
    WHERE account_id = NEW.account_id;
END;

CREATE TRIGGER storage_usage_doc_au AFTER UPDATE OF payload ON vault_docs
BEGIN
    UPDATE accounts SET storage_bytes = storage_bytes + length(NEW.payload) - length(OLD.payload)
    WHERE account_id = NEW.account_id;
END;

CREATE TRIGGER storage_usage_doc_ad AFTER DELETE ON vault_docs
BEGIN
    UPDATE accounts SET storage_bytes = storage_bytes - length(OLD.payload)
    WHERE account_id = OLD.account_id;
END;

CREATE TRIGGER storage_usage_proposal_ai AFTER INSERT ON proposals
WHEN NEW.status = 'pending'
BEGIN
    UPDATE accounts
    SET storage_bytes = storage_bytes + length(NEW.body_ciphertext) + length(COALESCE(NEW.meta, ''))
    WHERE account_id = NEW.account_id;
END;

CREATE TRIGGER storage_usage_proposal_au AFTER UPDATE OF status, body_ciphertext, meta ON proposals
WHEN NEW.status = 'pending' OR OLD.status = 'pending'
BEGIN
    UPDATE accounts SET storage_bytes = storage_bytes
        + CASE WHEN NEW.status = 'pending'
               THEN length(NEW.body_ciphertext) + length(COALESCE(NEW.meta, '')) ELSE 0 END
        - CASE WHEN OLD.status = 'pending'
               THEN length(OLD.body_ciphertext) + length(COALESCE(OLD.meta, '')) ELSE 0 END
    WHERE account_id = NEW.account_id;
END;

CREATE TRIGGER storage_usage_proposal_ad AFTER DELETE ON proposals
WHEN OLD.status = 'pending'
BEGIN
    UPDATE accounts
    SET storage_bytes = storage_bytes - length(OLD.body_ciphertext) - length(COALESCE(OLD.meta, ''))
    WHERE account_id = OLD.account_id;
END;
