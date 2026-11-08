-- Add soft-delete support to declared folders so folder delete -> trash
-- can trash the folder marker independently of the notes underneath it.

ALTER TABLE folders ADD COLUMN deleted_at TEXT;

CREATE INDEX idx_folders_deleted_at ON folders(account_id, deleted_at);
