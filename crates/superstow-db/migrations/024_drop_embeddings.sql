-- Server-side embeddings are gone.
--
-- The server computed note vectors from plaintext it decrypted on an agent's
-- read, which only ever made sense while the server held the content key. It
-- no longer does: the server stores ciphertext it cannot open, so it cannot
-- embed anything. Nothing in production queued a job either.
--
-- `proposals.hints_json`, added in the same early migration, stays. Overlap
-- hints were the only kind ever stored there, and they came from these
-- vectors, so any left behind are cleared rather than shown without a label.
DROP TABLE IF EXISTS embedding_jobs;
DROP TABLE IF EXISTS embeddings;
UPDATE proposals SET hints_json = NULL WHERE hints_json LIKE '%"overlap"%';
