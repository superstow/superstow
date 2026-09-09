use crate::{DbError, DbPool};
use sqlx::{Executor, FromRow};

#[derive(Debug, Clone, FromRow)]
pub struct EmbeddingRow {
    pub note_id: String,
    pub account_id: String,
    pub model_version: String,
    pub vector_ciphertext: String,
    pub associated_data: String,
    pub created_at: String,
    pub updated_at: String,
}

pub async fn upsert(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    row: &EmbeddingRow,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO embeddings (note_id, account_id, model_version, vector_ciphertext, associated_data, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?) \
         ON CONFLICT(note_id) DO UPDATE SET \
           model_version = excluded.model_version, \
           vector_ciphertext = excluded.vector_ciphertext, \
           associated_data = excluded.associated_data, \
           updated_at = excluded.updated_at",
    )
    .bind(&row.note_id)
    .bind(&row.account_id)
    .bind(&row.model_version)
    .bind(&row.vector_ciphertext)
    .bind(&row.associated_data)
    .bind(&row.created_at)
    .bind(&row.updated_at)
    .execute(executor)
    .await?;
    Ok(())
}

pub async fn get_for_note(pool: &DbPool, note_id: &str) -> Result<Option<EmbeddingRow>, DbError> {
    Ok(
        sqlx::query_as::<_, EmbeddingRow>("SELECT * FROM embeddings WHERE note_id = ?")
            .bind(note_id)
            .fetch_optional(pool)
            .await?,
    )
}

pub async fn list_for_account(
    pool: &DbPool,
    account_id: &str,
) -> Result<Vec<EmbeddingRow>, DbError> {
    // Capped at 500 to bound memory and CPU during similarity scans.
    Ok(sqlx::query_as::<_, EmbeddingRow>(
        "SELECT * FROM embeddings WHERE account_id = ? ORDER BY updated_at DESC LIMIT 500",
    )
    .bind(account_id)
    .fetch_all(pool)
    .await?)
}

pub async fn count(pool: &DbPool, account_id: &str) -> Result<i64, DbError> {
    let (n,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM embeddings WHERE account_id = ?")
        .bind(account_id)
        .fetch_one(pool)
        .await?;
    Ok(n)
}
