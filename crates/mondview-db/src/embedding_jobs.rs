use crate::{DbError, DbPool};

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

pub async fn mark_done(pool: &DbPool, note_id: &str, processed_at: &str) -> Result<(), DbError> {
    sqlx::query("UPDATE embedding_jobs SET status = 'done', processed_at = ? WHERE note_id = ?")
        .bind(processed_at)
        .bind(note_id)
        .execute(pool)
        .await?;
    Ok(())
}
