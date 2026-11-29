//! `GET /api/v1/health`: what the deploy and the uptime probe rely on.

mod common;

use axum::{
    body::Body,
    http::{Request, StatusCode},
};
use common::*;
use serde_json::Value;

/// A bare GET, as an uptime probe sends it: no content type, no client address.
async fn health(app: &axum::Router) -> (StatusCode, Value) {
    let req = Request::get("/api/v1/health").body(Body::empty()).unwrap();
    call(app, req).await
}

#[tokio::test]
async fn healthy_answers_200_with_the_build() {
    let (status, body) = health(&test_app().await).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["status"], "ok");
    assert_eq!(body["db"], "ok");
    assert_eq!(body["version"], env!("CARGO_PKG_VERSION"));
    // A local build has no commit; the field is still there.
    assert!(body.get("commit").is_some());
}

#[tokio::test]
async fn an_unreachable_database_answers_503() {
    let (app, db) = test_app_and_db().await;
    db.close().await;
    let (status, body) = health(&app).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(body["status"], "error");
    assert_eq!(body["db"], "error");
}
