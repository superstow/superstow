//! The remote-copy router is a subset: health and sync, not the notes API.

use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use mondview_db::pool::test_pool;
use mondview_server::{build_relay_router, AppState};
use tower::ServiceExt;

async fn app() -> axum::Router {
    let pool = test_pool().await;
    let state = AppState::for_tests(pool.clone());
    let mcp = mondview_mcp::McpState::from_engine(state.engine.clone(), None);
    build_relay_router(state, mcp)
}

async fn call(app: axum::Router, method: &str, uri: &str) -> StatusCode {
    let req = Request::builder()
        .method(method)
        .uri(uri)
        .body(Body::empty())
        .unwrap();
    app.oneshot(req).await.unwrap().status()
}

#[tokio::test]
async fn health_is_unauthenticated() {
    let app = app().await;
    assert_eq!(call(app, "GET", "/api/v1/health").await, StatusCode::OK);
}

#[tokio::test]
async fn sync_without_a_pairing_is_refused() {
    let app = app().await;
    assert_eq!(
        call(app, "GET", "/api/v1/relay/status").await,
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn the_notes_api_is_not_mounted() {
    let app = app().await;
    let req = Request::builder()
        .method("GET")
        .uri("/api/v1/account")
        .body(Body::empty())
        .unwrap();
    let res = app.oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::NOT_FOUND);
    let _ = res.into_body().collect().await;
}
