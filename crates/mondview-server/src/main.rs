use std::env;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::time::Duration;

use mondview_server::{build_full_router, AppState};
use time::{format_description::well_known::Rfc3339, Duration as TimeDuration, OffsetDateTime};

const DEFAULT_TRASH_RETENTION_DAYS: u64 = 30;
const DEFAULT_SWEEP_INTERVAL_HOURS: u64 = 24;

fn parse_env_u64(name: &str, default: u64) -> u64 {
    env::var(name)
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(default)
        .max(1)
}

fn trash_cutoff(retention_days: u64) -> String {
    let cutoff = OffsetDateTime::now_utc() - TimeDuration::days(retention_days as i64);
    cutoff
        .format(&Rfc3339)
        .expect("Rfc3339 formatting is infallible")
}

async fn sweep_task(engine: mondview_engine::Engine, retention_days: u64) {
    let interval_hours = parse_env_u64("TRASH_SWEEP_INTERVAL_HOURS", DEFAULT_SWEEP_INTERVAL_HOURS);
    let mut interval = tokio::time::interval(Duration::from_secs(interval_hours * 3600));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        let cutoff = trash_cutoff(retention_days);
        match engine.sweep_trash(&cutoff).await {
            Ok(result) => {
                println!(
                    "trash sweep complete: {} notes purged, {} folders purged",
                    result.notes_purged, result.folders_purged
                );
            }
            Err(err) => {
                eprintln!("trash sweep failed: {err}");
            }
        }
        interval.tick().await;
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let database_url =
        env::var("DATABASE_URL").unwrap_or_else(|_| "sqlite://./data/mondview.db".to_string());
    let bind_addr: SocketAddr = env::var("BIND_ADDR")
        .unwrap_or_else(|_| "127.0.0.1:3000".to_string())
        .parse()?;
    let assets_path = env::var("ASSETS_PATH").ok().map(PathBuf::from);
    let retention_days = parse_env_u64("TRASH_RETENTION_DAYS", DEFAULT_TRASH_RETENTION_DAYS);

    let db = mondview_db::connect(&database_url).await?;
    mondview_db::run_migrations(&db).await?;

    // Build the state first: the engine it owns is now the only path to storage,
    // including for the maintenance sweep below.
    let state = AppState::new(db);

    // Run one immediate sweep, then start the periodic background task.
    let immediate_cutoff = trash_cutoff(retention_days);
    match state.engine.sweep_trash(&immediate_cutoff).await {
        Ok(result) => println!(
            "initial trash sweep complete: {} notes purged, {} folders purged",
            result.notes_purged, result.folders_purged
        ),
        Err(err) => eprintln!("initial trash sweep failed: {err}"),
    }
    tokio::task::spawn(sweep_task(state.engine.clone(), retention_days));

    let app = build_full_router(state, assets_path);

    let listener = tokio::net::TcpListener::bind(bind_addr).await?;
    println!("mondview-server listening on http://{bind_addr}");
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;
    Ok(())
}
