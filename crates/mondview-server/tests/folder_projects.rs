//! Integration tests for the folder-projects slice: bind a folder to a project
//! note, list, delete, and the validation that the target is a live project.
//!
//! Each test builds a fresh in-memory db + router and drives it via
//! `tower::ServiceExt::oneshot`. No TCP socket is opened.

use std::net::{IpAddr, Ipv4Addr, SocketAddr};

use axum::{
    body::Body,
    extract::ConnectInfo,
    http::{header, Method, Request, StatusCode},
};
use http_body_util::BodyExt;
use mondview_db::pool::test_pool;
use mondview_server::{build_router, AppState};
use serde_json::{json, Value};
use tower::ServiceExt;

const FAKE_HASH: &str = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";

fn fake_addr() -> SocketAddr {
    SocketAddr::new(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)), 12345)
}

async fn build_app() -> axum::Router {
    let db = test_pool().await;
    build_router(AppState::for_tests(db))
}

fn req_json(method: Method, uri: &str, body: Value) -> Request<Body> {
    let mut req = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    req.extensions_mut().insert(ConnectInfo(fake_addr()));
    req
}

fn req_empty(method: Method, uri: &str) -> Request<Body> {
    let mut req = Request::builder()
        .method(method)
        .uri(uri)
        .body(Body::empty())
        .unwrap();
    req.extensions_mut().insert(ConnectInfo(fake_addr()));
    req
}

fn authed(mut req: Request<Body>, token: &str) -> Request<Body> {
    req.headers_mut().insert(
        header::AUTHORIZATION,
        format!("Bearer {token}").parse().unwrap(),
    );
    req
}

async fn read_json(body: Body) -> Value {
    let bytes = body.collect().await.unwrap().to_bytes();
    serde_json::from_slice(&bytes).unwrap()
}

async fn signup_and_token(app: &axum::Router) -> String {
    let req = req_json(
        Method::POST,
        "/api/v1/auth/signup",
        json!({
            "passphrase_hash": FAKE_HASH,
            "kdf_params": {
                "algorithm": "argon2id",
                "v": 19, "t": 2, "m": 19456, "p": 1,
                "salt": "AAAAAAAAAAAAAAAAAAAAAA=="
            }
        }),
    );
    let res = app.clone().oneshot(req).await.unwrap();
    let body = read_json(res.into_body()).await;
    body["bearer_token"].as_str().unwrap().to_string()
}

/// Create a note of the given type and return its id.
async fn create_note(app: &axum::Router, token: &str, note_type: &str) -> String {
    let req = authed(
        req_json(
            Method::POST,
            "/api/v1/notes",
            json!({
                "type": note_type,
                "initial_snapshot": {
                    "ciphertext": "c2VlZA==",
                    "nonce": "",
                    "associated_data": "",
                    "op_count": 0
                },
                "initial_ops": []
            }),
        ),
        token,
    );
    let res = app.clone().oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::CREATED);
    let meta = read_json(res.into_body()).await;
    meta["note_id"].as_str().unwrap().to_string()
}

async fn bind(app: &axum::Router, token: &str, folder: &str, project_id: &str) -> StatusCode {
    let req = authed(
        req_json(
            Method::PUT,
            "/api/v1/folders/projects",
            json!({ "folder_path": folder, "project_note_id": project_id }),
        ),
        token,
    );
    app.clone().oneshot(req).await.unwrap().status()
}

#[tokio::test]
async fn bind_list_delete_a_project() {
    let app = build_app().await;
    let token = signup_and_token(&app).await;
    let project = create_note(&app, &token, "project").await;

    assert_eq!(bind(&app, &token, "team", &project).await, StatusCode::OK);

    let res = app
        .clone()
        .oneshot(authed(
            req_empty(Method::GET, "/api/v1/folders/projects"),
            &token,
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let list = read_json(res.into_body()).await;
    assert_eq!(list.as_array().unwrap().len(), 1);
    assert_eq!(list[0]["folder_path"], json!("team"));
    assert_eq!(list[0]["project_note_id"], json!(project));

    let res = app
        .clone()
        .oneshot(authed(
            req_empty(Method::DELETE, "/api/v1/folders/projects/team"),
            &token,
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn rejects_binding_to_a_non_project_note() {
    let app = build_app().await;
    let token = signup_and_token(&app).await;
    let capture = create_note(&app, &token, "capture").await;
    assert_eq!(
        bind(&app, &token, "team", &capture).await,
        StatusCode::BAD_REQUEST
    );
}

#[tokio::test]
async fn rejects_binding_to_a_missing_note() {
    let app = build_app().await;
    let token = signup_and_token(&app).await;
    assert_eq!(
        bind(&app, &token, "team", "note_does_not_exist").await,
        StatusCode::BAD_REQUEST
    );
}

#[tokio::test]
async fn rejects_binding_to_a_soft_deleted_project() {
    let app = build_app().await;
    let token = signup_and_token(&app).await;
    let project = create_note(&app, &token, "project").await;
    // Soft-delete the project note, then try to bind to it.
    let res = app
        .clone()
        .oneshot(authed(
            req_empty(Method::DELETE, &format!("/api/v1/notes/{project}")),
            &token,
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        bind(&app, &token, "team", &project).await,
        StatusCode::BAD_REQUEST
    );
}

#[tokio::test]
async fn cannot_bind_to_another_accounts_project() {
    // Account isolation: A must not be able to bind a folder to B's project
    // note. The lookup is account-scoped, so B's id reads as "not found" for A.
    let app = build_app().await;
    let token_a = signup_and_token(&app).await;
    let token_b = signup_and_token(&app).await;
    let b_project = create_note(&app, &token_b, "project").await;
    assert_eq!(
        bind(&app, &token_a, "team", &b_project).await,
        StatusCode::BAD_REQUEST
    );
    // And A's folder list stays empty (nothing leaked or written cross-account).
    let res = app
        .clone()
        .oneshot(authed(
            req_empty(Method::GET, "/api/v1/folders/projects"),
            &token_a,
        ))
        .await
        .unwrap();
    let list = read_json(res.into_body()).await;
    assert_eq!(list.as_array().unwrap().len(), 0);
}
