-- The History list takes the most recently resolved proposals. These columns sit
-- after the body in the row, so without an index that holds them, choosing which
-- rows to return would read every body the account has ever been sent. `status`
-- is in it so the query never has to open the row. Partial, so the pending list
-- keeps using the status index and costs what is pending, not the whole history.
CREATE INDEX idx_proposals_resolved_newest
    ON proposals (account_id, resolved_at DESC, created_at DESC, status)
    WHERE status <> 'pending';
