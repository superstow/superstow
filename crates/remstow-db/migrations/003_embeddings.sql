-- Add pre-computed hints to proposals (overlap hints stored by MCP propose_note)
ALTER TABLE proposals ADD COLUMN hints_json TEXT;

-- Embedding job queue
CREATE TABLE embedding_jobs (
    job_id      TEXT PRIMARY KEY,
    account_id  TEXT NOT NULL REFERENCES accounts(account_id),
    note_id     TEXT NOT NULL REFERENCES notes(note_id) ON DELETE CASCADE,
    status      TEXT NOT NULL DEFAULT 'pending',
    created_at  TEXT NOT NULL,
    processed_at TEXT
);
CREATE INDEX idx_embedding_jobs_account_status ON embedding_jobs(account_id, status);

-- Stored embedding vectors encrypted under the account's content key
CREATE TABLE embeddings (
    note_id          TEXT PRIMARY KEY,
    account_id       TEXT NOT NULL,
    model_version    TEXT NOT NULL DEFAULT 'bge-small-en-v1.5',
    vector_ciphertext TEXT NOT NULL,
    associated_data   TEXT NOT NULL,
    created_at       TEXT NOT NULL,
    updated_at       TEXT NOT NULL
);
CREATE INDEX idx_embeddings_account ON embeddings(account_id);
