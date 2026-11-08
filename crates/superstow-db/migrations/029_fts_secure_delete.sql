-- A deleted full-text row used to leave its terms in the index segments until
-- a merge happened to reach them, so a path cleared from `notes` stayed
-- readable in `notes_fts_data`. Secure delete removes a row's terms when the
-- row goes; the optimise merges away what earlier deletes left behind.
INSERT INTO notes_fts(notes_fts, rank) VALUES ('secure-delete', 1);
INSERT INTO notes_fts(notes_fts) VALUES ('optimize');
