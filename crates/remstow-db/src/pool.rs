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
/// `sqlite://./data/remstow.db` or `sqlite::memory:`.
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

/// Run the control-plane migrations against `pool`. Idempotent.
///
/// The control plane is a separate database from any tenant's notes: its
/// schema lives in `control_migrations/` and must never be applied to a
/// tenant file (or vice versa — the two share no tables).
pub async fn run_control_migrations(pool: &DbPool) -> Result<(), DbError> {
    sqlx::migrate!("./control_migrations").run(pool).await?;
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

#[cfg(test)]
mod migration_immutability {
    use std::collections::BTreeMap;

    use sha2::{Digest, Sha256};

    /// Every migration, by filename, with the hash of its contents.
    ///
    /// A migration that has already run somewhere is a historical fact, not a
    /// file. Editing one in place changes the checksum sqlx recorded when it
    /// ran, and every database that applied the old text then refuses to open:
    /// `migration N was previously applied but has been modified`. There is no
    /// recovery inside the app, because by the time it can tell, it cannot
    /// read the database to fix it.
    ///
    /// This has already happened once. `001_initial_schema.sql` was edited to
    /// drop a column, and every vault created before that day became
    /// unopenable by every build after it -- found by launching the app, months
    /// later, against a real vault. Nothing else catches it: the tests all run
    /// against fresh in-memory databases, where a rewritten migration is
    /// indistinguishable from an honest one.
    ///
    /// So: adding a migration adds a line here. Changing one fails this test,
    /// which is the point. If a change is genuinely intended -- pre-launch,
    /// with no database anywhere that ran the old text -- update the hash
    /// deliberately and say so in the commit.
    fn expected() -> BTreeMap<&'static str, &'static str> {
        BTreeMap::from([
            (
                "001_initial_schema.sql",
                "109b0daacef603a5d7d4795d3f9108d19d878897629885a440cdc5bc904078be",
            ),
            (
                "002_fts5_search.sql",
                "dede3a9809d8c20cf0796add096e090dca5778abd61f6df6b91c1777a8365f5c",
            ),
            (
                "003_embeddings.sql",
                "91789e2c08528759fce3dc58127930d50923010d881b533471063a94ca861f4f",
            ),
            (
                "004_folder_settings.sql",
                "5015493ed06c0ca7103bd47959fe4351124ce4d7525072ec37372d0338c4533a",
            ),
            (
                "005_proposal_schema.sql",
                "f793920bb3d9bd0a30af4ce3ea7149b164708da91c4f075d93f2fc35796875db",
            ),
            (
                "006_proposal_schema_status.sql",
                "e9395c28bebb6bd6fc73eb2b6cf99ebca231e87258c5e99d4443f6bcff8b4995",
            ),
            (
                "007_folder_projects.sql",
                "f4787f20e93bb075aef598406e26c51a51ad4210bce6b7a4e5ba61fb7a68da6e",
            ),
            (
                "008_proposal_provenance.sql",
                "0f4256b306095a5856a6b25632f1ba72a13319b80bc411a288fad8b77fac2380",
            ),
            (
                "009_pairing_rate_limits.sql",
                "4331dc6a019a2b14e07d1590e7854852d9a79386ef641a9433c505f525e44dc1",
            ),
            (
                "010_folders.sql",
                "7744dd59267d54e7823c05437ca72760a2688e203b09ef4020b967c976b8f74f",
            ),
            (
                "011_folders_deleted_at.sql",
                "46b96d1d3f840eb93a20a3c0bca64ceeea7033ca3e2ab95fe5db9a7b41ed11a9",
            ),
            (
                "012_drop_folder_projects.sql",
                "3a7d45d9ca5c36cf193d8f814c6c56a9bf4ab2157f7da8ed3e37072b7b767cf1",
            ),
            (
                "013_op_provenance.sql",
                "ff4fc9239a4c64d6db83df6799f937590ce614a696ef6820e7fde6f76a39e124",
            ),
            (
                "014_provenance_session_id.sql",
                "c6c355a7f7ade9147295bcb777d5016d40cad7cd1d9c2cb896ee5c53458b7925",
            ),
            (
                "015_key_wraps.sql",
                "67d42aff0701e5beed80b78c865eb39561760bf3c161f3ff614092a602ad70c1",
            ),
            (
                "016_agent_readable_folders.sql",
                "af7eb7be824a500c579fd0910cb0ea2fa74f55afe37f95758f0e9df6a8a33e8b",
            ),
            (
                "017_pairing_expiry.sql",
                "cc2af956f78328edc827b855cf4d9c80b97f6c9364ffe0aa975b0c2730f7b78a",
            ),
            (
                "018_snapshot_payload_column.sql",
                "7e979d544f9e6899543948a441ef6e7777267546e7f15cf50e0280287119114e",
            ),
            (
                "019_proposal_base_and_seal.sql",
                "1535f32070f4051139e4f2f2281736df2935135445398045451a0d8b8c78543c",
            ),
            (
                "020_relay_state.sql",
                "a15e1032a44db7e55c0286bd93f7fb983a8741715b8adcbdc33b3c07153e26dd",
            ),
            (
                "021_proposal_path.sql",
                "95a8a08b257acf311801d9820ad804d40b22b7f7889f8690797c1f30215cdd68",
            ),
            (
                "022_relay_shared_folders.sql",
                "6751298ff1acd045db3dafbec3b3206300faefb566c7208c78d6577ac0ef481d",
            ),
            (
                "023_rule_kind.sql",
                "58b134bfccce42c075c98d2ee6a5ab8b0dabbdafa57eb672a9edf22621abe83a",
            ),
            (
                "024_drop_embeddings.sql",
                "f71d832136ca6131eafaa76fd3c01db7fd27737fca7beb060d24e57b5de6dd32",
            ),
        ])
    }

    fn actual() -> BTreeMap<String, String> {
        hashes_for("migrations")
    }

    /// The control plane's migrations, pinned under the same rule. A control
    /// database runs a different schema from a tenant file, and the same
    /// "previously applied but has been modified" trap applies to restoring
    /// one from backup.
    fn control_expected() -> BTreeMap<&'static str, &'static str> {
        BTreeMap::from([
            (
                "0001_control_plane.sql",
                "c24b7e8ab4c9d22fbba73979ff977673014b815833763ce1cbd1b1864ce9f23f",
            ),
            (
                "0002_provision_credentials.sql",
                "56a26182a070cd056c6c9554c80cbf33a610a6a2f40c154d21722ea24e7f3a40",
            ),
            (
                "0003_oauth_edge.sql",
                "cb7995e42c30feb1918f197e750afdb509729036e5b927411c07655f05726e4f",
            ),
        ])
    }

    fn hashes_for(dir: &str) -> BTreeMap<String, String> {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(dir);
        std::fs::read_dir(&dir)
            .expect("migrations directory")
            .filter_map(Result::ok)
            .filter(|e| e.path().extension().is_some_and(|x| x == "sql"))
            .map(|e| {
                let bytes = std::fs::read(e.path()).expect("read migration");
                (
                    e.file_name().to_string_lossy().into_owned(),
                    hex::encode(Sha256::digest(&bytes)),
                )
            })
            .collect()
    }

    #[test]
    fn migrations_are_append_only() {
        assert_append_only(&expected(), &actual());
    }

    #[test]
    fn control_migrations_are_append_only() {
        assert_append_only(&control_expected(), &hashes_for("control_migrations"));
    }

    fn assert_append_only(expected: &BTreeMap<&str, &str>, actual: &BTreeMap<String, String>) {
        let missing: Vec<_> = expected
            .keys()
            .filter(|k| !actual.contains_key(**k))
            .collect();
        assert!(
            missing.is_empty(),
            "a migration that has run somewhere was deleted: {missing:?}"
        );

        let unpinned: Vec<_> = actual
            .keys()
            .filter(|k| !expected.contains_key(k.as_str()))
            .collect();
        assert!(
            unpinned.is_empty(),
            "new migration(s) not pinned: {unpinned:?}\nadd them to `expected()` with the hash printed below:\n{}",
            actual
                .iter()
                .map(|(k, v)| format!("            (\"{k}\", \"{v}\"),"))
                .collect::<Vec<_>>()
                .join("\n")
        );

        let changed: Vec<String> = expected
            .iter()
            .filter(|(name, hash)| **hash != "PIN" && actual.get(**name) != Some(&hash.to_string()))
            .map(|(name, _)| (*name).to_string())
            .collect();
        assert!(
            changed.is_empty(),
            "migration(s) edited in place: {changed:?}\n\
             Every database that already ran the old text will refuse to open. \
             If this is intended, update the pinned hash and say so in the commit."
        );
    }
}
