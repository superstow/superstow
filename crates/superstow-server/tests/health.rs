//! `GET /api/v1/health`: what the deploy and the uptime probe rely on.

use axum::{
    body::Body,
    http::{Request, StatusCode},
};
use http_body_util::BodyExt;
use serde_json::Value;
use superstow_db::pool::test_pool;
use superstow_server::{build_router, AppState};
use tower::ServiceExt;

async fn health(app: axum::Router) -> (StatusCode, Value) {
    let response = app
        .oneshot(Request::get("/api/v1/health").body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (status, serde_json::from_slice(&bytes).unwrap())
}

#[tokio::test]
async fn healthy_answers_200_with_the_build() {
    let (status, body) = health(build_router(AppState::for_tests(test_pool().await))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["status"], "ok");
    assert_eq!(body["db"], "ok");
    assert_eq!(body["version"], env!("CARGO_PKG_VERSION"));
    // A local build has no commit; the field is still there.
    assert!(body.get("commit").is_some());
}

#[tokio::test]
async fn an_unreachable_database_answers_503() {
    let db = test_pool().await;
    let app = build_router(AppState::for_tests(db.clone()));
    db.close().await;
    let (status, body) = health(app).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(body["status"], "error");
    assert_eq!(body["db"], "error");
}
