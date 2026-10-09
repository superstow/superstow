//! Integration tests for the notes slice (6.5.D).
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

/// Sign up and return the bearer token.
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

/// Create a note and return the NoteMetadata JSON.
async fn create_note(app: &axum::Router, token: &str) -> Value {
    let req = authed(
        req_json(
            Method::POST,
            "/api/v1/notes",
            json!({
                "type": "capture",
                "initial_snapshot": {
                    "payload": "c2VlZA==",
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
    read_json(res.into_body()).await
}

// ─── tests ─────────────────────────────────────────────────────────────────

#[tokio::test]
async fn create_note_returns_201_and_metadata() {
    let app = build_app().await;
    let token = signup_and_token(&app).await;
    let meta = create_note(&app, &token).await;

    assert!(meta["note_id"].as_str().unwrap().starts_with("note_"));
    assert_eq!(meta["type"], json!("capture"));
    assert_eq!(meta["path"], Value::Null);
    assert_eq!(meta["frontmatter"], json!({}));
    assert_eq!(meta["structure"], Value::Null);
    assert_eq!(meta["deleted_at"], Value::Null);
}

#[tokio::test]
async fn create_note_rejects_empty_ciphertext() {
    let app = build_app().await;
    let token = signup_and_token(&app).await;
    let req = authed(
        req_json(
            Method::POST,
            "/api/v1/notes",
            json!({
                "type": "capture",
                "initial_snapshot": {
                    "payload": "",
                    "nonce": "",
                    "associated_data": "",
                    "op_count": 0
                },
                "initial_ops": []
            }),
        ),
        &token,
    );
    let res = app.oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
}

/// A note with no body yet — what a fresh composer creates before its first
/// save. It is NOT the same as a seal that produced nothing, which the test
/// above still rejects.
///
/// This is the case the client was actually sending as `ciphertext: ""`, so it
/// failed against the real server while passing against the dev mock. The mock
/// now enforces the same rule, but this asserts it through the real stack.
#[tokio::test]
async fn create_note_accepts_a_placeholder_with_no_ciphertext() {
    let app = build_app().await;
    let token = signup_and_token(&app).await;
    let req = authed(
        req_json(
            Method::POST,
            "/api/v1/notes",
            json!({
                "type": "capture",
                "initial_snapshot": {
                    "nonce": "",
                    "associated_data": "",
                    "op_count": 0
                },
                "initial_ops": []
            }),
        ),
        &token,
    );
    let res = app.oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::CREATED);
}

#[tokio::test]
async fn list_notes_excludes_deleted_by_default() {
    let app = build_app().await;
    let token = signup_and_token(&app).await;

    let meta = create_note(&app, &token).await;
    let note_id = meta["note_id"].as_str().unwrap().to_string();

    // Soft-delete it.
    let del_req = authed(
        req_empty(Method::DELETE, &format!("/api/v1/notes/{note_id}")),
        &token,
    );
    let res = app.clone().oneshot(del_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::NO_CONTENT);

    // Default list must be empty.
    let list_req = authed(req_empty(Method::GET, "/api/v1/account/notes"), &token);
    let res = app.clone().oneshot(list_req).await.unwrap();
    let body = read_json(res.into_body()).await;
    assert_eq!(body.as_array().unwrap().len(), 0);

    // include_deleted=1 shows it.
    let list_req2 = authed(
        req_empty(Method::GET, "/api/v1/account/notes?include_deleted=1"),
        &token,
    );
    let res2 = app.clone().oneshot(list_req2).await.unwrap();
    let body2 = read_json(res2.into_body()).await;
    assert_eq!(body2.as_array().unwrap().len(), 1);
    assert!(body2[0]["deleted_at"].as_str().is_some());
}

#[tokio::test]
async fn get_snapshot_returns_latest() {
    let app = build_app().await;
    let token = signup_and_token(&app).await;
    let meta = create_note(&app, &token).await;
    let note_id = meta["note_id"].as_str().unwrap();

    let req = authed(
        req_empty(Method::GET, &format!("/api/v1/notes/{note_id}")),
        &token,
    );
    let res = app.oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let snap = read_json(res.into_body()).await;
    assert_eq!(snap["note_id"], json!(note_id));
    assert!(snap["snapshot_id"].as_str().unwrap().starts_with("snap_"));
    assert_eq!(snap["op_count"], json!(0));
}

#[tokio::test]
async fn get_snapshot_404_for_other_account() {
    let app = build_app().await;
    let token_a = signup_and_token(&app).await;
    let token_b = signup_and_token(&app).await;
    let meta = create_note(&app, &token_a).await;
    let note_id = meta["note_id"].as_str().unwrap();

    let req = authed(
        req_empty(Method::GET, &format!("/api/v1/notes/{note_id}")),
        &token_b,
    );
    let res = app.oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn patch_note_updates_snapshot() {
    let app = build_app().await;
    let token = signup_and_token(&app).await;
    let meta = create_note(&app, &token).await;
    let note_id = meta["note_id"].as_str().unwrap();

    // Get current snapshot_id.
    let snap_req = authed(
        req_empty(Method::GET, &format!("/api/v1/notes/{note_id}")),
        &token,
    );
    let snap = read_json(app.clone().oneshot(snap_req).await.unwrap().into_body()).await;
    let prev_snap_id = snap["snapshot_id"].as_str().unwrap().to_string();

    let patch_req = authed(
        req_json(
            Method::PATCH,
            &format!("/api/v1/notes/{note_id}"),
            json!({
                "previous_snapshot_id": prev_snap_id,
                "snapshot": {
                    "snapshot_id": "snap_new001",
                    "payload": "dXBkYXRlZA==",
                    "nonce": "",
                    "associated_data": "",
                    "op_count": 2
                },
                "ops": [
                    {
                        "kind": "paragraph.replace",
                        "payload_ciphertext": "b3AxCg==",
                        "nonce": "",
                        "associated_data": ""
                    }
                ]
            }),
        ),
        &token,
    );
    let res = app.clone().oneshot(patch_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let new_snap = read_json(res.into_body()).await;
    assert_eq!(new_snap["snapshot_id"], json!("snap_new001"));
    assert_eq!(new_snap["op_count"], json!(2));

    // Head snapshot is now the new one.
    let snap2 = read_json(
        app.clone()
            .oneshot(authed(
                req_empty(Method::GET, &format!("/api/v1/notes/{note_id}")),
                &token,
            ))
            .await
            .unwrap()
            .into_body(),
    )
    .await;
    assert_eq!(snap2["snapshot_id"], json!("snap_new001"));
}

#[tokio::test]
async fn patch_note_conflict_returns_409() {
    let app = build_app().await;
    let token = signup_and_token(&app).await;
    let meta = create_note(&app, &token).await;
    let note_id = meta["note_id"].as_str().unwrap();

    let patch_req = authed(
        req_json(
            Method::PATCH,
            &format!("/api/v1/notes/{note_id}"),
            json!({
                "previous_snapshot_id": "snap_stale_id",
                "snapshot": {
                    "snapshot_id": "snap_new002",
                    "payload": "dXBkYXRlZA==",
                    "nonce": "",
                    "associated_data": "",
                    "op_count": 1
                },
                "ops": []
            }),
        ),
        &token,
    );
    let res = app.oneshot(patch_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::CONFLICT);
    let body = read_json(res.into_body()).await;
    assert_eq!(body["code"], json!("conflict"));
}

#[tokio::test]
async fn patch_metadata_updates_path_and_frontmatter() {
    let app = build_app().await;
    let token = signup_and_token(&app).await;
    let meta = create_note(&app, &token).await;
    let note_id = meta["note_id"].as_str().unwrap();

    let req = authed(
        req_json(
            Method::PATCH,
            &format!("/api/v1/notes/{note_id}/metadata"),
            json!({
                "path": "decisions/2026-05-23",
                "frontmatter": { "status": "accepted" }
            }),
        ),
        &token,
    );
    let res = app.oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let updated = read_json(res.into_body()).await;
    assert_eq!(updated["path"], json!("decisions/2026-05-23"));
    assert_eq!(updated["frontmatter"]["status"], json!("accepted"));
}

#[tokio::test]
async fn patch_metadata_emits_note_updated_event() {
    let db = test_pool().await;
    let state = AppState::for_tests(db);
    let app = build_router(state.clone());

    // Inline signup so we capture both the token and the account id (the event
    // bus is keyed by account).
    let signup_res = app
        .clone()
        .oneshot(req_json(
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
        ))
        .await
        .unwrap();
    let signup = read_json(signup_res.into_body()).await;
    let token = signup["bearer_token"].as_str().unwrap().to_string();
    let account_id = signup["account"]["account_id"]
        .as_str()
        .unwrap()
        .to_string();
    add_door(&app, &token).await;

    let meta = create_note(&app, &token).await;
    let note_id = meta["note_id"].as_str().unwrap().to_string();

    // Subscribe before the write so we observe the broadcast.
    let mut rx = state.event_bus.subscribe(&account_id);

    let res = app
        .clone()
        .oneshot(authed(
            req_json(
                Method::PATCH,
                &format!("/api/v1/notes/{note_id}/metadata"),
                json!({ "frontmatter": { "status": "accepted" } }),
            ),
            &token,
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    let payload = tokio::time::timeout(std::time::Duration::from_secs(1), rx.recv())
        .await
        .expect("timed out waiting for note.updated")
        .expect("event bus closed");
    let v: Value = serde_json::from_str(&payload).unwrap();
    assert_eq!(v["type"], json!("note.updated"));
    assert_eq!(v["note_id"], json!(note_id));
    // Metadata writes carry no snapshot_id; origin is null (no x-client-id sent).
    assert!(v.get("snapshot_id").is_none());
    assert!(v["origin"].is_null());
}

#[tokio::test]
async fn patch_metadata_clears_path_with_null() {
    let app = build_app().await;
    let token = signup_and_token(&app).await;

    // Set a path first.
    let meta = create_note(&app, &token).await;
    let note_id = meta["note_id"].as_str().unwrap();
    app.clone()
        .oneshot(authed(
            req_json(
                Method::PATCH,
                &format!("/api/v1/notes/{note_id}/metadata"),
                json!({ "path": "captures/foo" }),
            ),
            &token,
        ))
        .await
        .unwrap();

    // Now clear it.
    let res = app
        .clone()
        .oneshot(authed(
            req_json(
                Method::PATCH,
                &format!("/api/v1/notes/{note_id}/metadata"),
                json!({ "path": null }),
            ),
            &token,
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let updated = read_json(res.into_body()).await;
    assert_eq!(updated["path"], Value::Null);
}

#[tokio::test]
async fn patch_metadata_rejects_path_with_dotdot() {
    let app = build_app().await;
    let token = signup_and_token(&app).await;
    let meta = create_note(&app, &token).await;
    let note_id = meta["note_id"].as_str().unwrap();

    let req = authed(
        req_json(
            Method::PATCH,
            &format!("/api/v1/notes/{note_id}/metadata"),
            json!({ "path": "foo/../bar" }),
        ),
        &token,
    );
    let res = app.oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn patch_metadata_rejects_deep_frontmatter_object() {
    let app = build_app().await;
    let token = signup_and_token(&app).await;
    let meta = create_note(&app, &token).await;
    let note_id = meta["note_id"].as_str().unwrap();

    let req = authed(
        req_json(
            Method::PATCH,
            &format!("/api/v1/notes/{note_id}/metadata"),
            json!({ "frontmatter": { "nested": { "deep": true } } }),
        ),
        &token,
    );
    let res = app.oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn embeddings_status_returns_zeros() {
    let app = build_app().await;
    let token = signup_and_token(&app).await;

    let res = app
        .oneshot(authed(
            req_empty(Method::GET, "/api/v1/account/embeddings/status"),
            &token,
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let body = read_json(res.into_body()).await;
    assert_eq!(body["pending"], 0);
    assert_eq!(body["indexed"], 0);
}

#[tokio::test]
async fn list_ops_returns_ops_since_timestamp() {
    let app = build_app().await;
    let token = signup_and_token(&app).await;
    let meta = create_note(&app, &token).await;
    let note_id = meta["note_id"].as_str().unwrap();

    // Get snapshot id for the patch.
    let snap = read_json(
        app.clone()
            .oneshot(authed(
                req_empty(Method::GET, &format!("/api/v1/notes/{note_id}")),
                &token,
            ))
            .await
            .unwrap()
            .into_body(),
    )
    .await;
    let prev = snap["snapshot_id"].as_str().unwrap();
    let snap_ts = snap["created_at"].as_str().unwrap().to_string();

    // Patch adds one op.
    app.clone()
        .oneshot(authed(
            req_json(
                Method::PATCH,
                &format!("/api/v1/notes/{note_id}"),
                json!({
                    "previous_snapshot_id": prev,
                    "snapshot": {
                        "snapshot_id": "snap_ops001",
                        "payload": "dXBk",
                        "nonce": "",
                        "associated_data": "",
                        "op_count": 1
                    },
                    "ops": [{
                        "kind": "paragraph.insert",
                        "payload_ciphertext": "cGF5bG9hZA==",
                        "nonce": "",
                        "associated_data": ""
                    }]
                }),
            ),
            &token,
        ))
        .await
        .unwrap();

    // since= snapshot creation time → returns the new op.
    let ops_req = authed(
        req_empty(
            Method::GET,
            &format!("/api/v1/notes/{note_id}/ops?since={snap_ts}"),
        ),
        &token,
    );
    let res = app.clone().oneshot(ops_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let ops = read_json(res.into_body()).await;
    // At least one op newer than the initial snapshot creation timestamp.
    assert!(!ops.as_array().unwrap().is_empty());
    assert_eq!(ops[0]["kind"], json!("paragraph.insert"));
}

#[tokio::test]
async fn delete_soft_and_restore() {
    let app = build_app().await;
    let token = signup_and_token(&app).await;
    let meta = create_note(&app, &token).await;
    let note_id = meta["note_id"].as_str().unwrap();

    // Soft-delete.
    let del = app
        .clone()
        .oneshot(authed(
            req_empty(Method::DELETE, &format!("/api/v1/notes/{note_id}")),
            &token,
        ))
        .await
        .unwrap();
    assert_eq!(del.status(), StatusCode::NO_CONTENT);

    // Restore.
    let restore = app
        .clone()
        .oneshot(authed(
            req_empty(Method::POST, &format!("/api/v1/notes/{note_id}/restore")),
            &token,
        ))
        .await
        .unwrap();
    assert_eq!(restore.status(), StatusCode::OK);
    let restored = read_json(restore.into_body()).await;
    assert_eq!(restored["deleted_at"], Value::Null);
}

#[tokio::test]
async fn permanent_purge_removes_note() {
    let app = build_app().await;
    let token = signup_and_token(&app).await;
    let meta = create_note(&app, &token).await;
    let note_id = meta["note_id"].as_str().unwrap();

    let purge = app
        .clone()
        .oneshot(authed(
            req_empty(
                Method::DELETE,
                &format!("/api/v1/notes/{note_id}/permanent"),
            ),
            &token,
        ))
        .await
        .unwrap();
    assert_eq!(purge.status(), StatusCode::NO_CONTENT);

    // Snapshot is gone.
    let snap = app
        .clone()
        .oneshot(authed(
            req_empty(Method::GET, &format!("/api/v1/notes/{note_id}")),
            &token,
        ))
        .await
        .unwrap();
    assert_eq!(snap.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn notes_are_isolated_between_accounts() {
    let app = build_app().await;
    let token_a = signup_and_token(&app).await;
    let token_b = signup_and_token(&app).await;
    let meta = create_note(&app, &token_a).await;
    let note_id = meta["note_id"].as_str().unwrap();

    // Account B cannot list A's notes.
    let list_req = authed(req_empty(Method::GET, "/api/v1/account/notes"), &token_b);
    let res = app.clone().oneshot(list_req).await.unwrap();
    let list = read_json(res.into_body()).await;
    assert_eq!(list.as_array().unwrap().len(), 0);

    // Account B cannot patch A's note.
    let snap = read_json(
        app.clone()
            .oneshot(authed(
                req_empty(Method::GET, &format!("/api/v1/notes/{note_id}")),
                &token_a,
            ))
            .await
            .unwrap()
            .into_body(),
    )
    .await;
    let prev = snap["snapshot_id"].as_str().unwrap();
    let patch_req = authed(
        req_json(
            Method::PATCH,
            &format!("/api/v1/notes/{note_id}"),
            json!({
                "previous_snapshot_id": prev,
                "snapshot": {
                    "snapshot_id": "snap_steal",
                    "payload": "dXBk",
                    "nonce": "",
                    "associated_data": "",
                    "op_count": 0
                },
                "ops": []
            }),
        ),
        &token_b,
    );
    let res = app.oneshot(patch_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::NOT_FOUND);
}

// ─── search tests ──────────────────────────────────────────────────────────

#[tokio::test]
async fn search_empty_query_returns_empty() {
    let app = build_app().await;
    let token = signup_and_token(&app).await;
    let req = authed(
        req_empty(Method::GET, "/api/v1/account/notes/search?q="),
        &token,
    );
    let res = app.oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let body = read_json(res.into_body()).await;
    assert_eq!(body.as_array().unwrap().len(), 0);
}

#[tokio::test]
async fn search_matches_path() {
    let app = build_app().await;
    let token = signup_and_token(&app).await;

    // Create a note with a distinct path.
    let note_id = {
        let req = authed(
            req_json(
                Method::POST,
                "/api/v1/notes",
                json!({
                    "type": "capture",
                    "initial_snapshot": {"payload": "aGVsbG8=", "nonce": "", "associated_data": "", "op_count": 0},
                    "initial_ops": []
                }),
            ),
            &token,
        );
        let res = app.clone().oneshot(req).await.unwrap();
        let body = read_json(res.into_body()).await;
        body["note_id"].as_str().unwrap().to_string()
    };
    // Give it a searchable path.
    let patch_req = authed(
        req_json(
            Method::PATCH,
            &format!("/api/v1/notes/{note_id}/metadata"),
            json!({"path": "captures/searchable-term"}),
        ),
        &token,
    );
    let res = app.clone().oneshot(patch_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    // Search for a token in the path.
    let search_req = authed(
        req_empty(Method::GET, "/api/v1/account/notes/search?q=searchable"),
        &token,
    );
    let res = app.clone().oneshot(search_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let body = read_json(res.into_body()).await;
    let results = body.as_array().unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0]["note_id"].as_str().unwrap(), note_id);
}

#[tokio::test]
async fn search_isolated_between_accounts() {
    let app = build_app().await;
    let token_a = signup_and_token(&app).await;
    let token_b = signup_and_token(&app).await;

    // Account A creates a note with path "a-only/secret-term".
    let note_req = authed(
        req_json(
            Method::POST,
            "/api/v1/notes",
            json!({
                "type": "capture",
                "initial_snapshot": {"payload": "aGVsbG8=", "nonce": "", "associated_data": "", "op_count": 0},
                "initial_ops": []
            }),
        ),
        &token_a,
    );
    let res = app.clone().oneshot(note_req).await.unwrap();
    let note_body = read_json(res.into_body()).await;
    let note_id = note_body["note_id"].as_str().unwrap().to_string();
    let patch_req = authed(
        req_json(
            Method::PATCH,
            &format!("/api/v1/notes/{note_id}/metadata"),
            json!({"path": "a-only/secret-term"}),
        ),
        &token_a,
    );
    app.clone().oneshot(patch_req).await.unwrap();

    // Account B searching for "secret-term" must get zero results.
    let search_req = authed(
        req_empty(Method::GET, "/api/v1/account/notes/search?q=secret-term"),
        &token_b,
    );
    let res = app.oneshot(search_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let body = read_json(res.into_body()).await;
    assert_eq!(body.as_array().unwrap().len(), 0);
}

#[tokio::test]
async fn search_deleted_notes_excluded() {
    let app = build_app().await;
    let token = signup_and_token(&app).await;

    let note_req = authed(
        req_json(
            Method::POST,
            "/api/v1/notes",
            json!({
                "type": "capture",
                "initial_snapshot": {"payload": "aGVsbG8=", "nonce": "", "associated_data": "", "op_count": 0},
                "initial_ops": []
            }),
        ),
        &token,
    );
    let res = app.clone().oneshot(note_req).await.unwrap();
    let note_body = read_json(res.into_body()).await;
    let note_id = note_body["note_id"].as_str().unwrap().to_string();

    // Set a path, then soft-delete the note.
    let patch_req = authed(
        req_json(
            Method::PATCH,
            &format!("/api/v1/notes/{note_id}/metadata"),
            json!({"path": "trash/gone-term"}),
        ),
        &token,
    );
    app.clone().oneshot(patch_req).await.unwrap();
    let del_req = authed(
        req_empty(Method::DELETE, &format!("/api/v1/notes/{note_id}")),
        &token,
    );
    app.clone().oneshot(del_req).await.unwrap();

    let search_req = authed(
        req_empty(Method::GET, "/api/v1/account/notes/search?q=gone-term"),
        &token,
    );
    let res = app.oneshot(search_req).await.unwrap();
    let body = read_json(res.into_body()).await;
    assert_eq!(body.as_array().unwrap().len(), 0);
}

#[tokio::test]
async fn unauthenticated_request_returns_401() {
    let app = build_app().await;
    let res = app
        .oneshot(req_empty(Method::GET, "/api/v1/account/notes"))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
}
