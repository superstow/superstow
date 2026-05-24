use std::env;
use std::net::SocketAddr;
use std::path::PathBuf;

use mondview_server::{build_full_router, AppState};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let database_url =
        env::var("DATABASE_URL").unwrap_or_else(|_| "sqlite://./data/mondview.db".to_string());
    let bind_addr: SocketAddr = env::var("BIND_ADDR")
        .unwrap_or_else(|_| "127.0.0.1:3000".to_string())
        .parse()?;
    let assets_path = env::var("ASSETS_PATH").ok().map(PathBuf::from);

    let db = mondview_db::connect(&database_url).await?;
    mondview_db::run_migrations(&db).await?;

    let state = AppState::new(db);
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
