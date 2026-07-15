use std::str::FromStr;
use std::time::Duration;

use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous};

use crate::error::DbError;

pub type DbPool = sqlx::SqlitePool;

/// Connect to a SQLite database, applying the standard PRAGMA set:
/// WAL journal, NORMAL sync, foreign keys, 5s busy timeout, in-memory
/// temp, 256MB mmap, 64MB page cache.
///
/// `database_url` accepts the standard sqlx forms — e.g.
/// `sqlite://./data/mondview.db` or `sqlite::memory:`.
pub async fn connect(database_url: &str) -> Result<DbPool, DbError> {
    let options = SqliteConnectOptions::from_str(database_url)?
        .journal_mode(SqliteJournalMode::Wal)
        .synchronous(SqliteSynchronous::Normal)
        .busy_timeout(Duration::from_secs(5))
        .foreign_keys(true)
        .pragma("temp_store", "MEMORY")
        .pragma("mmap_size", "268435456")
        .pragma("cache_size", "-64000")
        .create_if_missing(true);

    let pool = SqlitePoolOptions::new()
        .max_connections(8)
        .connect_with(options)
        .await?;
    Ok(pool)
}

/// Begin a transaction on `pool`. Thin wrapper so callers (notably the
/// engine) get a transaction boundary from the persistence layer without
/// reaching for `sqlx`'s pool API directly. The returned handle borrows a
/// pooled connection for `'static`; commit or roll back before dropping.
///
/// Uses `BEGIN IMMEDIATE`, which acquires SQLite's single write lock up front
/// rather than lazily on the first write. This makes a read-then-write inside
/// the transaction atomic against other writers: an optimistic-concurrency
/// check (e.g. "is this still the head snapshot?") followed by a dependent
/// write cannot be undercut by a concurrent committer sneaking in between —
/// the second writer blocks (up to the busy timeout) and then observes the
/// committed state, yielding a clean conflict instead of a lost update or a
/// deferred-upgrade `SQLITE_BUSY`. SQLite already serialises writers, so this
/// only moves *when* the lock is taken, not overall concurrency.
pub async fn begin(pool: &DbPool) -> Result<sqlx::Transaction<'static, sqlx::Sqlite>, DbError> {
    Ok(pool.begin_with("BEGIN IMMEDIATE").await?)
}

/// Lightweight connectivity check. Returns `true` if the pool can serve
/// a query, `false` on any error (pool exhausted, file missing, I/O error).
pub async fn ping(pool: &DbPool) -> bool {
    sqlx::query("SELECT 1").execute(pool).await.is_ok()
}

/// Run all pending migrations against `pool`. Idempotent.
pub async fn run_migrations(pool: &DbPool) -> Result<(), DbError> {
    sqlx::migrate!("./migrations").run(pool).await?;
    Ok(())
}

/// Create an in-memory pool with migrations applied. Intended for tests
/// only — note that `max_connections=1` so all queries share the same
/// underlying in-memory DB (separate connections to `:memory:` get
/// independent databases under sqlx).
#[cfg(any(test, feature = "test-support"))]
pub async fn test_pool() -> DbPool {
    let options = SqliteConnectOptions::from_str("sqlite::memory:")
        .unwrap()
        .foreign_keys(true)
        .pragma("temp_store", "MEMORY");
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await
        .expect("connect in-memory sqlite");
    run_migrations(&pool).await.expect("run migrations");
    pool
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn migrations_are_idempotent() {
        let pool = test_pool().await;
        // Running again must not error or duplicate-apply.
        run_migrations(&pool).await.unwrap();
        run_migrations(&pool).await.unwrap();
    }

    #[tokio::test]
    async fn pragmas_are_set() {
        let pool = test_pool().await;
        let (fk,): (i64,) = sqlx::query_as("PRAGMA foreign_keys")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(fk, 1, "foreign_keys should be enabled");
    }
}
