#![forbid(unsafe_code)]

use std::env;
use std::process::ExitCode;

use clap::{Parser, Subcommand};

// ── CLI definition ────────────────────────────────────────────────────────────

#[derive(Parser)]
#[command(name = "superstow", version, about = "superstow admin CLI")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Apply pending database migrations, or list them with --check.
    Migrate {
        #[arg(
            long,
            help = "List pending migrations without applying them; exit 1 if any are pending, 2 if the check fails."
        )]
        check: bool,
    },
}

// ── entry point ───────────────────────────────────────────────────────────────

#[tokio::main]
async fn main() -> Result<ExitCode, Box<dyn std::error::Error>> {
    // Load .env if present; silently ignored if the file doesn't exist.
    dotenvy::dotenv().ok();
    // Log through tracing so RUST_LOG controls the noise; default to info.
    use tracing_subscriber::EnvFilter;
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .with_target(false)
        .init();
    let cli = Cli::parse();
    let database_url =
        env::var("DATABASE_URL").unwrap_or_else(|_| "sqlite://./data/superstow.db".to_string());

    match cli.command {
        Command::Migrate { check: false } => cmd_migrate(&database_url).await?,
        Command::Migrate { check: true } => return Ok(cmd_migrate_check(&database_url).await),
    }

    Ok(ExitCode::SUCCESS)
}

// ── migrate ───────────────────────────────────────────────────────────────────

async fn cmd_migrate(database_url: &str) -> Result<(), Box<dyn std::error::Error>> {
    let db = superstow_db::connect(database_url).await?;
    superstow_db::run_migrations(&db).await?;
    println!("migrate: applied successfully");
    Ok(())
}

/// `migrate --check` exit code when migrations are pending.
const CHECK_PENDING: u8 = 1;
/// `migrate --check` exit code when the check itself could not run.
const CHECK_FAILED: u8 = 2;

/// Report pending migrations without applying them. Opens the database
/// read-only, so its contents do not change and a missing file is never
/// created. Exits 0 when current, [`CHECK_PENDING`] when anything is pending
/// and [`CHECK_FAILED`] when the check fails, so a script can tell them apart.
async fn cmd_migrate_check(database_url: &str) -> ExitCode {
    match list_pending(database_url).await {
        Ok(pending) if pending.is_empty() => {
            println!("migrate: schema is current");
            ExitCode::SUCCESS
        }
        Ok(pending) => {
            println!("migrate: {} pending migration(s):", pending.len());
            for m in &pending {
                println!("  {:03} {}", m.version, m.description);
            }
            ExitCode::from(CHECK_PENDING)
        }
        Err(e) => {
            eprintln!("migrate: check failed: {e}");
            ExitCode::from(CHECK_FAILED)
        }
    }
}

async fn list_pending(
    database_url: &str,
) -> Result<Vec<superstow_db::PendingMigration>, superstow_db::DbError> {
    let db = superstow_db::connect_read_only(database_url).await?;
    let pending = superstow_db::pending_migrations(&db).await;
    db.close().await;
    pending
}
