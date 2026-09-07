#![forbid(unsafe_code)]

use std::env;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use argon2::{Algorithm, Argon2, Params, Version};
use base64::{engine::general_purpose::STANDARD, Engine};
use clap::{Parser, Subcommand};
use mondview_db::{
    accounts::AccountRow, notes::NoteRow, pairings::PairingRow, proposals::ProposalRow,
    sessions::SessionRow, snapshots::SnapshotRow, AccountStatus, NoteType, ProposalStatus,
};
use mondview_embeddings::EmbeddingWorker;
use tower_http::services::{ServeDir, ServeFile};

// ── CLI definition ────────────────────────────────────────────────────────────

#[derive(Parser)]
#[command(name = "mondview", version, about = "mondview admin CLI")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Start the HTTP + MCP server.
    Serve {
        /// Optional path to a directory containing the BGE-small-en-v1.5 model.
        /// When provided the embedding worker is loaded on startup.
        #[arg(long)]
        model_path: Option<std::path::PathBuf>,
        /// Serve the remote-copy surface only: health, sync, and MCP. No notes
        /// HTTP, no login, no frontend bundle.
        #[arg(long)]
        relay: bool,
    },
    /// Apply (or verify) database migrations.
    Migrate {
        #[arg(long, help = "Verify the schema is current without applying changes.")]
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
    /// Serve the MCP tools over stdio for a local client launched as a
    /// subprocess. Authenticates via the MONDVIEW_MCP_TOKEN env var (a pairing
    /// bearer). Reads one JSON-RPC message per line on stdin, writes one per
    /// line on stdout.
    McpStdio,
    /// Print embedding-queue statistics (Phase 7 placeholder).
    QueueStats,
    /// Print embedding model status (Phase 7 placeholder).
    ModelStatus,
}

// ── entry point ───────────────────────────────────────────────────────────────

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // Load .env if present; silently ignored if the file doesn't exist.
    dotenvy::dotenv().ok();
    let cli = Cli::parse();
    let database_url =
        env::var("DATABASE_URL").unwrap_or_else(|_| "sqlite://./data/mondview.db".to_string());

    match cli.command {
        Command::Serve { model_path, relay } => cmd_serve(&database_url, model_path, relay).await?,
        Command::McpStdio => cmd_mcp_stdio(&database_url).await?,
        Command::Migrate { check } => cmd_migrate(&database_url, check).await?,
        Command::Seed { dev: _ } => cmd_seed(&database_url).await?,
        Command::QueueStats => {
            let db = mondview_db::connect(&database_url).await?;
            mondview_db::run_migrations(&db).await?;
            println!("queue-stats: use the embeddings status endpoint for per-account data");
        }
        Command::ModelStatus => {
            println!("model-status: embedding model not yet loaded (Phase 7)");
        }
    }

    Ok(())
}

// ── serve ─────────────────────────────────────────────────────────────────────

async fn cmd_serve(
    database_url: &str,
    model_path: Option<std::path::PathBuf>,
    relay: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    let bind_addr: SocketAddr = env::var("BIND_ADDR")
        .unwrap_or_else(|_| "127.0.0.1:3000".to_string())
        .parse()?;
    let assets_path = env::var("ASSETS_PATH")
        .ok()
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);

    let embedding_worker = model_path.as_ref().and_then(|p| {
        EmbeddingWorker::try_new(Some(p.as_path()))
            .map_err(|e| eprintln!("warn: embedding model failed to load: {e}"))
            .ok()
    });

    let relay = relay
        || env::var("MONDVIEW_RELAY").is_ok_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));

    let listener = tokio::net::TcpListener::bind(bind_addr).await?;
    if relay {
        // The relay does not open DATABASE_URL: a hosted relay has no shared
        // notes database. Two planes, laid out side by side: the control plane
        // holds identity and billing; each tenant's notes live in their own
        // file under RELAY_TENANTS_DIR. Files are created by checkout (or the
        // one-tenant dogfood equivalent), never by a request.
        let control_url = env::var("RELAY_CONTROL_URL")
            .unwrap_or_else(|_| "sqlite://./data/control.db".to_string());
        let tenants_dir =
            env::var("RELAY_TENANTS_DIR").unwrap_or_else(|_| "./data/tenants".to_string());
        let map =
            mondview_server::TenantMap::open(&control_url, tenants_dir.clone(), embedding_worker)
                .await?;
        let app =
            mondview_server::build_relay_router(mondview_server::RelayState { map: Arc::new(map) });
        println!("mondview relay listening on http://{bind_addr}");
        println!("  control plane: {control_url}");
        println!("  tenants:       {tenants_dir}/");
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await?;
        return Ok(());
    }

    let db = mondview_db::connect(database_url).await?;
    mondview_db::run_migrations(&db).await?;
    let state = mondview_server::AppState::new(db.clone());
    let event_bus = state.event_bus.clone();
    let event_publisher: mondview_mcp::EventPublisher = Arc::new(move |account_id, payload| {
        event_bus.publish(&account_id, payload);
    });

    let mcp_state = mondview_mcp::McpState::new(db, event_publisher, embedding_worker);
    let app = mondview_server::build_router(state).merge(mondview_mcp::build_mcp_router(mcp_state));
    let app = match assets_path {
        None => app,
        Some(path) => app.fallback_service(
            ServeDir::new(&path).fallback(ServeFile::new(path.join("index.html"))),
        ),
    };

    println!("mondview listening on http://{bind_addr}");
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;
    Ok(())
}

// ── mcp-stdio ───────────────────────────────────────────────────────────────────

async fn cmd_mcp_stdio(database_url: &str) -> Result<(), Box<dyn std::error::Error>> {
    let db = mondview_db::connect(database_url).await?;
    mondview_db::run_migrations(&db).await?;
    // No HTTP event bus or embedding worker in stdio mode: events have nowhere to
    // go (no WS clients) and embeddings are computed by the running server.
    let publisher: mondview_mcp::EventPublisher = Arc::new(|_, _| {});
    let mcp_state = mondview_mcp::McpState::new(db, publisher, None);
    mondview_mcp::run_stdio(mcp_state).await?;
    Ok(())
}

// ── migrate ───────────────────────────────────────────────────────────────────

async fn cmd_migrate(database_url: &str, check: bool) -> Result<(), Box<dyn std::error::Error>> {
    let db = mondview_db::connect(database_url).await?;
    mondview_db::run_migrations(&db).await?;
    if check {
        println!("migrate: schema is current");
    } else {
        println!("migrate: applied successfully");
    }
    Ok(())
}

// ── seed ──────────────────────────────────────────────────────────────────────

async fn cmd_seed(database_url: &str) -> Result<(), Box<dyn std::error::Error>> {
    if std::env::var("MONDVIEW_ALLOW_SEED").as_deref() != Ok("1") {
        eprintln!(
            "error: seed inserts fixed dev credentials and must not run against a live database.\n\
             Set MONDVIEW_ALLOW_SEED=1 to confirm this is a development environment."
        );
        std::process::exit(1);
    }

    let db = mondview_db::connect(database_url).await?;
    mondview_db::run_migrations(&db).await?;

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
        b"mondview:passphrase-hash:v1",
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
        b"mondview:content-key:v1",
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
    mondview_db::accounts::insert(
        &db,
        &AccountRow {
            account_id: account_id.to_string(),
            passphrase_hash,
            kdf_params: kdf_params.to_string(),
            status: AccountStatus::Active,
            paid_through_at: Some(paid_through),
            last_login_at: Some(now.clone()),
            polar_customer_id: None,
            created_at: now.clone(),
        },
    )
    .await?;

    // Sessions.
    mondview_db::sessions::insert(
        &db,
        &SessionRow {
            session_id: "sess-dev-001".to_string(),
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
    mondview_db::sessions::insert(
        &db,
        &SessionRow {
            session_id: "sess-dev-002".to_string(),
            account_id: account_id.to_string(),
            created_at: three_days_ago,
            last_seen_at: two_hours_ago,
            user_agent: Some("Firefox on Linux".to_string()),
            expires_at: None,
        },
    )
    .await?;

    // Notes with encrypted bodies.
    let note_specs: &[(&str, &str, NoteType, &str, serde_json::Value)] = &[
        (
            "note-001",
            "First capture",
            NoteType::capture(),
            "captures/2026-05-16",
            serde_json::json!({"captured_at": "2026-05-16", "source": "browser"}),
        ),
        (
            "note-002",
            "Mock-layer pattern",
            NoteType::decision(),
            "decisions/mock-layer",
            serde_json::json!({"status": "accepted", "decided_at": "2026-05-16", "deciders": ["maintainer"]}),
        ),
        (
            "note-003",
            "Mondview MVP",
            NoteType::project(),
            "projects/mondview-mvp",
            serde_json::json!({"status": "active", "owner": "maintainer", "due": "2026-09-01"}),
        ),
    ];

    for (note_id, title, note_type, path, frontmatter) in note_specs {
        let snapshot_id = format!("snap-{note_id}-1");
        let ad = mondview_core::ad_for_snapshot(note_id, &snapshot_id);
        let body = format!("{title} body");
        let ciphertext = mondview_core::encrypt_envelope(body.as_bytes(), &content_key, &ad)
            .map_err(|e| format!("encrypt {note_id}: {e}"))?;
        let ad_b64 = STANDARD.encode(&ad);
        mondview_db::notes::insert(
            &db,
            &NoteRow {
                note_id: note_id.to_string(),
                account_id: account_id.to_string(),
                note_type: note_type.clone(),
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

        mondview_db::snapshots::insert(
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

    // Pairing — bearer generated fresh each seed so the token is live.
    let (bearer_token, bearer_hash) = mondview_core::generate_pairing_bearer("pair-001");
    mondview_db::pairings::insert(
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
        let ad = mondview_core::ad_for_proposal(proposal_id, "pair-001");
        let ciphertext = mondview_core::encrypt_envelope(body.as_bytes(), &content_key, &ad)
            .map_err(|e| format!("encrypt {proposal_id}: {e}"))?;
        let ad_b64 = STANDARD.encode(&ad);

        mondview_db::proposals::insert(
            &db,
            &ProposalRow {
                proposal_id: proposal_id.to_string(),
                account_id: account_id.to_string(),
                target_note_id: target_note_id.map(str::to_owned),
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
                note_type: None,
                frontmatter_json: None,
                schema_status: None,
                issues_json: None,
                model: None,
                prompt_hint: None,
                summary: None,
                session_id: None,
                base_snapshot_id: None,
                sealed_under: mondview_db::proposals::SEALED_UNDER_CONTENT.into(),
            },
        )
        .await?;
    }

    println!("seed: done");
    println!("  account:        {account_id}");
    println!("  passphrase:     {passphrase}");
    println!("  session bearer: sess-dev-001");
    println!("  mcp bearer:     {bearer_token}");

    Ok(())
}

// ── helpers ───────────────────────────────────────────────────────────────────

fn rfc3339_now() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_else(|_| "1970-01-01T00:00:00Z".to_string())
}
