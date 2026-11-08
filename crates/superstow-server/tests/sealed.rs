//! Integration tests for sealed metadata: the versioned note change, the
//! atomic batch, the sealed documents, and the legacy upgrade.
//!
//! The point of all of it is that the server never holds a readable path, so
//! the last test reads every text column in the database after a session of
//! use and looks for one.

use std::net::{IpAddr, Ipv4Addr, SocketAddr};

use axum::{
    body::Body,
    extract::ConnectInfo,
    http::{header, Method, Request, StatusCode},
};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use superstow_db::{pool::test_pool, DbPool};
use superstow_server::{build_router, AppState};
use tower::ServiceExt;

const FAKE_HASH: &str = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";

async fn build_app() -> (axum::Router, DbPool) {
    let db = test_pool().await;
    (build_router(AppState::for_tests(db.clone())), db)
}

fn request(method: Method, uri: &str, token: &str, body: Option<Value>) -> Request<Body> {
    let mut req = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(body.map_or_else(Body::empty, |b| Body::from(b.to_string())))
        .unwrap();
    req.extensions_mut().insert(ConnectInfo(SocketAddr::new(
        IpAddr::V4(Ipv4Addr::LOCALHOST),
        12345,
    )));
    req
}

async fn send(
    app: &axum::Router,
    method: Method,
    uri: &str,
    token: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let res = app
        .clone()
        .oneshot(request(method, uri, token, body))
        .await
        .unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, value)
}

async fn signup(app: &axum::Router) -> String {
    let kdf = json!({
        "algorithm": "argon2id", "v": 19, "t": 2, "m": 19456, "p": 1,
        "salt": "AAAAAAAAAAAAAAAAAAAAAA=="
    });
    let mut req = Request::builder()
        .method(Method::POST)
        .uri("/api/v1/auth/signup")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({ "passphrase_hash": FAKE_HASH, "kdf_params": kdf }).to_string(),
        ))
        .unwrap();
    req.extensions_mut().insert(ConnectInfo(SocketAddr::new(
        IpAddr::V4(Ipv4Addr::LOCALHOST),
        12345,
    )));
    let res = app.clone().oneshot(req).await.unwrap();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    let body: Value = serde_json::from_slice(&bytes).unwrap();
    let token = body["bearer_token"].as_str().unwrap().to_string();
    let (status, _) = send(
        app,
        Method::PUT,
        "/api/v1/account/key-wraps/passphrase",
        &token,
        Some(json!({ "wrapped_key": "dGVzdC13cmFw", "kdf_params": kdf })),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    token
}

async fn create(app: &axum::Router, token: &str, id: &str, meta: &str) -> Value {
    let (status, body) = send(
        app,
        Method::POST,
        "/api/v1/notes",
        token,
        Some(json!({
            "note_id": id,
            "meta": meta,
            "initial_snapshot": { "payload": "c2VlZA", "nonce": "", "associated_data": "", "op_count": 0 },
            "initial_ops": []
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    body
}

#[tokio::test]
async fn a_note_created_with_sealed_meta_lists_it_back_and_nothing_readable() {
    let (app, _) = build_app().await;
    let token = signup(&app).await;
    let created = create(&app, &token, "note_seal01", "bWV0YQ").await;
    assert_eq!(created["meta"], json!("bWV0YQ"));
    assert_eq!(created["meta_version"], json!(1));

    let (_, list) = send(&app, Method::GET, "/api/v1/account/notes", &token, None).await;
    let row = &list[0];
    assert_eq!(row["meta"], json!("bWV0YQ"));
    assert!(row.get("path").is_none());
    assert!(row.get("frontmatter").is_none());
    assert!(row.get("structure").is_none());
}

async fn batch_one(app: &axum::Router, token: &str, change: Value) -> (StatusCode, Value) {
    send(
        app,
        Method::POST,
        "/api/v1/notes/batch",
        token,
        Some(json!({ "notes": [change] })),
    )
    .await
}

#[tokio::test]
async fn a_change_needs_the_current_version() {
    let (app, _) = build_app().await;
    let token = signup(&app).await;
    create(&app, &token, "note_seal02", "YQ").await;

    // Sharing re-seals the body and metadata under the shared key.
    let (_, head) = send(&app, Method::GET, "/api/v1/notes/note_seal02", &token, None).await;
    let (status, body) = batch_one(
        &app,
        &token,
        json!({
            "note_id": "note_seal02", "expected_version": 1, "meta": "Yg",
            "access": "shared", "seal_key": 1,
            "snapshot": {
                "snapshot_id": "snap_reseal01",
                "payload": "cmVzZWFsZWQ",
                "previous_snapshot_id": head["snapshot_id"]
            }
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["notes"][0]["meta_version"], json!(2));
    let (_, list) = send(&app, Method::GET, "/api/v1/account/notes", &token, None).await;
    assert_eq!(list[0]["access"], json!("shared"));

    // The same write again is now stale.
    let (status, body) = batch_one(
        &app,
        &token,
        json!({ "note_id": "note_seal02", "expected_version": 1, "meta": "Yw" }),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["details"]["notes"], json!(["note_seal02"]));
}

/// A client still sending a readable path must fail loudly, not have the field
/// silently dropped while it believes the note was filed.
#[tokio::test]
async fn a_readable_path_is_refused() {
    let (app, db) = build_app().await;
    let token = signup(&app).await;
    create(&app, &token, "note_seal03", "YQ").await;
    let (status, _) = batch_one(
        &app,
        &token,
        json!({ "note_id": "note_seal03", "expected_version": 1, "path": "diary/secret" }),
    )
    .await;
    assert!(status.is_client_error(), "got {status}");
    let (status, _) = send(
        &app,
        Method::POST,
        "/api/v1/notes",
        &token,
        Some(json!({
            "note_id": "note_seal09",
            "path": "diary/secret",
            "initial_snapshot": { "nonce": "", "associated_data": "", "op_count": 0 },
            "initial_ops": []
        })),
    )
    .await;
    // Create ignores unknown fields (older clients still send `type`), so
    // the check that matters is that the path was not stored anywhere.
    assert_eq!(status, StatusCode::CREATED);
    let stored: (Option<String>,) =
        sqlx::query_as("SELECT path FROM notes WHERE note_id = 'note_seal09'")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(stored.0, None);
}

#[tokio::test]
async fn another_account_cannot_change_a_note() {
    let (app, _) = build_app().await;
    let owner = signup(&app).await;
    let other = signup(&app).await;
    create(&app, &owner, "note_seal04", "YQ").await;
    let (status, body) = batch_one(
        &app,
        &other,
        json!({ "note_id": "note_seal04", "expected_version": 1, "trashed": true }),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    let (status, body) = batch_one(
        &app,
        &other,
        json!({ "note_id": "note_seal04", "expected_version": 1, "purge": true }),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    let (_, list) = send(&app, Method::GET, "/api/v1/account/notes", &owner, None).await;
    assert_eq!(list.as_array().unwrap().len(), 1);
    assert_eq!(list[0]["deleted_at"], Value::Null);
}

#[tokio::test]
async fn a_batch_is_all_or_nothing() {
    let (app, _) = build_app().await;
    let token = signup(&app).await;
    create(&app, &token, "note_seal05", "YQ").await;
    create(&app, &token, "note_seal06", "Yg").await;

    let stale = json!({
        "notes": [
            { "note_id": "note_seal05", "expected_version": 1, "meta": "bW92ZWQ" },
            { "note_id": "note_seal06", "expected_version": 9, "meta": "bW92ZWQ" }
        ],
        "docs": [{ "name": "folders", "payload": "Zm9sZGVycw", "expected_version": 0 }]
    });
    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/notes/batch",
        &token,
        Some(stale),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["details"]["notes"], json!(["note_seal06"]));
    let (_, docs) = send(&app, Method::GET, "/api/v1/vault-docs", &token, None).await;
    assert_eq!(docs, json!([]));

    let good = json!({
        "notes": [
            { "note_id": "note_seal05", "expected_version": 1, "meta": "bW92ZWQ" },
            { "note_id": "note_seal06", "expected_version": 1, "trashed": true }
        ],
        "docs": [{ "name": "folders", "payload": "Zm9sZGVycw", "expected_version": 0 }]
    });
    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/notes/batch",
        &token,
        Some(good),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["docs"][0], json!({ "name": "folders", "version": 1 }));
}

#[tokio::test]
async fn documents_are_versioned_and_named_from_a_closed_set() {
    let (app, _) = build_app().await;
    let token = signup(&app).await;
    let write = |name: &str, v: i64, payload: &str| {
        Some(json!({ "docs": [{ "name": name, "payload": payload, "expected_version": v }] }))
    };
    let uri = "/api/v1/notes/batch";
    let (status, body) = send(
        &app,
        Method::POST,
        uri,
        &token,
        write("access_rules", 0, "cnVsZXM"),
    )
    .await;
    assert_eq!(
        (status, body["docs"][0]["version"].clone()),
        (StatusCode::OK, json!(1))
    );
    let (status, _) = send(
        &app,
        Method::POST,
        uri,
        &token,
        write("access_rules", 0, "cnVsZXM"),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, _) = send(
        &app,
        Method::POST,
        uri,
        &token,
        write("access_rules", 1, "bmV3"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = send(&app, Method::POST, uri, &token, write("anything", 0, "eA")).await;
    assert!(status.is_client_error());

    let (_, docs) = send(&app, Method::GET, "/api/v1/vault-docs", &token, None).await;
    assert_eq!(docs[0]["name"], json!("access_rules"));
    assert_eq!(docs[0]["payload"], json!("bmV3"));
    assert_eq!(docs[0]["version"], json!(2));
}

/// A row written before sealing still has a readable path. The browser reads
/// it once, seals it, and clears the rest; after that, nothing is left.
#[tokio::test]
async fn the_legacy_upgrade_leaves_nothing_readable() {
    let (app, db) = build_app().await;
    let token = signup(&app).await;
    create(&app, &token, "note_seal07", "YQ").await;
    let (_, account) = send(&app, Method::GET, "/api/v1/account", &token, None).await;
    let account_id = account["account_id"].as_str().unwrap();
    // A row as an older build wrote it: plaintext path, no meta.
    sqlx::query(
        "INSERT INTO notes (note_id, account_id, path, frontmatter, created_at, updated_at) \
         VALUES ('note_old01', ?, 'diary/divorce lawyer', '{\"tags\":[\"private\"]}', 't', 't')",
    )
    .bind(account_id)
    .execute(&db)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO folders (account_id, folder_path, created_at, updated_at) \
         VALUES (?, 'diary', 't', 't')",
    )
    .bind(account_id)
    .execute(&db)
    .await
    .unwrap();

    let (_, legacy) = send(
        &app,
        Method::GET,
        "/api/v1/account/legacy-metadata",
        &token,
        None,
    )
    .await;
    assert_eq!(legacy["notes"][0]["path"], json!("diary/divorce lawyer"));
    assert_eq!(legacy["folders"][0]["folder_path"], json!("diary"));

    // The browser seals what it read and clears the rest.
    let (status, _) = send(
        &app,
        Method::POST,
        "/api/v1/notes/batch",
        &token,
        Some(json!({
            "notes": [{ "note_id": "note_old01", "expected_version": 0, "meta": "c2VhbGVk" }],
            "docs": [{ "name": "folders", "payload": "Zm9sZGVycw", "expected_version": 0 }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = send(
        &app,
        Method::DELETE,
        "/api/v1/account/legacy-metadata",
        &token,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    let (_, legacy) = send(
        &app,
        Method::GET,
        "/api/v1/account/legacy-metadata",
        &token,
        None,
    )
    .await;
    assert_eq!(legacy, json!({ "notes": [], "folders": [], "rules": [] }));

    // Read every value in every table, as text, and look for the secret. FTS
    // shadow tables are included: an index is a copy.
    let tables: Vec<(String,)> = sqlx::query_as(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .fetch_all(&db)
    .await
    .unwrap();
    let mut scanned = 0;
    for (table,) in tables {
        let columns: Vec<(String,)> =
            sqlx::query_as(&format!("SELECT name FROM pragma_table_info('{table}')"))
                .fetch_all(&db)
                .await
                .unwrap();
        for (column,) in columns {
            // As bytes: FTS shadow tables hold binary pages, and an index
            // term inside one is still the word.
            let values: Vec<(Option<Vec<u8>>,)> = sqlx::query_as(&format!(
                "SELECT CAST(\"{column}\" AS BLOB) FROM \"{table}\""
            ))
            .fetch_all(&db)
            .await
            .unwrap();
            for value in values.into_iter().filter_map(|(v,)| v) {
                scanned += 1;
                let text = String::from_utf8_lossy(&value);
                assert!(
                    !text.contains("divorce") && !text.contains("diary"),
                    "{table}.{column} still holds readable metadata: {text}"
                );
            }
        }
    }
    assert!(
        scanned > 20,
        "the scan read almost nothing ({scanned} values)"
    );
}

/// The request bodies the web client sends, captured in a shared fixture the
/// TypeScript suite checks its own requests against. Deserialised here with
/// unknown fields refused, so a renamed field fails a test on one side instead
/// of being silently dropped by the server.
#[test]
fn the_client_request_fixtures_deserialise() {
    let raw = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../fixtures/wire/sealed.json"
    ))
    .unwrap();
    let fixtures: Value = serde_json::from_str(&raw).unwrap();
    let batch: superstow_engine::sealed::BatchInput =
        serde_json::from_value(fixtures["batch_request"].clone()).unwrap();
    assert_eq!(batch.notes.len(), 2);
    assert!(batch.notes[1].purge);
    assert_eq!(batch.doc_checks.len(), 1);
    assert_eq!(batch.notes[0].seal_key, Some(2));
    assert!(batch.notes[0].snapshot.is_some());
    assert_eq!(batch.notes[0].level_confirmed, Some(true));
    assert_eq!(batch.rotation.map(|r| r.wraps.len()), Some(1));
    let create: superstow_engine::NoteCreateInput =
        serde_json::from_value(fixtures["note_create_request"].clone()).unwrap();
    assert!(create.meta.is_some());
    assert_eq!(
        create.access,
        Some(superstow_db::folder_settings::Access::Shared)
    );
}
