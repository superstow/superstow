//! Integration tests for sealed metadata: the versioned note change, the
//! atomic batch, the sealed documents, and rows from before sealing.
//!
//! The point of all of it is that the server never holds a readable path, so
//! the last test migrates a database holding rows from before sealing, after a
//! session of use, and reads every value in it looking for one.

mod common;

use std::collections::{BTreeMap, BTreeSet};

use axum::http::{Method, StatusCode};
use common::*;
use serde_json::{json, Value};
use superstow_db::DbPool;
use superstow_server::{build_router, AppState};

async fn create(app: &axum::Router, token: &str, id: &str, meta: &str) -> Value {
    let note = json!({
        "note_id": id,
        "meta": meta,
        "initial_snapshot": { "payload": "c2VlZA", "nonce": "", "associated_data": "", "op_count": 0 },
        "initial_ops": []
    });
    let (status, body) = send(
        app,
        Method::POST,
        "/api/v1/notes",
        Auth::Session(token),
        Some(note),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    body
}

#[tokio::test]
async fn a_note_created_with_sealed_meta_lists_it_back_and_nothing_readable() {
    let app = test_app().await;
    let token = signup_with_door(&app).await.session;
    let created = create(&app, &token, "note_seal01", "bWV0YQ").await;
    assert_eq!(created["meta"], json!("bWV0YQ"));
    assert_eq!(created["meta_version"], json!(1));

    let (_, list) = send(
        &app,
        Method::GET,
        "/api/v1/account/notes",
        Auth::Session(&token),
        None,
    )
    .await;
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
        Auth::Session(token),
        Some(json!({ "notes": [change] })),
    )
    .await
}

#[tokio::test]
async fn a_change_needs_the_current_version() {
    let app = test_app().await;
    let token = signup_with_door(&app).await.session;
    create(&app, &token, "note_seal02", "YQ").await;

    // Sharing re-seals the body and metadata under the shared key.
    let (_, head) = send(
        &app,
        Method::GET,
        "/api/v1/notes/note_seal02",
        Auth::Session(&token),
        None,
    )
    .await;
    let (status, body) = batch_one(
        &app,
        &token,
        json!({
            "note_id": "note_seal02", "expected_version": 1, "meta": "Yg",
            "access": "shared", "seal_key": 1,
            "snapshot": {
                "snapshot_id": "snap_reseal0123456789",
                "payload": "eA",
                "previous_snapshot_id": head["snapshot_id"]
            }
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["notes"][0]["meta_version"], json!(2));
    let (_, list) = send(
        &app,
        Method::GET,
        "/api/v1/account/notes",
        Auth::Session(&token),
        None,
    )
    .await;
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
    let (app, db) = test_app_and_db().await;
    let token = signup_with_door(&app).await.session;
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
        Auth::Session(&token),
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
    let (_, values) = dump(&db).await;
    let stored = values
        .values()
        .flatten()
        .flatten()
        .any(|v| String::from_utf8_lossy(v).contains("diary/secret"));
    assert!(!stored);
}

#[tokio::test]
async fn another_account_cannot_change_a_note() {
    let app = test_app().await;
    let owner = signup_with_door(&app).await.session;
    let other = signup_with_door(&app).await.session;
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
    let (_, list) = send(
        &app,
        Method::GET,
        "/api/v1/account/notes",
        Auth::Session(&owner),
        None,
    )
    .await;
    assert_eq!(list.as_array().unwrap().len(), 1);
    assert_eq!(list[0]["deleted_at"], Value::Null);
}

#[tokio::test]
async fn a_batch_is_all_or_nothing() {
    let app = test_app().await;
    let token = signup_with_door(&app).await.session;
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
        Auth::Session(&token),
        Some(stale),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["details"]["notes"], json!(["note_seal06"]));
    let (_, docs) = send(
        &app,
        Method::GET,
        "/api/v1/vault-docs",
        Auth::Session(&token),
        None,
    )
    .await;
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
        Auth::Session(&token),
        Some(good),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["docs"][0], json!({ "name": "folders", "version": 1 }));
}

/// The links in notes' text change with the move that broke them, or not at all. A
/// text written so is a version of its own, not the old text under another key.
#[tokio::test]
async fn a_batch_writes_text_over_the_head_it_was_read_from() {
    let (app, db) = test_app_and_db().await;
    let token = signup_with_door(&app).await.session;
    for id in ["note_move1", "note_link1", "note_link2"] {
        create(&app, &token, id, "YQ").await;
    }
    let text = |id: &str, head: &str, edited: bool| {
        json!({ "note_id": id, "expected_version": 1, "snapshot": {
            "snapshot_id": format!("snap_{id}_new"), "payload": "bG9uZ2VyIHRoYW4gaXQgd2Fz",
            "previous_snapshot_id": head, "edited": edited } })
    };
    let moved = json!({ "note_id": "note_move1", "expected_version": 1, "meta": "bW92ZWQ" });
    let batch = |notes: Value| {
        let (app, token) = (app.clone(), token.clone());
        async move {
            let body = Some(json!({ "notes": notes }));
            let uri = "/api/v1/notes/batch";
            send(&app, Method::POST, uri, Auth::Session(&token), body).await
        }
    };
    let (one, two) = (
        head(&app, &token, "note_link1").await,
        head(&app, &token, "note_link2").await,
    );

    let stale = [
        moved.clone(),
        text("note_link1", &one, true),
        text("note_link2", "snap_older", true),
    ];
    let (status, body) = batch(json!(stale)).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["details"]["notes"], json!(["note_link2"]));
    assert_eq!(head(&app, &token, "note_link1").await, one);
    // Not without saying so: a re-seal carries the text the note has.
    let (status, _) = batch(json!([text("note_link1", &one, false)])).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let good = [
        moved,
        text("note_link1", &one, true),
        text("note_link2", &two, true),
    ];
    let (status, body) = batch(json!(good)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    // The others hear of each text, and the text it replaced is kept.
    let of: Vec<(Option<String>,)> =
        sqlx::query_as("SELECT body_of FROM snapshots WHERE note_id = 'note_link1' ORDER BY rowid")
            .fetch_all(&db)
            .await
            .unwrap();
    assert_eq!(of, [(None,), (None,)]);
    let (heard,): (i64,) =
        sqlx::query_as("SELECT count(*) FROM events WHERE event_type = 'note.updated'")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(heard, 2);
    assert_eq!(
        head(&app, &token, "note_link1").await,
        "snap_note_link1_new"
    );
}

#[tokio::test]
async fn documents_are_versioned_and_named_from_a_closed_set() {
    let app = test_app().await;
    let token = signup_with_door(&app).await.session;
    let write = |name: &str, v: i64, payload: &str| {
        Some(json!({ "docs": [{ "name": name, "payload": payload, "expected_version": v }] }))
    };
    let uri = "/api/v1/notes/batch";
    let (status, body) = send(
        &app,
        Method::POST,
        uri,
        Auth::Session(&token),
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
        Auth::Session(&token),
        write("access_rules", 0, "cnVsZXM"),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, _) = send(
        &app,
        Method::POST,
        uri,
        Auth::Session(&token),
        write("access_rules", 1, "bmV3"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = send(
        &app,
        Method::POST,
        uri,
        Auth::Session(&token),
        write("anything", 0, "eA"),
    )
    .await;
    assert!(status.is_client_error());

    let (_, docs) = send(
        &app,
        Method::GET,
        "/api/v1/vault-docs",
        Auth::Session(&token),
        None,
    )
    .await;
    assert_eq!(docs[0]["name"], json!("access_rules"));
    assert_eq!(docs[0]["payload"], json!("bmV3"));
    assert_eq!(docs[0]["version"], json!(2));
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
    assert_eq!(batch.notes.len(), 3);
    assert!(batch.notes[1].purge);
    assert!(batch.notes[2].snapshot.as_ref().is_some_and(|s| s.edited));
    assert_eq!(batch.doc_checks.len(), 1);
    assert_eq!(batch.notes[0].seal_key, Some(2));
    assert!(batch.notes[0].snapshot.is_some());
    assert_eq!(batch.notes[0].level_confirmed, Some(true));
    assert_eq!(batch.rotation.map(|r| r.wraps.len()), Some(1));
    assert!(batch.settle_move.is_some());
    let create: superstow_engine::NoteCreateInput =
        serde_json::from_value(fixtures["note_create_request"].clone()).unwrap();
    assert!(create.meta.is_some());
    assert_eq!(create.access, Some(superstow_db::types::Access::Shared));
}

/// Every schema object, as `(type, name)`, and every value of every column of
/// every table, as bytes, in row order. The migrations ledger is left out: a
/// migration adds a row to it by design.
type Dump = (
    BTreeSet<(String, String)>,
    BTreeMap<(String, String), Vec<Option<Vec<u8>>>>,
);

async fn dump(db: &DbPool) -> Dump {
    let objects: Vec<(String, String)> =
        sqlx::query_as("SELECT type, name FROM sqlite_master WHERE name <> '_sqlx_migrations'")
            .fetch_all(db)
            .await
            .unwrap();
    let mut values = BTreeMap::new();
    for (kind, table) in &objects {
        if kind != "table" || table.starts_with("sqlite_") {
            continue;
        }
        let columns: Vec<(String,)> =
            sqlx::query_as(&format!("SELECT name FROM pragma_table_info('{table}')"))
                .fetch_all(db)
                .await
                .unwrap();
        for (column,) in columns {
            let select = format!("SELECT CAST(\"{column}\" AS BLOB) FROM \"{table}\"");
            // Full-text shadow tables without a rowid keep their own order.
            let rows: Vec<(Option<Vec<u8>>,)> =
                match sqlx::query_as(&format!("{select} ORDER BY rowid"))
                    .fetch_all(db)
                    .await
                {
                    Ok(rows) => rows,
                    Err(_) => sqlx::query_as(&select).fetch_all(db).await.unwrap(),
                };
            values.insert(
                (table.clone(), column),
                rows.into_iter().map(|(v,)| v).collect(),
            );
        }
    }
    (objects.into_iter().collect(), values)
}

/// What the routes a person and a bridge read from return.
async fn reads(app: &axum::Router, session: &str, bridge: &str) -> Vec<(String, Value)> {
    let mut out = Vec::new();
    for uri in [
        "/api/v1/account",
        "/api/v1/billing",
        "/api/v1/account/notes?include_deleted=1",
        "/api/v1/account/proposals?status=pending",
        "/api/v1/account/proposals?status=resolved",
        "/api/v1/vault-docs",
        "/api/v1/notes/note_shared01",
        "/api/v1/notes/note_private01/ops",
        "/api/v1/notes/note_private01/versions",
    ] {
        let (status, body) = send(app, Method::GET, uri, Auth::Session(session), None).await;
        assert_eq!(status, StatusCode::OK, "{uri}: {body}");
        out.push((uri.to_string(), body));
    }
    for uri in ["/api/v1/bridge/notes", "/api/v1/bridge/notes/note_shared01"] {
        let (status, body) = send(app, Method::GET, uri, Auth::Bridge(bridge), None).await;
        assert_eq!(status, StatusCode::OK, "{uri}: {body}");
        out.push((uri.to_string(), body));
    }
    out
}

/// The columns in the dump holding one of the words a row from before sealing
/// left readable, as `table.column`.
fn readable_in(values: &BTreeMap<(String, String), Vec<Option<Vec<u8>>>>) -> BTreeSet<String> {
    let mut found = BTreeSet::new();
    for ((table, column), rows) in values {
        for value in rows.iter().flatten() {
            let text = String::from_utf8_lossy(value);
            if ["divorce", "Custody"].iter().any(|w| text.contains(w)) {
                found.insert(format!("{table}.{column}"));
            }
        }
    }
    found
}

/// Whether the database file, with its log written back into it, holds one of
/// the words a row from before sealing left readable.
async fn file_holds_readable(db: &DbPool, file: &std::path::Path) -> bool {
    sqlx::query("PRAGMA wal_checkpoint(TRUNCATE)")
        .execute(db)
        .await
        .unwrap();
    let bytes = std::fs::read(file).unwrap();
    bytes.windows(7).any(|w| w == b"divorce" || w == b"Custody")
}

/// The head snapshot a note has now.
async fn head(app: &axum::Router, session: &str, id: &str) -> String {
    let (_, h) = send(
        app,
        Method::GET,
        &format!("/api/v1/notes/{id}"),
        Auth::Session(session),
        None,
    )
    .await;
    h["snapshot_id"].as_str().unwrap().to_string()
}

/// A person's save of a note, over its current head.
async fn save(app: &axum::Router, session: &str, id: &str, snapshot_id: &str) {
    let previous = head(app, session, id).await;
    let (status, body) = send(
        app,
        Method::PATCH,
        &format!("/api/v1/notes/{id}"),
        Auth::Session(session),
        Some(json!({
            "previous_snapshot_id": previous, "ops": [],
            "snapshot": { "snapshot_id": snapshot_id, "payload": "bmV3", "nonce": "",
                          "associated_data": "", "op_count": 0 }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
}

/// A bridge's proposal, and whether it was `applied` or is `pending`.
async fn propose(app: &axum::Router, bridge: &str, body: Value) -> String {
    let (status, body) = send(
        app,
        Method::POST,
        "/api/v1/bridge/proposals",
        Auth::Bridge(bridge),
        Some(body),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    body["status"].as_str().unwrap().to_string()
}

/// A bridge's edit to `note`, written against its head `base`.
fn edit(note: &str, id: &str, base: String) -> Value {
    json!({
        "proposal_id": id, "target_note_id": note, "base_snapshot_id": base,
        "body": "Ym9keQ", "meta": "bWV0YQ", "seal_key": 1, "model": "test-model",
        "apply": { "snapshot_id": format!("snap_{id}"), "payload": "bmV3" }
    })
}

/// A bridge's new note, filed at once in a trusted folder.
fn new_note(id: &str, note_id: &str) -> Value {
    json!({
        "proposal_id": id, "body": "Ym9keQ", "meta": "bWV0YQ", "seal_key": 1,
        "apply": { "snapshot_id": format!("snap_{id}"), "payload": "bmV3",
                   "note_id": note_id, "note_meta": "bWV0YQ" }
    })
}

/// A person's call that must succeed.
async fn ok(app: &axum::Router, session: &str, method: Method, uri: &str, body: Value) {
    let (status, body) = send(app, method, uri, Auth::Session(session), Some(body)).await;
    assert_eq!(status, StatusCode::OK, "{uri}: {body}");
}

/// The schema from before sealing is dropped from a database an older build
/// filled through its routes: notes at every level, a save's history, the
/// trash, a bridge with proposals that waited, landed, were accepted and were
/// rejected, plus the rows only a build before sealing wrote (a readable path,
/// a declared folder, a folder rule, a proposal's readable details). Exactly
/// that schema goes; every other value stays as it was; nothing readable is
/// left in the database or its file; and the next build reads the same and
/// still writes. On a file, with the server's own connection settings.
#[tokio::test]
async fn dropping_the_schema_from_before_sealing_keeps_everything_else() {
    const MIGRATION: i64 = 46;
    // Cargo's own scratch directory for integration tests, under `target/`.
    let file = std::path::Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!(
        "superstow-migration-{MIGRATION}-{}-{}.db",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let url = format!("sqlite://{}", file.display());
    let db = superstow_db::connect(&url).await.unwrap();
    superstow_db::pool::run_migrations_through(&db, MIGRATION - 1)
        .await
        .unwrap();
    // Columns of later migrations, which this build's routes write to.
    sqlx::raw_sql(
        "ALTER TABLE snapshots ADD COLUMN origin_pairing_id TEXT; \
         ALTER TABLE snapshots ADD COLUMN origin_model TEXT; \
         ALTER TABLE proposals ADD COLUMN created_note_id TEXT; \
         ALTER TABLE proposals ADD COLUMN is_move INTEGER NOT NULL DEFAULT 0; \
         ALTER TABLE proposals ADD COLUMN undo_meta TEXT;",
    )
    .execute(&db)
    .await
    .unwrap();
    let app = build_router(AppState::for_tests(db.clone()));

    // A session of use, through the routes.
    let Signup { session, account } = signup_with_door(&app).await;
    paid_until_2099(&db, &account).await;
    for (id, level) in [
        ("note_private01", "private"),
        ("note_shared01", "shared"),
        ("note_shared02", "shared"),
        ("note_trusted01", "trusted"),
        ("note_trashed01", "private"),
    ] {
        note(&app, &session, id, level).await;
    }
    save(&app, &session, "note_private01", "snap_saved01").await;
    change(&app, &session, "note_trashed01", json!({ "trashed": true })).await;
    let (_, bridge) = approved_bridge(&app, &session, &account).await;
    let base = head(&app, &session, "note_trusted01").await;
    let landed = edit("note_trusted01", "prop_landed01", base);
    assert_eq!(propose(&app, &bridge, landed).await, "applied");
    let made = new_note("prop_made01", "note_made01");
    assert_eq!(propose(&app, &bridge, made).await, "applied");
    for (note, id) in [
        ("note_shared01", "prop_accepted01"),
        ("note_shared01", "prop_rejected01"),
        ("note_shared02", "prop_waiting01"),
    ] {
        let base = head(&app, &session, note).await;
        assert_eq!(
            propose(&app, &bridge, edit(note, id, base)).await,
            "pending"
        );
    }
    let accept = |id: &str| {
        json!({ "materialized_snapshot": { "snapshot_id": format!("snap_{id}"),
                                           "payload": "bmV3", "seal_key": 1 } })
    };
    let uri = "/api/v1/proposals/prop_accepted01/accept";
    ok(&app, &session, Method::POST, uri, accept("prop_accepted01")).await;
    let uri = "/api/v1/proposals/prop_rejected01/reject";
    ok(&app, &session, Method::POST, uri, json!({})).await;

    // What only a build before sealing wrote: a readable path, frontmatter and
    // structure (indexed for search as it lands), a declared folder, a folder
    // rule, and a proposal's readable details and stored hints.
    sqlx::raw_sql(&format!(
        "INSERT INTO notes (note_id, account_id, path, frontmatter, structure, created_at, updated_at) \
         VALUES ('note_old01', '{account}', 'diary/divorce lawyer', '{{\"tags\":[\"divorce\"]}}', \
                 '{{\"sections\":[{{\"heading\":\"Custody\"}}]}}', 't', 't'); \
         INSERT INTO folders (account_id, folder_path, created_at, updated_at) \
         VALUES ('{account}', 'diary/divorce', 't', 't'); \
         INSERT INTO folder_settings (account_id, folder_path, access, created_at, updated_at) \
         VALUES ('{account}', 'diary/divorce', 'private', 't', 't'); \
         UPDATE proposals SET path = 'diary/divorce lawyer', summary = 'Custody', \
                frontmatter_json = '{{\"tags\":[\"divorce\"]}}', sealed_under = 'shared', \
                hints_json = '[{{\"kind\":\"refs_deleted\",\"deleted_note_paths\":[\"diary/divorce\"]}}]' \
          WHERE proposal_id = 'prop_waiting01';"
    ))
    .execute(&db)
    .await
    .unwrap();

    let read_before = reads(&app, &session, &bridge).await;
    let (objects_before, values_before) = dump(&db).await;
    let planted = readable_in(&values_before);
    for place in [
        "notes.path",
        "notes.structure",
        "notes_fts.path",
        "notes_fts.headings",
        "folders.folder_path",
        "folder_settings.folder_path",
        "proposals.summary",
        "proposals.hints_json",
    ] {
        assert!(planted.contains(place), "{place} not in {planted:?}");
    }
    assert!(file_holds_readable(&db, &file).await);
    db.close().await;

    // The next build starts as the server does: it connects, migrates, then
    // serves. (A pool that prepared `SELECT *` before the migration would keep
    // the old column positions, so the old one is not reused.)
    let db = superstow_db::connect(&url).await.unwrap();
    let pending = superstow_db::pending_migrations(&db).await.unwrap();
    assert_eq!(pending[0].version, MIGRATION);
    superstow_db::pool::run_migrations_through(&db, MIGRATION)
        .await
        .unwrap();
    let state = AppState::for_tests(db.clone());
    let engine = state.engine.clone();
    let app = build_router(state);
    let (objects_after, values_after) = dump(&db).await;

    // Exactly the schema from before sealing is gone, and nothing is new.
    let gone: BTreeSet<(&str, &str)> = objects_before
        .difference(&objects_after)
        .map(|(kind, name)| (kind.as_str(), name.as_str()))
        .collect();
    assert_eq!(
        gone,
        BTreeSet::from([
            ("index", "idx_folders_account"),
            ("index", "idx_folders_deleted_at"),
            ("index", "sqlite_autoindex_folder_settings_1"),
            ("index", "sqlite_autoindex_folders_1"),
            ("table", "folder_settings"),
            ("table", "folders"),
            ("table", "notes_fts"),
            ("table", "notes_fts_config"),
            ("table", "notes_fts_content"),
            ("table", "notes_fts_data"),
            ("table", "notes_fts_docsize"),
            ("table", "notes_fts_idx"),
            ("trigger", "notes_fts_ad"),
            ("trigger", "notes_fts_ai"),
            ("trigger", "notes_fts_au"),
        ])
    );
    assert!(objects_after.is_subset(&objects_before));
    let kept: BTreeSet<&str> = objects_after
        .iter()
        .filter(|(kind, _)| kind == "table")
        .map(|(_, name)| name.as_str())
        .collect();
    let dropped_columns: BTreeSet<(&str, &str)> = values_before
        .keys()
        .filter(|key| kept.contains(key.0.as_str()) && !values_after.contains_key(*key))
        .map(|(table, column)| (table.as_str(), column.as_str()))
        .collect();
    assert_eq!(
        dropped_columns,
        BTreeSet::from([
            ("notes", "frontmatter"),
            ("notes", "path"),
            ("notes", "structure"),
            ("proposals", "frontmatter_json"),
            ("proposals", "hints_json"),
            ("proposals", "path"),
            ("proposals", "sealed_under"),
            ("proposals", "summary"),
        ])
    );
    // Every value in every column that stays is as it was, row for row.
    for (key, rows) in &values_after {
        assert_eq!(Some(rows), values_before.get(key), "{}.{}", key.0, key.1);
    }

    // Nothing readable is left, in the tables or in the file.
    assert_eq!(readable_in(&values_after), BTreeSet::new());
    assert!(
        !file_holds_readable(&db, &file).await,
        "the database file still holds a readable path"
    );

    // The database is consistent, and its storage figure still adds up.
    let broken: Vec<sqlx::sqlite::SqliteRow> = sqlx::query("PRAGMA foreign_key_check")
        .fetch_all(&db)
        .await
        .unwrap();
    assert!(
        broken.is_empty(),
        "{} rows break a foreign key",
        broken.len()
    );
    let (integrity,): (String,) = sqlx::query_as("PRAGMA integrity_check")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(integrity, "ok");
    let usage = || async {
        let stored = superstow_db::billing::stored_usage(&db, &account)
            .await
            .unwrap();
        let counted = superstow_db::billing::storage_bytes(&db, &account)
            .await
            .unwrap();
        assert_eq!(stored, counted, "the kept figure matches a recount");
        stored
    };
    let accounts_before = &values_before[&("accounts".to_string(), "storage_bytes".to_string())];
    assert_eq!(
        accounts_before[0],
        Some(usage().await.to_string().into_bytes())
    );

    // The next build reads what was read before, and every kind of write lands.
    assert_eq!(reads(&app, &session, &bridge).await, read_before);
    let uri = "/api/v1/proposals/prop_waiting01/accept";
    ok(&app, &session, Method::POST, uri, accept("prop_waiting01")).await;
    let uri = "/api/v1/proposals/prop_accepted01/undo";
    ok(&app, &session, Method::POST, uri, json!({})).await;
    save(&app, &session, "note_private01", "snap_saved02").await;
    note(&app, &session, "note_after01", "shared").await;
    let base = head(&app, &session, "note_trusted01").await;
    let landed = edit("note_trusted01", "prop_landed02", base);
    assert_eq!(propose(&app, &bridge, landed).await, "applied");
    let made = new_note("prop_made02", "note_made02");
    assert_eq!(propose(&app, &bridge, made).await, "applied");
    change(&app, &session, "note_shared02", json!({ "trashed": true })).await;
    let (_, all) = send(
        &app,
        Method::GET,
        "/api/v1/account/notes?include_deleted=1",
        Auth::Session(&session),
        None,
    )
    .await;
    let trashed = all
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["note_id"] == json!("note_trashed01"))
        .unwrap();
    let (status, body) = batch_one(
        &app,
        &session,
        json!({ "note_id": "note_trashed01", "expected_version": trashed["meta_version"],
                "purge": true }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    engine.sweep_trash("2999-01-01T00:00:00Z").await.unwrap();
    engine
        .prune_history(&superstow_engine::billing::HISTORY_RETENTION)
        .await
        .unwrap();
    usage().await;

    db.close().await;
    for suffix in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{suffix}", file.display()));
    }
}
