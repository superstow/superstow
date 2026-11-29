//! Integration tests for the notes slice (6.5.D).
//!
//! Each test builds a fresh in-memory db + router and drives it via
//! `tower::ServiceExt::oneshot`. No TCP socket is opened.

mod common;

use axum::http::{Method, StatusCode};
use common::*;
use serde_json::{json, Value};
use tower::ServiceExt;

// ─── tests ─────────────────────────────────────────────────────────────────

#[tokio::test]
async fn create_note_returns_201_and_metadata() {
    let app = test_app().await;
    let token = signup_with_door(&app).await.session;
    let meta = create_note(&app, &token).await;

    assert!(meta["note_id"].as_str().unwrap().starts_with("note_"));
    assert!(meta.get("type").is_none(), "notes carry no type");
    // No readable metadata on the wire at all, not even an empty path.
    assert!(meta.get("path").is_none());
    assert!(meta.get("frontmatter").is_none());
    assert_eq!(meta["meta"], Value::Null);
    assert_eq!(meta["meta_version"], json!(0));
    assert_eq!(meta["access"], json!("private"));
    assert_eq!(meta["deleted_at"], Value::Null);
}

#[tokio::test]
async fn create_note_rejects_empty_ciphertext() {
    let app = test_app().await;
    let token = signup_with_door(&app).await.session;
    let req = request(
        Method::POST,
        "/api/v1/notes",
        Auth::Session(&token),
        Some(json!({
            "type": "capture",
            "initial_snapshot": {
                "payload": "",
                "nonce": "",
                "associated_data": "",
                "op_count": 0
            },
            "initial_ops": []
        })),
    );
    let res = app.oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
}

/// Storage is counted with SQLite's `length()`, which counts characters and
/// stops at the first NUL. A sealed body is base64, so a body that is not is
/// refused on create and on save, and the count is always its size in bytes.
#[tokio::test]
async fn a_body_that_is_not_an_encoded_envelope_is_refused() {
    let app = test_app().await;
    let token = signup_with_door(&app).await.session;
    let unencoded = [format!("\0{}", "A".repeat(4096)), "\u{e9}".repeat(10)];
    for payload in &unencoded {
        let req = request(
            Method::POST,
            "/api/v1/notes",
            Auth::Session(&token),
            Some(json!({
                "initial_snapshot": {
                    "payload": payload, "nonce": "", "associated_data": "", "op_count": 0
                },
                "initial_ops": []
            })),
        );
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST, "create {payload:.8}");
    }

    let note = create_note(&app, &token).await;
    let note_id = note["note_id"].as_str().unwrap();
    let head = read_json(
        app.clone()
            .oneshot(request(
                Method::GET,
                &format!("/api/v1/notes/{note_id}"),
                Auth::Session(&token),
                None,
            ))
            .await
            .unwrap()
            .into_body(),
    )
    .await;
    for payload in &unencoded {
        let req = request(
            Method::PATCH,
            &format!("/api/v1/notes/{note_id}"),
            Auth::Session(&token),
            Some(json!({
                "previous_snapshot_id": head["snapshot_id"],
                "snapshot": {
                    "snapshot_id": "snap_unenc01",
                    "payload": payload, "nonce": "", "associated_data": "", "op_count": 1
                },
                "ops": []
            })),
        );
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST, "save {payload:.8}");
    }
}

/// A note with no body yet — what a fresh empty note is before its first
/// save. It is NOT the same as a seal that produced nothing, which the test
/// above still rejects.
///
/// This is the case the client was actually sending as `ciphertext: ""`, so it
/// failed against the real server while passing against the dev mock. The mock
/// now enforces the same rule, but this asserts it through the real stack.
#[tokio::test]
async fn create_note_accepts_a_placeholder_with_no_ciphertext() {
    let app = test_app().await;
    let token = signup_with_door(&app).await.session;
    let req = request(
        Method::POST,
        "/api/v1/notes",
        Auth::Session(&token),
        Some(json!({
            "type": "capture",
            "initial_snapshot": {
                "nonce": "",
                "associated_data": "",
                "op_count": 0
            },
            "initial_ops": []
        })),
    );
    let res = app.oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::CREATED);
}

#[tokio::test]
async fn list_notes_excludes_deleted_by_default() {
    let app = test_app().await;
    let token = signup_with_door(&app).await.session;

    let meta = create_note(&app, &token).await;
    let note_id = meta["note_id"].as_str().unwrap().to_string();

    // Trash it, naming the version the create returned.
    let del_req = request(
        Method::POST,
        "/api/v1/notes/batch",
        Auth::Session(&token),
        Some(json!({ "notes": [{
                "note_id": note_id,
                "expected_version": meta["meta_version"],
                "trashed": true
            }] })),
    );
    let res = app.clone().oneshot(del_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    // Default list must be empty.
    let list_req = request(
        Method::GET,
        "/api/v1/account/notes",
        Auth::Session(&token),
        None,
    );
    let res = app.clone().oneshot(list_req).await.unwrap();
    let body = read_json(res.into_body()).await;
    assert_eq!(body.as_array().unwrap().len(), 0);

    // include_deleted=1 shows it.
    let list_req2 = request(
        Method::GET,
        "/api/v1/account/notes?include_deleted=1",
        Auth::Session(&token),
        None,
    );
    let res2 = app.clone().oneshot(list_req2).await.unwrap();
    let body2 = read_json(res2.into_body()).await;
    assert_eq!(body2.as_array().unwrap().len(), 1);
    assert!(body2[0]["deleted_at"].as_str().is_some());
}

#[tokio::test]
async fn get_snapshot_returns_latest() {
    let app = test_app().await;
    let token = signup_with_door(&app).await.session;
    let meta = create_note(&app, &token).await;
    let note_id = meta["note_id"].as_str().unwrap();

    let req = request(
        Method::GET,
        &format!("/api/v1/notes/{note_id}"),
        Auth::Session(&token),
        None,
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
    let app = test_app().await;
    let token_a = signup_with_door(&app).await.session;
    let token_b = signup_with_door(&app).await.session;
    let meta = create_note(&app, &token_a).await;
    let note_id = meta["note_id"].as_str().unwrap();

    let req = request(
        Method::GET,
        &format!("/api/v1/notes/{note_id}"),
        Auth::Session(&token_b),
        None,
    );
    let res = app.oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn patch_note_updates_snapshot() {
    let app = test_app().await;
    let token = signup_with_door(&app).await.session;
    let meta = create_note(&app, &token).await;
    let note_id = meta["note_id"].as_str().unwrap();

    // Get current snapshot_id.
    let snap_req = request(
        Method::GET,
        &format!("/api/v1/notes/{note_id}"),
        Auth::Session(&token),
        None,
    );
    let snap = read_json(app.clone().oneshot(snap_req).await.unwrap().into_body()).await;
    let prev_snap_id = snap["snapshot_id"].as_str().unwrap().to_string();

    let patch_req = request(
        Method::PATCH,
        &format!("/api/v1/notes/{note_id}"),
        Auth::Session(&token),
        Some(json!({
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
        })),
    );
    let res = app.clone().oneshot(patch_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let new_snap = read_json(res.into_body()).await;
    assert_eq!(new_snap["snapshot_id"], json!("snap_new001"));
    assert_eq!(new_snap["op_count"], json!(2));

    // Head snapshot is now the new one.
    let snap2 = read_json(
        app.clone()
            .oneshot(request(
                Method::GET,
                &format!("/api/v1/notes/{note_id}"),
                Auth::Session(&token),
                None,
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
    let app = test_app().await;
    let token = signup_with_door(&app).await.session;
    let meta = create_note(&app, &token).await;
    let note_id = meta["note_id"].as_str().unwrap();

    let patch_req = request(
        Method::PATCH,
        &format!("/api/v1/notes/{note_id}"),
        Auth::Session(&token),
        Some(json!({
            "previous_snapshot_id": "snap_stale_id",
            "snapshot": {
                "snapshot_id": "snap_new002",
                "payload": "dXBkYXRlZA==",
                "nonce": "",
                "associated_data": "",
                "op_count": 1
            },
            "ops": []
        })),
    );
    let res = app.oneshot(patch_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::CONFLICT);
    let body = read_json(res.into_body()).await;
    assert_eq!(body["code"], json!("conflict"));
}

#[tokio::test]
async fn list_ops_returns_ops_since_timestamp() {
    let app = test_app().await;
    let token = signup_with_door(&app).await.session;
    let meta = create_note(&app, &token).await;
    let note_id = meta["note_id"].as_str().unwrap();

    // Get snapshot id for the patch.
    let snap = read_json(
        app.clone()
            .oneshot(request(
                Method::GET,
                &format!("/api/v1/notes/{note_id}"),
                Auth::Session(&token),
                None,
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
        .oneshot(request(
            Method::PATCH,
            &format!("/api/v1/notes/{note_id}"),
            Auth::Session(&token),
            Some(json!({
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
            })),
        ))
        .await
        .unwrap();

    // since= snapshot creation time → returns the new op.
    let ops_req = request(
        Method::GET,
        &format!("/api/v1/notes/{note_id}/ops?since={snap_ts}"),
        Auth::Session(&token),
        None,
    );
    let res = app.clone().oneshot(ops_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let ops = read_json(res.into_body()).await;
    // At least one op newer than the initial snapshot creation timestamp.
    assert!(!ops.as_array().unwrap().is_empty());
    assert_eq!(ops[0]["kind"], json!("paragraph.insert"));
}

#[tokio::test]
async fn permanent_purge_removes_note() {
    let app = test_app().await;
    let token = signup_with_door(&app).await.session;
    let meta = create_note(&app, &token).await;
    let note_id = meta["note_id"].as_str().unwrap();

    let purge = app
        .clone()
        .oneshot(request(
            Method::POST,
            "/api/v1/notes/batch",
            Auth::Session(&token),
            Some(json!({ "notes": [{
                    "note_id": note_id,
                    "expected_version": meta["meta_version"],
                    "purge": true
                }] })),
        ))
        .await
        .unwrap();
    assert_eq!(purge.status(), StatusCode::OK);

    // Snapshot is gone.
    let snap = app
        .clone()
        .oneshot(request(
            Method::GET,
            &format!("/api/v1/notes/{note_id}"),
            Auth::Session(&token),
            None,
        ))
        .await
        .unwrap();
    assert_eq!(snap.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn notes_are_isolated_between_accounts() {
    let app = test_app().await;
    let token_a = signup_with_door(&app).await.session;
    let token_b = signup_with_door(&app).await.session;
    let meta = create_note(&app, &token_a).await;
    let note_id = meta["note_id"].as_str().unwrap();

    // Account B cannot list A's notes.
    let list_req = request(
        Method::GET,
        "/api/v1/account/notes",
        Auth::Session(&token_b),
        None,
    );
    let res = app.clone().oneshot(list_req).await.unwrap();
    let list = read_json(res.into_body()).await;
    assert_eq!(list.as_array().unwrap().len(), 0);

    // Account B cannot patch A's note.
    let snap = read_json(
        app.clone()
            .oneshot(request(
                Method::GET,
                &format!("/api/v1/notes/{note_id}"),
                Auth::Session(&token_a),
                None,
            ))
            .await
            .unwrap()
            .into_body(),
    )
    .await;
    let prev = snap["snapshot_id"].as_str().unwrap();
    let patch_req = request(
        Method::PATCH,
        &format!("/api/v1/notes/{note_id}"),
        Auth::Session(&token_b),
        Some(json!({
            "previous_snapshot_id": prev,
            "snapshot": {
                "snapshot_id": "snap_steal",
                "payload": "dXBk",
                "nonce": "",
                "associated_data": "",
                "op_count": 0
            },
            "ops": []
        })),
    );
    let res = app.oneshot(patch_req).await.unwrap();
    assert_eq!(res.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn unauthenticated_request_returns_401() {
    let app = test_app().await;
    let res = app
        .oneshot(request(
            Method::GET,
            "/api/v1/account/notes",
            Auth::None,
            None,
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
}

// ─── several heads at once ─────────────────────────────────────────────────

#[tokio::test]
async fn heads_returns_this_accounts_notes_and_skips_the_rest() {
    let app = test_app().await;
    let token_a = signup_with_door(&app).await.session;
    let token_b = signup_with_door(&app).await.session;
    let first = create_note(&app, &token_a).await;
    let second = create_note(&app, &token_a).await;
    let others = create_note(&app, &token_b).await;
    let (first, second, others) = (
        first["note_id"].as_str().unwrap(),
        second["note_id"].as_str().unwrap(),
        others["note_id"].as_str().unwrap(),
    );

    let req = request(
        Method::POST,
        "/api/v1/notes/heads",
        Auth::Session(&token_a),
        Some(json!({ "note_ids": [first, others, "note_missing", second, first] })),
    );
    let res = app.oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let heads = read_json(res.into_body()).await;
    let ids: Vec<&str> = heads
        .as_array()
        .unwrap()
        .iter()
        .map(|h| h["note_id"].as_str().unwrap())
        .collect();
    // Another account's note and a missing one are left out; a repeat is
    // answered once.
    assert_eq!(ids, vec![first, second]);
    assert!(heads[0]["snapshot_id"]
        .as_str()
        .unwrap()
        .starts_with("snap_"));
}

#[tokio::test]
async fn heads_refuses_more_than_the_limit() {
    let app = test_app().await;
    let token = signup_with_door(&app).await.session;
    let ids: Vec<String> = (0..=superstow_server::routes::notes::MAX_HEADS_PER_REQUEST)
        .map(|i| format!("note_{i:020}"))
        .collect();
    let req = request(
        Method::POST,
        "/api/v1/notes/heads",
        Auth::Session(&token),
        Some(json!({ "note_ids": ids })),
    );
    let res = app.oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn heads_needs_a_session() {
    let app = test_app().await;
    let req = request(
        Method::POST,
        "/api/v1/notes/heads",
        Auth::None,
        Some(json!({ "note_ids": [] })),
    );
    let res = app.oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
}

/// A large note fits through the notes routes up to what the engine stores:
/// an 8 MB sealed body. The route used to keep axum's 2 MB default request
/// limit, so a note from about 1.5 MB of markdown failed to save at all.
#[tokio::test]
async fn a_large_note_can_be_created_and_saved() {
    let app = test_app().await;
    let token = signup_with_door(&app).await.session;
    let big = "A".repeat(6 * 1024 * 1024);
    let req = request(
        Method::POST,
        "/api/v1/notes",
        Auth::Session(&token),
        Some(json!({
            "initial_snapshot": {
                "payload": big, "nonce": "", "associated_data": "", "op_count": 0
            },
            "initial_ops": []
        })),
    );
    let res = app.clone().oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::CREATED);
    let note = read_json(res.into_body()).await;
    let note_id = note["note_id"].as_str().unwrap();
    let head = read_json(
        app.clone()
            .oneshot(request(
                Method::GET,
                &format!("/api/v1/notes/{note_id}"),
                Auth::Session(&token),
                None,
            ))
            .await
            .unwrap()
            .into_body(),
    )
    .await;

    // A save sends the whole new body and the ops that produced it, which for
    // a large paste are about as big again.
    let req = request(
        Method::PATCH,
        &format!("/api/v1/notes/{note_id}"),
        Auth::Session(&token),
        Some(json!({
            "previous_snapshot_id": head["snapshot_id"],
            "snapshot": {
                "snapshot_id": "snap_big0001",
                "payload": big, "nonce": "", "associated_data": "", "op_count": 1
            },
            "ops": [{
                "kind": "paragraph.replace",
                "payload_ciphertext": big,
                "nonce": "",
                "associated_data": ""
            }]
        })),
    );
    let res = app.clone().oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
}

/// A request far past what one note can hold is refused for its size before
/// it is read, with a 413 the app can name.
#[tokio::test]
async fn a_note_request_over_the_limit_is_refused_for_its_size() {
    let app = test_app().await;
    let token = signup_with_door(&app).await.session;
    let req = request(
        Method::POST,
        "/api/v1/notes",
        Auth::Session(&token),
        Some(json!({
            "initial_snapshot": {
                "payload": "A".repeat(20 * 1024 * 1024),
                "nonce": "", "associated_data": "", "op_count": 0
            },
            "initial_ops": []
        })),
    );
    let res = app.clone().oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::PAYLOAD_TOO_LARGE);
}
