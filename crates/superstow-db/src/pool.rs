use std::str::FromStr;
use std::time::Duration;

use sqlx::migrate::{Migration, Migrator};
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous};

use crate::error::DbError;

pub type DbPool = sqlx::SqlitePool;

/// Every migration this build carries, embedded at compile time.
static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

/// The forward migrations this build carries, oldest first.
fn up_migrations() -> impl DoubleEndedIterator<Item = &'static Migration> {
    MIGRATOR
        .iter()
        .filter(|m| !m.migration_type.is_down_migration())
}

/// A migration this build carries that a database has not applied yet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingMigration {
    pub version: i64,
    pub description: String,
}

impl From<&Migration> for PendingMigration {
    fn from(m: &Migration) -> Self {
        Self {
            version: m.version,
            description: m.description.to_string(),
        }
    }
}

/// Connect to a SQLite database, applying the standard PRAGMA set:
/// WAL journal, NORMAL sync, foreign keys, 5s busy timeout, in-memory
/// temp, 256MB mmap, 64MB page cache.
///
/// `database_url` accepts the standard sqlx forms — e.g.
/// `sqlite://./data/superstow.db` or `sqlite::memory:`.
pub async fn connect(database_url: &str) -> Result<DbPool, DbError> {
    let options = SqliteConnectOptions::from_str(database_url)?
        .journal_mode(SqliteJournalMode::Wal)
        .synchronous(SqliteSynchronous::Normal)
        .busy_timeout(Duration::from_secs(5))
        .foreign_keys(true)
        .pragma("temp_store", "MEMORY")
        .pragma("mmap_size", "268435456")
        .pragma("cache_size", "-64000")
        // Overwrite deleted content rather than leaving it in free pages: a
        // path cleared by sealing must not stay readable in the file.
        .pragma("secure_delete", "ON")
        .create_if_missing(true);

    let pool = SqlitePoolOptions::new()
        .max_connections(8)
        .connect_with(options)
        .await?;
    Ok(pool)
}

/// Open an existing SQLite database read-only, for inspection that must not
/// change its contents. Unlike [`connect`] it never creates the file and sets
/// no journal mode (switching to WAL writes the file header).
///
/// On a WAL database SQLite still needs the `-wal` and `-shm` files to read,
/// so it may create them beside the database. Open it as the user the server
/// runs as, or those files can end up owned by someone the server cannot
/// write as.
pub async fn connect_read_only(database_url: &str) -> Result<DbPool, DbError> {
    let options = SqliteConnectOptions::from_str(database_url)?
        .read_only(true)
        .create_if_missing(false)
        .busy_timeout(Duration::from_secs(5));
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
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
    MIGRATOR.run(pool).await?;
    Ok(())
}

/// The migrations [`run_migrations`] would apply, in order, without applying
/// anything. Read-only, so it works on a pool from [`connect_read_only`].
///
/// Fails where [`run_migrations`] would refuse to start: a migration left
/// half-applied, an applied migration this build does not carry, or one
/// edited since it was applied.
pub async fn pending_migrations(pool: &DbPool) -> Result<Vec<PendingMigration>, DbError> {
    use std::collections::{HashMap, HashSet};

    use sqlx::migrate::{Migrate, MigrateError};

    let mut conn = pool.acquire().await?;
    // `run_migrations` creates the bookkeeping table on first use; a database
    // without it has applied nothing.
    let (tracked,): (bool,) = sqlx::query_as(
        "SELECT EXISTS (SELECT 1 FROM sqlite_master \
         WHERE type = 'table' AND name = '_sqlx_migrations')",
    )
    .fetch_one(&mut *conn)
    .await?;
    let applied = if tracked {
        if let Some(version) = conn.dirty_version().await? {
            return Err(MigrateError::Dirty(version).into());
        }
        conn.list_applied_migrations().await?
    } else {
        Vec::new()
    };

    // Same order as sqlx: an applied version this build does not carry is
    // reported before an edited migration.
    let carried: HashSet<i64> = up_migrations().map(|m| m.version).collect();
    if let Some(version) = applied
        .iter()
        .map(|m| m.version)
        .filter(|v| !carried.contains(v))
        .min()
    {
        return Err(MigrateError::VersionMissing(version).into());
    }

    let applied: HashMap<_, _> = applied
        .into_iter()
        .map(|m| (m.version, m.checksum))
        .collect();
    let mut pending = Vec::new();
    for m in up_migrations() {
        match applied.get(&m.version) {
            Some(checksum) if *checksum != m.checksum => {
                return Err(MigrateError::VersionMismatch(m.version).into());
            }
            Some(_) => {}
            None => pending.push(m.into()),
        }
    }
    Ok(pending)
}

/// Apply every migration except the newest, and return the one left pending.
/// For tests that need a database one migration behind this build.
#[cfg(any(test, feature = "test-support"))]
pub async fn run_migrations_but_latest(pool: &DbPool) -> Result<PendingMigration, DbError> {
    let latest = up_migrations().next_back().expect("at least one migration");
    run_migrations_through(pool, latest.version - 1).await?;
    Ok(latest.into())
}

/// Apply the migrations up to and including `version` that `pool` has not
/// applied yet, leaving the database as a build that ended there would. For
/// tests that fill a database at an older schema and then migrate it.
#[cfg(any(test, feature = "test-support"))]
pub async fn run_migrations_through(pool: &DbPool, version: i64) -> Result<(), DbError> {
    use std::collections::HashSet;

    use sqlx::migrate::Migrate;

    let mut conn = pool.acquire().await?;
    conn.ensure_migrations_table().await?;
    let applied: HashSet<i64> = conn
        .list_applied_migrations()
        .await?
        .into_iter()
        .map(|m| m.version)
        .collect();
    for m in up_migrations().filter(|m| m.version <= version && !applied.contains(&m.version)) {
        conn.apply(m).await?;
    }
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
pub(crate) mod tests {
    use super::*;

    #[tokio::test]
    async fn migrations_are_idempotent() {
        let pool = test_pool().await;
        // Running again must not error or duplicate-apply.
        run_migrations(&pool).await.unwrap();
        run_migrations(&pool).await.unwrap();
    }

    /// An in-memory pool with no migrations applied.
    pub(crate) async fn bare_pool() -> DbPool {
        SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(SqliteConnectOptions::from_str("sqlite::memory:").unwrap())
            .await
            .unwrap()
    }

    fn up_count() -> usize {
        up_migrations().count()
    }

    #[tokio::test]
    async fn pending_migrations_is_empty_on_a_current_schema() {
        let pool = test_pool().await;
        assert!(pending_migrations(&pool).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn pending_migrations_lists_all_on_an_untracked_database() {
        let pool = bare_pool().await;
        let pending = pending_migrations(&pool).await.unwrap();
        assert_eq!(pending.len(), up_count());
        let (tables,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM sqlite_master")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(tables, 0, "listing must not create the bookkeeping table");
    }

    #[tokio::test]
    async fn pending_migrations_lists_the_one_left_behind() {
        let pool = bare_pool().await;
        let latest = run_migrations_but_latest(&pool).await.unwrap();
        assert_eq!(pending_migrations(&pool).await.unwrap(), vec![latest]);
    }

    #[tokio::test]
    async fn pending_migrations_refuses_what_run_migrations_refuses() {
        use sqlx::migrate::MigrateError;

        let edited = test_pool().await;
        sqlx::query("UPDATE _sqlx_migrations SET checksum = x'00' WHERE version = 1")
            .execute(&edited)
            .await
            .unwrap();
        assert!(matches!(
            pending_migrations(&edited).await,
            Err(DbError::Migrate(MigrateError::VersionMismatch(1)))
        ));

        let unknown = test_pool().await;
        sqlx::query(
            "INSERT INTO _sqlx_migrations (version, description, success, checksum, execution_time) \
             VALUES (999999, 'from a newer build', TRUE, x'00', 0)",
        )
        .execute(&unknown)
        .await
        .unwrap();
        assert!(matches!(
            pending_migrations(&unknown).await,
            Err(DbError::Migrate(MigrateError::VersionMissing(999999)))
        ));

        // Both at once: the unknown version wins, as it does in sqlx.
        sqlx::query("UPDATE _sqlx_migrations SET checksum = x'00' WHERE version = 1")
            .execute(&unknown)
            .await
            .unwrap();
        assert!(matches!(
            pending_migrations(&unknown).await,
            Err(DbError::Migrate(MigrateError::VersionMissing(999999)))
        ));

        let dirty = test_pool().await;
        sqlx::query("UPDATE _sqlx_migrations SET success = FALSE WHERE version = 2")
            .execute(&dirty)
            .await
            .unwrap();
        assert!(matches!(
            pending_migrations(&dirty).await,
            Err(DbError::Migrate(MigrateError::Dirty(2)))
        ));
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
            (
                "025_drop_relay_and_billing_ids.sql",
                "d90f6a1ac8669dd6330419e8b12e703654af1c1ef4456dafdc45ad0141d2e4fe",
            ),
            (
                "026_drop_note_types.sql",
                "94d14c01f1d83d89be4ede6f7f5e16fbc57581210a295707d02d9566b5ac6aed",
            ),
            (
                "027_agent_access_level.sql",
                "fe12e426e9d467dd4e0fc3b989f096e9320c01ce92a04d0296d6b33ebb6f378d",
            ),
            (
                "028_sealed_note_metadata.sql",
                "dd2993fe8626986d4502d06f5da71f990f2f758be0abc4f38b2b22c76fbc2feb",
            ),
            (
                "029_fts_secure_delete.sql",
                "2ddae6f8a5b5378209a0aca90da2f1d3139971c81b76dcb404333937d492575b",
            ),
            (
                "030_bridges.sql",
                "6dbec8d8d20c0899d446b98734dc2dacbcf4736164e65b993de70654d76c45b2",
            ),
            (
                "031_payments.sql",
                "db1190acb5b18cb18f75662cbf811f8d276462947f33d93468eaab80f114718b",
            ),
            (
                "032_hash_session_ids.sql",
                "e5dec7e0be672f6da8201bd9199ec9a591f8a43e4b4c884ad0fd5091bea0af81",
            ),
            (
                "033_auth_failure_sessions.sql",
                "0815580afe6b610fe64d32b9254dc220337472dbcc97653ac86ed1e8d20e3420",
            ),
            (
                "034_bridge_request_source_ip.sql",
                "dee33ea0ce3d0febbf6c4742b3d1451d9cdd48c1cf3bd4bfaed1eaa7a7d3cd93",
            ),
            (
                "035_note_level_confirmed.sql",
                "fddbdd6f61917512154a89747df1ebd8e35b34a453c51c7fc5bbe9a427d5a3f8",
            ),
            (
                "036_bridge_notes_unconfirmed.sql",
                "fef78082e2c0375457a3fc7e98a20bfc196c3ae64abb82d3d1a31526f78c2a34",
            ),
            (
                "037_proposals_newest_first.sql",
                "6be61c41a965d9ad39336b9bf431ebc9f712f78cecb2af8986f919713c9bfab4",
            ),
            (
                "038_storage_usage.sql",
                "85b9950a2f9c4e2245ac077c4708a34a8911549607eaa375d629586aa6eb34dd",
            ),
            (
                "039_snapshot_body_of.sql",
                "b3a1ebd556dd6d1f35a6cc18b356ce4b2b1df5bc1f631d90c279ab141e30b2cf",
            ),
            (
                "040_known_devices.sql",
                "cbd844ec5760160a596bc55bb1de9b09012e6a5fc9cf332bd9b1ba6b7139cb0e",
            ),
            (
                "041_server_secret.sql",
                "96d92c26cb8362f74e544bc87f499627f309457a986e3c364b0a4904ef09664b",
            ),
            (
                "042_payments_dodo.sql",
                "c0a77794d2da0513bc1f6f6b2798940e8e9ce5f08be3db6af70e6dac92e07bbf",
            ),
            (
                "043_bridge_client_version.sql",
                "de828674a13f9b744619a7596f80b292319f5f07ac093ad91b47b327da1faa43",
            ),
            (
                "044_history_sweep_indexes.sql",
                "09045c1dd12c086b5d42d598af96fce5bd1bf615534e12bc7be6f39834b92e61",
            ),
            (
                "045_push_subscriptions.sql",
                "e6be67578d34a596f9eaf03a7f7b711ffa224c7092d5dd5a2259655983de491f",
            ),
            (
                "046_drop_schema_from_before_sealing.sql",
                "8a1d66569f84b8b73ef8ab248152495944f40f01909600d791a8fec17d845579",
            ),
            (
                "047_bridge_request_blocked_reason.sql",
                "5d17b83288a69297994a1e77bdb772d6f7dc11dc1a8f159634c520fb6c179bb0",
            ),
            (
                "048_erase_settled_proposals.sql",
                "b63177cfefb97544383f28b17738491d0eaca36e7806867bc1c1ea45d45e1df6",
            ),
            (
                "049_move_proposals.sql",
                "8aaecd0763ead585ef75aa9f7d04b58dd467209feedadc563bde464cb5ef0b0d",
            ),
            (
                "050_bridge_update_told.sql",
                "c897372cfe5179c77cd41aed781a9e7492d0d8668f9d41aeebb828ff84042b06",
            ),
        ])
    }

    fn actual() -> BTreeMap<String, String> {
        hashes_for("migrations")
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
