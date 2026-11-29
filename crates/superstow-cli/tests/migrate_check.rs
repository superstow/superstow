//! `migrate --check` reports pending migrations without applying them.

use std::path::Path;
use std::process::{Command, Output};

use superstow_db::PendingMigration;

fn cli(db: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_superstow-cli"))
        .args(args)
        .env("DATABASE_URL", format!("sqlite://{}", db.display()))
        .env("RUST_LOG", "off")
        // No stray `.env` from the repository can point it elsewhere.
        .current_dir(db.parent().expect("db has a parent dir"))
        .output()
        .expect("run superstow-cli")
}

async fn applied_versions(db: &Path) -> Vec<i64> {
    let pool = superstow_db::connect(&format!("sqlite://{}", db.display()))
        .await
        .expect("connect");
    let rows: Vec<(i64,)> = sqlx::query_as("SELECT version FROM _sqlx_migrations ORDER BY version")
        .fetch_all(&pool)
        .await
        .expect("read applied migrations");
    pool.close().await;
    rows.into_iter().map(|(v,)| v).collect()
}

/// A database file that has applied every migration but the newest.
async fn one_behind(db: &Path) -> PendingMigration {
    let pool = superstow_db::connect(&format!("sqlite://{}", db.display()))
        .await
        .expect("connect");
    let pending = superstow_db::pool::run_migrations_but_latest(&pool)
        .await
        .expect("migrate all but the latest");
    // Closing checkpoints the WAL, so the file on disk holds everything.
    pool.close().await;
    pending
}

#[tokio::test]
async fn check_lists_pending_migrations_writes_nothing_and_fails() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("behind.db");
    let pending = one_behind(&db).await;
    let before_versions = applied_versions(&db).await;
    let before_bytes = std::fs::read(&db).unwrap();

    let out = cli(&db, &["migrate", "--check"]);
    let stdout = String::from_utf8_lossy(&out.stdout);

    assert_eq!(
        out.status.code(),
        Some(1),
        "check must exit 1 when a migration is pending; stdout: {stdout}"
    );
    assert!(
        stdout.contains(&pending.version.to_string()) && stdout.contains(&pending.description),
        "check must name the pending migration {pending:?}; stdout: {stdout}"
    );
    assert_eq!(
        std::fs::read(&db).unwrap(),
        before_bytes,
        "check must not write to the database file"
    );
    assert_eq!(
        applied_versions(&db).await,
        before_versions,
        "check must not apply migrations"
    );
}

#[tokio::test]
async fn check_passes_on_a_current_schema() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("current.db");
    one_behind(&db).await;

    let migrate = cli(&db, &["migrate"]);
    assert!(migrate.status.success(), "plain migrate still applies");

    let out = cli(&db, &["migrate", "--check"]);
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(out.status.success(), "stdout: {stdout}");
    assert!(stdout.contains("schema is current"), "stdout: {stdout}");
}

#[test]
fn check_does_not_create_a_missing_database() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("missing.db");

    let out = cli(&db, &["migrate", "--check"]);

    assert_eq!(
        out.status.code(),
        Some(2),
        "a missing database is a failed check; stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(!db.exists(), "check must not create the database file");
}
