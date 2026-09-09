use crate::{DbError, DbPool};
use sqlx::Executor;

pub async fn insert(
    pool: &DbPool,
    account_id: &str,
    note_id: &str,
    job_id: &str,
    created_at: &str,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT OR IGNORE INTO embedding_jobs (job_id, account_id, note_id, status, created_at) VALUES (?, ?, ?, 'pending', ?)",
    )
    .bind(job_id)
    .bind(account_id)
    .bind(note_id)
    .bind(created_at)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn count_pending(pool: &DbPool, account_id: &str) -> Result<i64, DbError> {
    let (n,): (i64,) = sqlx::query_as(
        "SELECT COUNT(*) FROM embedding_jobs WHERE account_id = ? AND status = 'pending'",
    )
    .bind(account_id)
    .fetch_one(pool)
    .await?;
    Ok(n)
}

pub async fn count_indexed(pool: &DbPool, account_id: &str) -> Result<i64, DbError> {
    let (n,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM embeddings WHERE account_id = ?")
        .bind(account_id)
        .fetch_one(pool)
        .await?;
    Ok(n)
}

/// Mark a note's pending embedding job done. Account-scoped: `note_id` alone
/// would let a job be resolved from outside the account that owns it.
pub async fn mark_done(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    note_id: &str,
    account_id: &str,
    processed_at: &str,
) -> Result<(), DbError> {
    sqlx::query(
        "UPDATE embedding_jobs SET status = 'done', processed_at = ? \
         WHERE note_id = ? AND account_id = ?",
    )
    .bind(processed_at)
    .bind(note_id)
    .bind(account_id)
    .execute(executor)
    .await?;
    Ok(())
}
