-- Trusted folders (opt-in review-queue bypass).
--
-- A user may mark specific folders as trusted; an MCP proposal targeting a
-- trusted folder is auto-accepted server-side instead of landing in the
-- pending review queue. Off by default; one row per opted-in folder. Folder
-- paths are already plaintext server-side (the notes.path column is not
-- encrypted), so a relational store is consistent and indexable on the hot
-- propose path.
CREATE TABLE folder_settings (
    account_id   TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
    folder_path  TEXT NOT NULL,
    auto_accept  INTEGER NOT NULL DEFAULT 0 CHECK (auto_accept IN (0, 1)),
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    PRIMARY KEY (account_id, folder_path)
) STRICT;

-- Marks a proposal that was auto-accepted by a trusted-folder rule (vs. a
-- conscious user accept). Drives the History "auto-accepted" badge and the
-- per-pairing auto-accept rate budget. Existing rows default to 0.
ALTER TABLE proposals ADD COLUMN auto_accepted INTEGER NOT NULL DEFAULT 0;

-- Backs the per-pairing auto-accept rate budget query
-- (count auto_accepted=1 for a pairing within a rolling window).
CREATE INDEX idx_proposals_pairing_auto_accept
    ON proposals (pairing_id, auto_accepted, resolved_at);
