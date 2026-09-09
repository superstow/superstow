-- A proposal written against a copy of a note needs to remember which copy.
--
-- On a single machine the agent reads and proposes seconds apart, so the
-- review surface can diff against HEAD without lying. A relay sits between
-- them: the agent may have read Monday's copy, and the desktop would otherwise
-- render that as a diff against Thursday's content with nothing marking the
-- disagreement. `base_snapshot_id` is that mark. Null for new-note proposals
-- (there is no base) and for rows minted before this column existed.
--
-- `sealed_under` says which key opens `body_ciphertext`. Loopback proposals
-- are sealed under the vault's content key; proposals that arrived from a
-- relay are sealed under the derived shared key. Accepting the latter is a
-- key transition (decrypt shared, write the local plaintext) and must not
-- be guessed by trying both keys. Default `'content'` keeps every existing
-- row honest.
ALTER TABLE proposals ADD COLUMN base_snapshot_id TEXT;
ALTER TABLE proposals ADD COLUMN sealed_under TEXT NOT NULL DEFAULT 'content';
