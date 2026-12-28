//! Integration tests for the notes.
//!
//! Each test builds a fresh in-memory db + router and drives it via
//! `tower::ServiceExt::oneshot`. No TCP socket is opened.

mod common;

use axum::http::{Method, StatusCode};
use common::*;
use serde_json::{json, Value};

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
    let (status, _) = send(
        &app,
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
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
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
        let (status, _) = send(
            &app,
            Method::POST,
            "/api/v1/notes",
            Auth::Session(&token),
            Some(json!({
                "initial_snapshot": {
                    "payload": payload, "nonce": "", "associated_data": "", "op_count": 0
                },
                "initial_ops": []
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "create {payload:.8}");
    }

    let note = create_note(&app, &token).await;
    let note_id = note["note_id"].as_str().unwrap();
    let head = send(
        &app,
        Method::GET,
        &format!("/api/v1/notes/{note_id}"),
        Auth::Session(&token),
        None,
    )
    .await
    .1;
    for payload in &unencoded {
        let (status, _) = send(
            &app,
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
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "save {payload:.8}");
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
    let (status, _) = send(
        &app,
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
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
}

#[tokio::test]
async fn list_notes_excludes_deleted_by_default() {
    let app = test_app().await;
    let token = signup_with_door(&app).await.session;

    let meta = create_note(&app, &token).await;
    let note_id = meta["note_id"].as_str().unwrap().to_string();

    // Trash it, naming the version the create returned.
    let (status, _) = send(
        &app,
        Method::POST,
        "/api/v1/notes/batch",
        Auth::Session(&token),
        Some(json!({ "notes": [{
                "note_id": note_id,
                "expected_version": meta["meta_version"],
                "trashed": true
            }] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Default list must be empty.
    let (_, body) = send(
        &app,
        Method::GET,
        "/api/v1/account/notes",
        Auth::Session(&token),
        None,
    )
    .await;
    assert_eq!(body.as_array().unwrap().len(), 0);

    // include_deleted=1 shows it.
    let (_, body2) = send(
        &app,
        Method::GET,
        "/api/v1/account/notes?include_deleted=1",
        Auth::Session(&token),
        None,
    )
    .await;
    assert_eq!(body2.as_array().unwrap().len(), 1);
    assert!(body2[0]["deleted_at"].as_str().is_some());
}

#[tokio::test]
async fn get_snapshot_returns_latest() {
    let app = test_app().await;
    let token = signup_with_door(&app).await.session;
    let meta = create_note(&app, &token).await;
    let note_id = meta["note_id"].as_str().unwrap();

    let (status, snap) = send(
        &app,
        Method::GET,
        &format!("/api/v1/notes/{note_id}"),
        Auth::Session(&token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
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

    let (status, _) = send(
        &app,
        Method::GET,
        &format!("/api/v1/notes/{note_id}"),
        Auth::Session(&token_b),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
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
    let snap = call(&app, snap_req).await.1;
    let prev_snap_id = snap["snapshot_id"].as_str().unwrap().to_string();

    let (status, new_snap) = send(
        &app,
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
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(new_snap["snapshot_id"], json!("snap_new001"));
    assert_eq!(new_snap["op_count"], json!(2));

    // Head snapshot is now the new one.
    let snap2 = send(
        &app,
        Method::GET,
        &format!("/api/v1/notes/{note_id}"),
        Auth::Session(&token),
        None,
    )
    .await
    .1;
    assert_eq!(snap2["snapshot_id"], json!("snap_new001"));
}

#[tokio::test]
async fn patch_note_conflict_returns_409() {
    let app = test_app().await;
    let token = signup_with_door(&app).await.session;
    let meta = create_note(&app, &token).await;
    let note_id = meta["note_id"].as_str().unwrap();

    let (status, body) = send(
        &app,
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
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], json!("conflict"));
}

#[tokio::test]
async fn list_ops_returns_ops_since_timestamp() {
    let app = test_app().await;
    let token = signup_with_door(&app).await.session;
    let meta = create_note(&app, &token).await;
    let note_id = meta["note_id"].as_str().unwrap();

    // Get snapshot id for the patch.
    let snap = send(
        &app,
        Method::GET,
        &format!("/api/v1/notes/{note_id}"),
        Auth::Session(&token),
        None,
    )
    .await
    .1;
    let prev = snap["snapshot_id"].as_str().unwrap();
    let snap_ts = snap["created_at"].as_str().unwrap().to_string();

    // Patch adds one op.
    send(
        &app,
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
    )
    .await;

    // since= snapshot creation time → returns the new op.
    let (status, ops) = send(
        &app,
        Method::GET,
        &format!("/api/v1/notes/{note_id}/ops?since={snap_ts}"),
        Auth::Session(&token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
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

    let (status, _) = send(
        &app,
        Method::POST,
        "/api/v1/notes/batch",
        Auth::Session(&token),
        Some(json!({ "notes": [{
                    "note_id": note_id,
                    "expected_version": meta["meta_version"],
                    "purge": true
                }] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Snapshot is gone.
    let (status, _) = send(
        &app,
        Method::GET,
        &format!("/api/v1/notes/{note_id}"),
        Auth::Session(&token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn notes_are_isolated_between_accounts() {
    let app = test_app().await;
    let token_a = signup_with_door(&app).await.session;
    let token_b = signup_with_door(&app).await.session;
    let meta = create_note(&app, &token_a).await;
    let note_id = meta["note_id"].as_str().unwrap();

    // Account B cannot list A's notes.
    let (_, list) = send(
        &app,
        Method::GET,
        "/api/v1/account/notes",
        Auth::Session(&token_b),
        None,
    )
    .await;
    assert_eq!(list.as_array().unwrap().len(), 0);

    // Account B cannot patch A's note.
    let snap = send(
        &app,
        Method::GET,
        &format!("/api/v1/notes/{note_id}"),
        Auth::Session(&token_a),
        None,
    )
    .await
    .1;
    let prev = snap["snapshot_id"].as_str().unwrap();
    let (status, _) = send(
        &app,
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
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn unauthenticated_request_returns_401() {
    let app = test_app().await;
    let (status, _) = send(&app, Method::GET, "/api/v1/account/notes", Auth::None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

// ─── several heads at once ─────────────────────────────────────────────────

#[tokio::test]
async fn heads_returns_this_accounts_notes_and_skips_the_rest() {
    let app = test_app().await;
    let token_a = signup_with_door(&app).await.session;
    let token_b = signup_with_door(&app).await.session;
    let first = create_note(&app, &token_a).await;
    // Sealed under shared key v1, so its head carries a key other than 0.
    let second = "note_shared_head";
    note(&app, &token_a, second, "shared").await;
    let others = create_note(&app, &token_b).await;
    let (first, others) = (
        first["note_id"].as_str().unwrap(),
        others["note_id"].as_str().unwrap(),
    );

    let (status, heads) = send(
        &app,
        Method::POST,
        "/api/v1/notes/heads",
        Auth::Session(&token_a),
        Some(json!({ "note_ids": [first, others, "note_missing", second, first] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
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
    // Each head is answered exactly as the note's own read answers it, with
    // the key it was sealed under.
    assert_eq!(heads[1]["seal_key"], json!(1));
    for head in heads.as_array().unwrap() {
        let uri = format!("/api/v1/notes/{}", head["note_id"].as_str().unwrap());
        let (status, one) = send(&app, Method::GET, &uri, Auth::Session(&token_a), None).await;
        assert_eq!((status, &one), (StatusCode::OK, head));
    }
}

#[tokio::test]
async fn heads_refuses_more_than_the_limit() {
    let app = test_app().await;
    let token = signup_with_door(&app).await.session;
    let ids: Vec<String> = (0..=superstow_server::routes::notes::MAX_HEADS_PER_REQUEST)
        .map(|i| format!("note_{i:020}"))
        .collect();
    let (status, _) = send(
        &app,
        Method::POST,
        "/api/v1/notes/heads",
        Auth::Session(&token),
        Some(json!({ "note_ids": ids })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn heads_needs_a_session() {
    let app = test_app().await;
    let (status, _) = send(
        &app,
        Method::POST,
        "/api/v1/notes/heads",
        Auth::None,
        Some(json!({ "note_ids": [] })),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

/// A large note fits through the notes routes up to what the engine stores:
/// an 8 MB sealed body. The route used to keep axum's 2 MB default request
/// limit, so a note from about 1.5 MB of markdown failed to save at all.
#[tokio::test]
async fn a_large_note_can_be_created_and_saved() {
    let app = test_app().await;
    let token = signup_with_door(&app).await.session;
    let big = "A".repeat(6 * 1024 * 1024);
    let (status, note) = send(
        &app,
        Method::POST,
        "/api/v1/notes",
        Auth::Session(&token),
        Some(json!({
            "initial_snapshot": {
                "payload": big, "nonce": "", "associated_data": "", "op_count": 0
            },
            "initial_ops": []
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let note_id = note["note_id"].as_str().unwrap();
    let head = send(
        &app,
        Method::GET,
        &format!("/api/v1/notes/{note_id}"),
        Auth::Session(&token),
        None,
    )
    .await
    .1;

    // A save sends the whole new body and the ops that produced it, which for
    // a large paste are about as big again.
    let (status, _) = send(
        &app,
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
    )
    .await;
    assert_eq!(status, StatusCode::OK);
}

/// The fields sent beside a sealed payload are stored but not counted towards
/// storage, so each is held to a small size: a create with one too long is
/// refused by name, and one at the limits is stored.
#[tokio::test]
async fn the_fields_beside_a_sealed_payload_are_small() {
    let app = test_app().await;
    let token = signup_with_door(&app).await.session;
    let create = |path: &str, len: usize| {
        let mut note = json!({
            "initial_snapshot": {
                "payload": "Ym9keQ==", "nonce": "n".repeat(64),
                "associated_data": "a".repeat(1024), "op_count": 0
            },
            "initial_ops": [{
                "kind": "k".repeat(64), "payload_ciphertext": "b3A=",
                "nonce": "n".repeat(64), "associated_data": "a".repeat(1024)
            }]
        });
        if !path.is_empty() {
            *note.pointer_mut(path).unwrap() = json!("x".repeat(len));
        }
        request(
            Method::POST,
            "/api/v1/notes",
            Auth::Session(&token),
            Some(note),
        )
    };
    let (status, body) = call(&app, create("", 0)).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    for (path, len, named) in [
        ("/initial_snapshot/nonce", 65, "initial_snapshot.nonce"),
        (
            "/initial_snapshot/associated_data",
            1025,
            "initial_snapshot.associated_data",
        ),
        ("/initial_ops/0/kind", 65, "initial_ops[0].kind"),
        ("/initial_ops/0/nonce", 65, "initial_ops[0].nonce"),
        (
            "/initial_ops/0/associated_data",
            1025,
            "initial_ops[0].associated_data",
        ),
    ] {
        let (status, body) = call(&app, create(path, len)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{path}");
        assert!(body["message"].as_str().unwrap().contains(named), "{body}");
    }
}

/// A write carries at most one op. Each op is a row with ids, times and, on an
/// accept, the agent's name copied into it, so many empty ones would store far
/// more than was sent.
#[tokio::test]
async fn a_write_with_more_than_one_op_is_refused() {
    let app = test_app().await;
    let token = signup_with_door(&app).await.session;
    let create = |ops: usize| {
        let op =
            json!({ "kind": "", "payload_ciphertext": "", "nonce": "", "associated_data": "" });
        let mut note = note_body();
        note["initial_ops"] = json!(vec![op; ops]);
        request(
            Method::POST,
            "/api/v1/notes",
            Auth::Session(&token),
            Some(note),
        )
    };
    for (ops, answer) in [
        (0, StatusCode::CREATED),
        (1, StatusCode::CREATED),
        (2, StatusCode::BAD_REQUEST),
    ] {
        let (status, body) = call(&app, create(ops)).await;
        assert_eq!(status, answer, "{ops}: {body}");
    }
}

/// Each op a note save or create carries is held to the note body limit, as an
/// accepted edit's ops are, so one past it is refused with a reason naming the
/// op and the limit. An op at the limit is saved.
#[tokio::test]
async fn a_note_op_over_the_body_limit_is_refused() {
    let app = test_app().await;
    let token = signup_with_door(&app).await.session;
    let limit = superstow_engine::sealed::MAX_SNAPSHOT_BYTES;
    let op = |payload: String| {
        json!({
            "kind": "paragraph.replace",
            "payload_ciphertext": payload,
            "nonce": "",
            "associated_data": ""
        })
    };
    let refused_for = |body: &Value, field: &str| {
        assert_eq!(body["code"], json!("invalid_input"));
        let message = body["message"].as_str().unwrap();
        assert!(
            message.contains(field) && message.contains(&limit.to_string()),
            "{message}"
        );
    };

    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/notes",
        Auth::Session(&token),
        Some(json!({
            "initial_snapshot": {
                "payload": "Ym9keQ==", "nonce": "", "associated_data": "", "op_count": 0
            },
            "initial_ops": [op("A".repeat(limit + 1))]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    refused_for(&body, "initial_ops[0]");

    let note = create_note(&app, &token).await;
    let note_id = note["note_id"].as_str().unwrap();
    let head = send(
        &app,
        Method::GET,
        &format!("/api/v1/notes/{note_id}"),
        Auth::Session(&token),
        None,
    )
    .await
    .1;
    let save = |snapshot_id: &str, ops: Value| {
        json!({
            "previous_snapshot_id": head["snapshot_id"],
            "snapshot": {
                "snapshot_id": snapshot_id,
                "payload": "Ym9keQ==", "nonce": "", "associated_data": "", "op_count": 2
            },
            "ops": ops
        })
    };
    let (status, body) = send(
        &app,
        Method::PATCH,
        &format!("/api/v1/notes/{note_id}"),
        Auth::Session(&token),
        Some(save("snap_op0001", json!([op("A".repeat(limit + 1))]))),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    refused_for(&body, "ops[0]");

    let (status, _) = send(
        &app,
        Method::PATCH,
        &format!("/api/v1/notes/{note_id}"),
        Auth::Session(&token),
        Some(save("snap_op0001", json!([op("A".repeat(limit))]))),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
}

/// A request far past what one note can hold is refused for its size before
/// it is read, with a 413 the app can name.
#[tokio::test]
async fn a_note_request_over_the_limit_is_refused_for_its_size() {
    let app = test_app().await;
    let token = signup_with_door(&app).await.session;
    let (status, _) = send(
        &app,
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
    )
    .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
}
