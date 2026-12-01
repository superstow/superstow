use std::env;
use std::net::SocketAddr;
use std::time::Duration;

use superstow_db::history::{HistoryRetention, Thinning};
use superstow_server::{build_router, AppState};
use time::Duration as TimeDuration;

const DEFAULT_TRASH_RETENTION_DAYS: u64 = 30;
const DEFAULT_SWEEP_INTERVAL_HOURS: u64 = 24;
/// How often failed-login rows past the lockout window, and expired sessions,
/// are dropped. Short next to the one-hour window, so the failure table only
/// ever holds about one window's worth of rows, however many distinct account
/// numbers a flood sends.
const DEFAULT_AUTH_SWEEP_INTERVAL_MINUTES: u64 = 10;
/// How long after paid time ends an account keeps the paid plan's rule for
/// earlier versions of a note, before the free plan's rule applies.
const LAPSED_HISTORY_GRACE_DAYS: i64 = 30;
/// Every earlier version this recent is kept, on every plan.
const HISTORY_KEEP_ALL_HOURS: i64 = 24;
/// Saves of one note less than this far apart are one editing session, which
/// keeps only its last version once it is older than a day.
const HISTORY_SESSION_GAP_MINUTES: i64 = 10;
/// How long the free plan keeps earlier versions (one per editing session).
const FREE_HISTORY_DAYS: i64 = 7;
/// How long paid time keeps one version per editing session.
const PAID_PER_SESSION_DAYS: i64 = 30;
/// How long paid time keeps earlier versions (one per day past the sessions).
const PAID_HISTORY_DAYS: i64 = 90;

/// The rule the history sweep thins earlier versions by.
const HISTORY_RETENTION: HistoryRetention = HistoryRetention {
    keep_all: TimeDuration::hours(HISTORY_KEEP_ALL_HOURS),
    session_gap: TimeDuration::minutes(HISTORY_SESSION_GAP_MINUTES),
    lapse_grace: TimeDuration::days(LAPSED_HISTORY_GRACE_DAYS),
    free: Thinning {
        per_session: TimeDuration::days(FREE_HISTORY_DAYS),
        per_day: TimeDuration::days(FREE_HISTORY_DAYS),
    },
    paid: Thinning {
        per_session: TimeDuration::days(PAID_PER_SESSION_DAYS),
        per_day: TimeDuration::days(PAID_HISTORY_DAYS),
    },
};

fn parse_env_u64(name: &str, default: u64) -> u64 {
    env::var(name)
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(default)
        .max(1)
}

fn trash_cutoff(retention_days: u64) -> String {
    superstow_engine::iso_in(-TimeDuration::days(retention_days as i64))
}

async fn sweep_task(engine: superstow_engine::Engine, retention_days: u64) {
    let interval_hours = parse_env_u64("TRASH_SWEEP_INTERVAL_HOURS", DEFAULT_SWEEP_INTERVAL_HOURS);
    let mut interval = tokio::time::interval(Duration::from_secs(interval_hours * 3600));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        let cutoff = trash_cutoff(retention_days);
        match engine.prune_history(&HISTORY_RETENTION).await {
            Ok(n) if n > 0 => println!("history prune: {n} old versions dropped"),
            Ok(_) => {}
            Err(err) => eprintln!("history prune failed: {err}"),
        }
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

fn auth_sweep_interval() -> Duration {
    let minutes = parse_env_u64(
        "AUTH_SWEEP_INTERVAL_MINUTES",
        DEFAULT_AUTH_SWEEP_INTERVAL_MINUTES,
    );
    Duration::from_secs(minutes * 60)
}

async fn auth_sweep_task(engine: superstow_engine::Engine) {
    let mut interval = tokio::time::interval(auth_sweep_interval());
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        interval.tick().await;
        match engine.sweep_auth_records().await {
            Ok((failures, sessions)) if failures + sessions > 0 => println!(
                "auth sweep: {failures} old failed logins, {sessions} expired sessions dropped"
            ),
            Ok(_) => {}
            Err(err) => eprintln!("auth sweep failed: {err}"),
        }
        if let Err(err) = engine.sweep_bridge_requests().await {
            eprintln!("bridge request sweep failed: {err}");
        }
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let database_url =
        env::var("DATABASE_URL").unwrap_or_else(|_| "sqlite://./data/superstow.db".to_string());
    let bind_addr: SocketAddr = env::var("BIND_ADDR")
        .unwrap_or_else(|_| "127.0.0.1:3000".to_string())
        .parse()?;
    let retention_days = parse_env_u64("TRASH_RETENTION_DAYS", DEFAULT_TRASH_RETENTION_DAYS);

    let db = superstow_db::connect(&database_url).await?;
    superstow_db::run_migrations(&db).await?;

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
    tokio::task::spawn(auth_sweep_task(state.engine.clone()));

    // API only: the web app is served separately, never from this binary.
    let app = build_router(state);

    let listener = tokio::net::TcpListener::bind(bind_addr).await?;
    println!("superstow-server listening on http://{bind_addr}");
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Rows only matter inside the lockout window; sweeping much less often
    /// than that lets a flood of distinct account numbers pile up between
    /// sweeps.
    #[test]
    fn auth_records_are_swept_well_within_the_lockout_window() {
        let window = superstow_engine::AuthPolicy::default().login_failure_window;
        assert!(auth_sweep_interval() * 4 <= window);
    }
}
