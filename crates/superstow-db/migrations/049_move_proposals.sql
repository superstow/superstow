-- An agent's proposal to move or rename a note. Where the note is and where it
-- would go travel in the proposal's sealed `meta`: the server knows the note's id
-- and that the proposal is a move, never from where or to where.
ALTER TABLE proposals ADD COLUMN is_move INTEGER NOT NULL DEFAULT 0;

-- What undoing an accepted move needs: the path the note had, the one it was
-- given, its name and its access level, sealed by the browser under the content
-- key, which no bridge holds. Cleared when the move is undone, and deleted with
-- the proposal. Not counted towards storage: like the rest of a settled proposal,
-- it is deleted once it has been settled for 30 days.
ALTER TABLE proposals ADD COLUMN undo_meta TEXT;
