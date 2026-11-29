#![forbid(unsafe_code)]

use std::env;
use std::net::SocketAddr;
use std::process::ExitCode;

use argon2::{Algorithm, Argon2, Params, Version};
use base64::{engine::general_purpose::STANDARD, Engine};
use clap::{Parser, Subcommand};
use superstow_db::{
    accounts::AccountRow, notes::NoteRow, pairings::PairingRow, proposals::ProposalRow,
    sessions::SessionRow, snapshots::SnapshotRow, AccountStatus, ProposalStatus,
};

// ── CLI definition ────────────────────────────────────────────────────────────

#[derive(Parser)]
#[command(name = "superstow", version, about = "superstow admin CLI")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Start the HTTP API server.
    Serve,
    /// Apply pending database migrations, or list them with --check.
    Migrate {
        #[arg(
            long,
            help = "List pending migrations without applying them; exit 1 if any are pending, 2 if the check fails."
        )]
        check: bool,
    },
    /// Populate the database with dev fixture data.
    Seed {
        #[arg(
            long,
            help = "Insert the standard dev seed (one account, three notes, etc.)."
        )]
        dev: bool,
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
        Command::Serve => cmd_serve(&database_url).await?,
        Command::Migrate { check: false } => cmd_migrate(&database_url).await?,
        Command::Migrate { check: true } => return Ok(cmd_migrate_check(&database_url).await),
        Command::Seed { dev: _ } => cmd_seed(&database_url).await?,
    }

    Ok(ExitCode::SUCCESS)
}

// ── serve ─────────────────────────────────────────────────────────────────────

async fn cmd_serve(database_url: &str) -> Result<(), Box<dyn std::error::Error>> {
    let bind_addr: SocketAddr = env::var("BIND_ADDR")
        .unwrap_or_else(|_| "127.0.0.1:3000".to_string())
        .parse()?;
    let listener = tokio::net::TcpListener::bind(bind_addr).await?;
    let db = superstow_db::connect(database_url).await?;
    superstow_db::run_migrations(&db).await?;
    let state = superstow_server::AppState::new(db);
    // API only: no MCP endpoint (agents reach notes through a bridge the user
    // runs, never through this server) and no static files.
    let app = superstow_server::build_router(state);

    println!("superstow listening on http://{bind_addr}");
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;
    Ok(())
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

// ── seed ──────────────────────────────────────────────────────────────────────

async fn cmd_seed(database_url: &str) -> Result<(), Box<dyn std::error::Error>> {
    if std::env::var("SUPERSTOW_ALLOW_SEED").as_deref() != Ok("1") {
        eprintln!(
            "error: seed inserts fixed dev credentials and must not run against a live database.\n\
             Set SUPERSTOW_ALLOW_SEED=1 to confirm this is a development environment."
        );
        std::process::exit(1);
    }

    let db = superstow_db::connect(database_url).await?;
    superstow_db::run_migrations(&db).await?;

    let now = rfc3339_now();
    let account_id = "ACRN-A3F2-7B7C-4D6E-2F2C";
    let passphrase = "correcthorsebatterystaple";
    // Fixed salt so the derived hash stays stable across re-seeds within a session.
    let salt_b64 = "U2VlZFNhbHRGb3JEZXY="; // base64("SeedSaltForDev")
    let salt_bytes = STANDARD.decode(salt_b64)?;

    let kdf_params = serde_json::json!({
        "algorithm": "argon2id",
        "v": 19,
        "t": 2,
        "m": 19456,
        "p": 1,
        "salt": salt_b64,
    });

    // Derive passphrase_hash and content_key. Domain-separated by Argon2id
    // secret parameter — mirrors the TypeScript kdf.ts approach exactly.
    let params = Params::new(19456, 2, 1, Some(32)).map_err(|e| format!("argon2 params: {e}"))?;

    println!("seed: deriving keys via Argon2id (t=2, m=19456) …");

    let a2_hash = Argon2::new_with_secret(
        b"superstow:passphrase-hash:v1",
        Algorithm::Argon2id,
        Version::V0x13,
        params.clone(),
    )
    .map_err(|e| format!("argon2 init (hash): {e}"))?;
    let mut ph_bytes = [0u8; 32];
    a2_hash
        .hash_password_into(passphrase.as_bytes(), &salt_bytes, &mut ph_bytes)
        .map_err(|e| format!("argon2 hash: {e}"))?;
    let passphrase_hash = hex::encode(ph_bytes);

    let a2_ck = Argon2::new_with_secret(
        b"superstow:content-key:v1",
        Algorithm::Argon2id,
        Version::V0x13,
        params,
    )
    .map_err(|e| format!("argon2 init (ck): {e}"))?;
    let mut content_key = [0u8; 32];
    a2_ck
        .hash_password_into(passphrase.as_bytes(), &salt_bytes, &mut content_key)
        .map_err(|e| format!("argon2 content-key: {e}"))?;

    // Wipe existing seed rows so re-seeding is safe and idempotent.
    sqlx::query("DELETE FROM proposals WHERE account_id = ?")
        .bind(account_id)
        .execute(&db)
        .await?;
    sqlx::query(
        "DELETE FROM snapshots WHERE note_id IN \
         (SELECT note_id FROM notes WHERE account_id = ?)",
    )
    .bind(account_id)
    .execute(&db)
    .await?;
    sqlx::query("DELETE FROM ops WHERE account_id = ?")
        .bind(account_id)
        .execute(&db)
        .await?;
    sqlx::query("DELETE FROM notes WHERE account_id = ?")
        .bind(account_id)
        .execute(&db)
        .await?;
    sqlx::query("DELETE FROM mcp_pairings WHERE account_id = ?")
        .bind(account_id)
        .execute(&db)
        .await?;
    sqlx::query("DELETE FROM sessions WHERE account_id = ?")
        .bind(account_id)
        .execute(&db)
        .await?;
    sqlx::query("DELETE FROM accounts WHERE account_id = ?")
        .bind(account_id)
        .execute(&db)
        .await?;

    // Account.
    let paid_through = (time::OffsetDateTime::now_utc() + time::Duration::days(30))
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default();
    superstow_db::accounts::insert(
        &db,
        &AccountRow {
            account_id: account_id.to_string(),
            passphrase_hash,
            kdf_params: kdf_params.to_string(),
            status: AccountStatus::Active,
            paid_through_at: Some(paid_through),
            last_login_at: Some(now.clone()),
            created_at: now.clone(),
        },
    )
    .await?;

    // Sessions.
    superstow_db::sessions::insert(
        &db,
        &SessionRow {
            session_id: superstow_core::session_id_for("sess-dev-001"),
            account_id: account_id.to_string(),
            created_at: now.clone(),
            last_seen_at: now.clone(),
            user_agent: Some("Dev seed session".to_string()),
            expires_at: None,
        },
    )
    .await?;
    let three_days_ago = (time::OffsetDateTime::now_utc() - time::Duration::days(3))
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default();
    let two_hours_ago = (time::OffsetDateTime::now_utc() - time::Duration::hours(2))
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default();
    superstow_db::sessions::insert(
        &db,
        &SessionRow {
            session_id: superstow_core::session_id_for("sess-dev-002"),
            account_id: account_id.to_string(),
            created_at: three_days_ago,
            last_seen_at: two_hours_ago,
            user_agent: Some("Firefox on Linux".to_string()),
            expires_at: None,
        },
    )
    .await?;

    // Notes with encrypted bodies.
    let note_specs: &[(&str, &str, &str, serde_json::Value)] = &[
        (
            "note-001",
            "First capture",
            "captures/2026-05-16",
            serde_json::json!({"captured_at": "2026-05-16", "source": "browser"}),
        ),
        (
            "note-002",
            "Mock-layer pattern",
            "decisions/mock-layer",
            serde_json::json!({"status": "accepted", "decided_at": "2026-05-16", "deciders": ["maintainer"]}),
        ),
        (
            "note-003",
            "Superstow MVP",
            "projects/superstow-mvp",
            serde_json::json!({"status": "active", "owner": "maintainer", "due": "2026-09-01"}),
        ),
    ];

    for (note_id, title, path, frontmatter) in note_specs {
        let snapshot_id = format!("snap-{note_id}-1");
        let ad = superstow_core::ad_for_snapshot(note_id, &snapshot_id);
        let body = format!("{title} body");
        let ciphertext = superstow_core::encrypt_envelope(body.as_bytes(), &content_key, &ad)
            .map_err(|e| format!("encrypt {note_id}: {e}"))?;
        let ad_b64 = STANDARD.encode(&ad);
        superstow_db::notes::insert(
            &db,
            &NoteRow {
                note_id: note_id.to_string(),
                account_id: account_id.to_string(),
                path: Some(path.to_string()),
                frontmatter: frontmatter.to_string(),
                structure: None,
                created_at: now.clone(),
                updated_at: now.clone(),
                deleted_at: None,
                origin_pairing_id: None,
                origin_model: None,
                origin_prompt_hint: None,
                origin_session_id: None,
            },
        )
        .await?;

        superstow_db::snapshots::insert(
            &db,
            &SnapshotRow {
                snapshot_id,
                note_id: note_id.to_string(),
                // The CLI imports a hosted export: genuinely sealed bytes.
                payload: ciphertext,
                nonce: String::new(),
                associated_data: ad_b64,
                op_count: 0,
                created_at: now.clone(),
            },
        )
        .await?;
    }

    // Pairing — the seeded proposal below needs one to come from.
    let (_bearer_token, bearer_hash) = superstow_core::generate_pairing_bearer("pair-001");
    superstow_db::pairings::insert(
        &db,
        &PairingRow {
            pairing_id: "pair-001".to_string(),
            account_id: account_id.to_string(),
            label: "Claude Code (dev)".to_string(),
            wrapped_content_key: Some(STANDARD.encode("encrypted:wrapped-key")),
            pairing_key: Some(STANDARD.encode("encrypted:pairing-key")),
            bearer_token_hash: Some(bearer_hash),
            created_at: now.clone(),
            last_used_at: Some(now.clone()),
            revoked_at: None,
            expires_at: None,
            rate_limit_per_minute: None,
            auto_accept_hourly_cap: None,
        },
    )
    .await?;

    // Proposals with encrypted bodies.
    let proposal_specs: &[(&str, Option<&str>, &str)] = &[
        (
            "prop-001",
            Some("note-002"),
            "Proposed addition: latency simulator",
        ),
        ("prop-002", None, "Proposed new note: error handling spec"),
        (
            "prop-003",
            Some("note-001"),
            "Proposed paragraph rewrite (will conflict on accept)",
        ),
    ];

    for (proposal_id, target_note_id, body) in proposal_specs {
        let ad = superstow_core::ad_for_proposal(proposal_id, "pair-001");
        let ciphertext = superstow_core::encrypt_envelope(body.as_bytes(), &content_key, &ad)
            .map_err(|e| format!("encrypt {proposal_id}: {e}"))?;
        let ad_b64 = STANDARD.encode(&ad);

        superstow_db::proposals::insert(
            &db,
            &ProposalRow {
                proposal_id: proposal_id.to_string(),
                account_id: account_id.to_string(),
                target_note_id: target_note_id.map(str::to_owned),
                path: None,
                pairing_id: "pair-001".to_string(),
                body_ciphertext: ciphertext,
                nonce: String::new(),
                associated_data: ad_b64,
                status: ProposalStatus::Pending,
                resolution_reason_ciphertext: None,
                created_at: now.clone(),
                resolved_at: None,
                hints_json: None,
                auto_accepted: false,
                frontmatter_json: None,
                model: None,
                prompt_hint: None,
                summary: None,
                session_id: None,
                base_snapshot_id: None,
                sealed_under: superstow_db::proposals::SEALED_UNDER_CONTENT.into(),
            },
        )
        .await?;
    }

    println!("seed: done");
    println!("  account:        {account_id}");
    println!("  passphrase:     {passphrase}");
    println!("  session bearer: sess-dev-001");

    Ok(())
}

// ── helpers ───────────────────────────────────────────────────────────────────

fn rfc3339_now() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_else(|_| "1970-01-01T00:00:00Z".to_string())
}
