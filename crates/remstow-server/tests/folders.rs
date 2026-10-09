//! Integration tests for the declared-folders slice.
//!
//! `GET /api/v1/folders/dirs` had no coverage anywhere before this file, which
//! made it the riskiest handler in the engine migration: nothing would have
//! caught a regression in the `include_deleted` flag threading or the account
//! scope. These are characterisation tests — written against the behaviour as it
//! stands so the migration onto `Engine::list_folders` is provably a no-op.
//!
//! Same harness as the other suites: a fresh in-memory db + router per test,
//! driven through `tower::ServiceExt::oneshot`. No TCP socket is opened.

use std::net::{IpAddr, Ipv4Addr, SocketAddr};

use axum::{
    body::Body,
    extract::ConnectInfo,
    http::{header, Method, Request, StatusCode},
};
use http_body_util::BodyExt;
use remstow_db::pool::test_pool;
use remstow_server::{build_router, AppState};
use serde_json::{json, Value};
use tower::ServiceExt;

// ─── helpers ───────────────────────────────────────────────────────────────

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
    let token = body["bearer_token"].as_str().unwrap().to_string();
    add_door(app, &token).await;
    token
}

/// Give the account its passphrase door, as the web app does right after
/// signup. Note writes are refused without one.
async fn add_door(app: &axum::Router, token: &str) {
    let req = authed(
        req_json(
            Method::PUT,
            "/api/v1/account/key-wraps/passphrase",
            json!({
                "wrapped_key": "dGVzdC13cmFw",
                "kdf_params": {
                    "algorithm": "argon2id",
                    "v": 19, "t": 2, "m": 19456, "p": 1,
                    "salt": "AAAAAAAAAAAAAAAAAAAAAA=="
                }
            }),
        ),
        token,
    );
    let res = app.clone().oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::NO_CONTENT);
}

async fn declare_folder(app: &axum::Router, token: &str, folder_path: &str) {
    let req = authed(
        req_json(
            Method::PUT,
            "/api/v1/folders/dirs",
            json!({ "folder_path": folder_path }),
        ),
        token,
    );
    let res = app.clone().oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK, "declaring {folder_path}");
}

async fn trash_folder(app: &axum::Router, token: &str, folder_path: &str) {
    let req = authed(
        req_empty(
            Method::DELETE,
            &format!("/api/v1/folders/dirs/{folder_path}"),
        ),
        token,
    );
    let res = app.clone().oneshot(req).await.unwrap();
    assert_eq!(
        res.status(),
        StatusCode::NO_CONTENT,
        "trashing {folder_path}"
    );
}

/// `GET /folders/dirs`, optionally with the include-deleted flag.
async fn list_folders(app: &axum::Router, token: &str, query: &str) -> Vec<Value> {
    let req = authed(
        req_empty(Method::GET, &format!("/api/v1/folders/dirs{query}")),
        token,
    );
    let res = app.clone().oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    read_json(res.into_body()).await.as_array().unwrap().clone()
}

fn paths(folders: &[Value]) -> Vec<String> {
    let mut out: Vec<String> = folders
        .iter()
        .map(|f| f["folder_path"].as_str().unwrap().to_string())
        .collect();
    out.sort();
    out
}

// ─── tests ─────────────────────────────────────────────────────────────────

#[tokio::test]
async fn list_is_empty_for_a_fresh_account() {
    let app = build_app().await;
    let token = signup_and_token(&app).await;
    assert!(list_folders(&app, &token, "").await.is_empty());
}

#[tokio::test]
async fn list_returns_declared_folders_with_a_null_deleted_at() {
    let app = build_app().await;
    let token = signup_and_token(&app).await;
    declare_folder(&app, &token, "captures").await;
    declare_folder(&app, &token, "decisions").await;

    let folders = list_folders(&app, &token, "").await;
    assert_eq!(paths(&folders), vec!["captures", "decisions"]);
    for f in &folders {
        assert_eq!(f["deleted_at"], Value::Null);
    }
}

#[tokio::test]
async fn list_excludes_trashed_folders_by_default() {
    let app = build_app().await;
    let token = signup_and_token(&app).await;
    declare_folder(&app, &token, "captures").await;
    declare_folder(&app, &token, "archive").await;
    trash_folder(&app, &token, "archive").await;

    let folders = list_folders(&app, &token, "").await;
    assert_eq!(paths(&folders), vec!["captures"]);
}

#[tokio::test]
async fn include_deleted_flag_reveals_trashed_folders() {
    let app = build_app().await;
    let token = signup_and_token(&app).await;
    declare_folder(&app, &token, "captures").await;
    declare_folder(&app, &token, "archive").await;
    trash_folder(&app, &token, "archive").await;

    // Both spellings the wire contract accepts.
    for query in ["?include_deleted=1", "?include_deleted=true"] {
        let folders = list_folders(&app, &token, query).await;
        assert_eq!(paths(&folders), vec!["archive", "captures"], "for {query}");
        let archived = folders
            .iter()
            .find(|f| f["folder_path"] == json!("archive"))
            .unwrap();
        assert!(
            archived["deleted_at"].is_string(),
            "a trashed folder carries its deleted_at"
        );
    }
}

#[tokio::test]
async fn an_unrecognised_include_deleted_value_means_false() {
    // The flag is `Some("1") | Some("true")`; anything else is false. Pinning it
    // so the parse can't drift into a truthy default.
    let app = build_app().await;
    let token = signup_and_token(&app).await;
    declare_folder(&app, &token, "archive").await;
    trash_folder(&app, &token, "archive").await;

    for query in [
        "?include_deleted=yes",
        "?include_deleted=0",
        "?include_deleted=",
    ] {
        assert!(
            list_folders(&app, &token, query).await.is_empty(),
            "for {query}"
        );
    }
}

#[tokio::test]
async fn folders_are_isolated_between_accounts() {
    let app = build_app().await;
    let mine = signup_and_token(&app).await;
    let theirs = signup_and_token(&app).await;

    declare_folder(&app, &mine, "captures").await;

    assert_eq!(
        paths(&list_folders(&app, &mine, "").await),
        vec!["captures"]
    );
    assert!(
        list_folders(&app, &theirs, "").await.is_empty(),
        "another account sees none of my folders"
    );
    // Nor through the include-deleted path.
    assert!(list_folders(&app, &theirs, "?include_deleted=1")
        .await
        .is_empty());
}

#[tokio::test]
async fn listing_requires_authentication() {
    let app = build_app().await;
    let res = app
        .oneshot(req_empty(Method::GET, "/api/v1/folders/dirs"))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
}

/// The endpoint orders differently depending on the flag: `folder_path` for the
/// default listing, `updated_at DESC` when deleted rows are included. That
/// asymmetry is client-visible and accidental-looking, so pin it — the other
/// tests sort client-side and would not notice it changing.
#[tokio::test]
async fn the_default_listing_is_ordered_by_path() {
    let app = build_app().await;
    let token = signup_and_token(&app).await;
    // Declared out of alphabetical order.
    declare_folder(&app, &token, "zebra").await;
    declare_folder(&app, &token, "alpha").await;
    declare_folder(&app, &token, "mid").await;

    let folders = list_folders(&app, &token, "").await;
    let raw: Vec<&str> = folders
        .iter()
        .map(|f| f["folder_path"].as_str().unwrap())
        .collect();
    assert_eq!(raw, vec!["alpha", "mid", "zebra"], "raw response order");
}

#[tokio::test]
async fn the_include_deleted_listing_is_ordered_by_recency() {
    let app = build_app().await;
    let token = signup_and_token(&app).await;
    // Declared oldest-first; the listing should come back newest-first, which is
    // the opposite of both declaration and alphabetical order.
    declare_folder(&app, &token, "alpha").await;
    declare_folder(&app, &token, "zebra").await;

    let folders = list_folders(&app, &token, "?include_deleted=1").await;
    let raw: Vec<&str> = folders
        .iter()
        .map(|f| f["folder_path"].as_str().unwrap())
        .collect();
    assert_eq!(
        raw,
        vec!["zebra", "alpha"],
        "include-deleted orders by updated_at DESC, not by path"
    );
}

/// The endpoint lists DECLARED folder markers only. A folder that exists purely
/// because a note sits under that path is virtual and must not appear — that
/// distinction is the reason the endpoint exists at all.
#[tokio::test]
async fn only_declared_folders_are_listed_not_ones_derived_from_note_paths() {
    let app = build_app().await;
    let token = signup_and_token(&app).await;

    // A note filed under a path nobody declared.
    let req = authed(
        req_json(
            Method::POST,
            "/api/v1/notes",
            json!({
                "type": "capture",
                "initial_snapshot": {
                    "payload": "c2VlZA==", "nonce": "",
                    "associated_data": "", "op_count": 0
                },
                "initial_ops": []
            }),
        ),
        &token,
    );
    let res = app.clone().oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::CREATED);
    let note_id = read_json(res.into_body()).await["note_id"]
        .as_str()
        .unwrap()
        .to_string();
    let req = authed(
        req_json(
            Method::PATCH,
            &format!("/api/v1/notes/{note_id}/metadata"),
            json!({ "path": "undeclared/deep" }),
        ),
        &token,
    );
    assert_eq!(
        app.clone().oneshot(req).await.unwrap().status(),
        StatusCode::OK
    );

    assert!(
        list_folders(&app, &token, "").await.is_empty(),
        "a path used by a note does not become a declared folder"
    );
}
