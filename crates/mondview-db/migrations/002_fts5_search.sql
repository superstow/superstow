-- FTS5 full-text index over routing-visible note fields.
--
-- The note body is E2E-encrypted, so only unencrypted metadata is indexed:
-- path segments, section headings extracted from structure JSON, and the
-- raw frontmatter JSON text (whose keys and string values are meaningful
-- as search terms even though it arrives as JSON).
--
-- The `note_id` column is UNINDEXED — it is present for row identity
-- (used by triggers and the JOIN in the search query) but not tokenised.

CREATE VIRTUAL TABLE notes_fts USING fts5(
    note_id    UNINDEXED,
    path,
    headings,
    frontmatter_text,
    tokenize = 'unicode61 remove_diacritics 1'
);

-- Back-fill any rows that already exist (fresh installs have none).
INSERT INTO notes_fts(note_id, path, headings, frontmatter_text)
SELECT
    note_id,
    COALESCE(path, ''),
    COALESCE(
        (SELECT group_concat(json_extract(value, '$.heading'), ' ')
         FROM json_each(json_extract(structure, '$.sections'))),
        ''
    ),
    COALESCE(frontmatter, '{}')
FROM notes;

-- ── Triggers ─────────────────────────────────────────────────────────────────

CREATE TRIGGER notes_fts_ai AFTER INSERT ON notes BEGIN
    INSERT INTO notes_fts(note_id, path, headings, frontmatter_text)
    VALUES (
        NEW.note_id,
        COALESCE(NEW.path, ''),
        COALESCE(
            (SELECT group_concat(json_extract(value, '$.heading'), ' ')
             FROM json_each(json_extract(NEW.structure, '$.sections'))),
            ''
        ),
        COALESCE(NEW.frontmatter, '{}')
    );
END;

-- UPDATE: delete the stale FTS row then re-insert so the index is rebuilt
-- from the new column values (FTS5 content is not updated in-place).
CREATE TRIGGER notes_fts_au AFTER UPDATE ON notes BEGIN
    DELETE FROM notes_fts WHERE note_id = OLD.note_id;
    INSERT INTO notes_fts(note_id, path, headings, frontmatter_text)
    VALUES (
        NEW.note_id,
        COALESCE(NEW.path, ''),
        COALESCE(
            (SELECT group_concat(json_extract(value, '$.heading'), ' ')
             FROM json_each(json_extract(NEW.structure, '$.sections'))),
            ''
        ),
        COALESCE(NEW.frontmatter, '{}')
    );
END;

CREATE TRIGGER notes_fts_ad AFTER DELETE ON notes BEGIN
    DELETE FROM notes_fts WHERE note_id = OLD.note_id;
END;
