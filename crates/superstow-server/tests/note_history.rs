//! A note's earlier versions: listing them and opening one. The server sends
//! ids, times and sealed bytes; the browser opens them.

mod common;

use axum::http::{Method, StatusCode};
use common::*;
use serde_json::{json, Value};
use superstow_db::snapshots::{self, SnapshotRow};
use superstow_server::{build_router, AppState};

/// Save `payload` over the note's head as `snapshot_id`.
async fn save(app: &axum::Router, token: &str, note_id: &str, snapshot_id: &str) {
    let (_, head) = send(
        app,
        Method::GET,
        &format!("/api/v1/notes/{note_id}"),
        Auth::Session(token),
        None,
    )
    .await;
    let (status, body) = send(
        app,
        Method::PATCH,
        &format!("/api/v1/notes/{note_id}"),
        Auth::Session(token),
        Some(json!({
            "previous_snapshot_id": head["snapshot_id"],
            "snapshot": {
                "snapshot_id": snapshot_id,
                "payload": "dXBkYXRlZA==",
                "nonce": "",
                "associated_data": "",
                "op_count": 1
            },
            "ops": []
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
}

async fn versions(app: &axum::Router, token: &str, uri: &str) -> (StatusCode, Value) {
    send(app, Method::GET, uri, Auth::Session(token), None).await
}

fn ids(page: &Value) -> Vec<&str> {
    page["versions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["snapshot_id"].as_str().unwrap())
        .collect()
}

/// Versions come newest first, a page at a time, the first marked as the
/// note's text now; one opens sealed, with the key it was sealed under.
#[tokio::test]
async fn versions_list_newest_first_and_open_sealed() {
    let (app, db) = test_app_and_db().await;
    let token = signup_with_door(&app).await.session;
    let note_id = create_note(&app, &token).await["note_id"]
        .as_str()
        .unwrap()
        .to_string();
    let (_, first) = versions(&app, &token, &format!("/api/v1/notes/{note_id}")).await;
    let first = first["snapshot_id"].as_str().unwrap().to_string();
    save(&app, &token, &note_id, "snap_second").await;
    save(&app, &token, &note_id, "snap_third").await;

    let list = format!("/api/v1/notes/{note_id}/versions");
    let (status, page) = versions(&app, &token, &format!("{list}?limit=2")).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert_eq!(ids(&page), ["snap_third", "snap_second"]);
    assert_eq!(page["versions"][0]["current"], json!(true));
    assert_eq!(page["versions"][1]["current"], json!(false));
    assert_eq!(page["session_gap_seconds"], json!(600));
    // A server without plans removes nothing, and says no plan.
    assert!(page.get("kept_by").is_none());
    let next = page["next"].as_str().unwrap();
    let (_, rest) = versions(&app, &token, &format!("{list}?limit=2&before={next}")).await;
    assert_eq!(ids(&rest), [first.as_str()]);
    assert!(rest.get("next").is_none());

    let (status, opened) = versions(&app, &token, &format!("{list}/{first}")).await;
    assert_eq!(status, StatusCode::OK, "{opened}");
    assert_eq!(opened["snapshot_id"], json!(first));
    assert_eq!(opened["ciphertext"], json!("c2VlZA=="));
    assert_eq!(opened["seal_key"], json!(0));
    // One sealed under a shared key opens with that key's version.
    sqlx::query("UPDATE snapshots SET seal_key = 2 WHERE snapshot_id = 'snap_second'")
        .execute(&db)
        .await
        .unwrap();
    let (_, opened) = versions(&app, &token, &format!("{list}/snap_second")).await;
    assert_eq!(opened["seal_key"], json!(2));
}

/// Another account's note, a snapshot asked for under another note, and a
/// note in the trash all answer 404, as the head route does.
#[tokio::test]
async fn versions_routes_refuse_what_is_not_this_notes() {
    let (app, db) = test_app_and_db().await;
    let owner = signup_with_door(&app).await.session;
    let other = signup_with_door(&app).await.session;
    let note = create_note(&app, &owner).await["note_id"]
        .as_str()
        .unwrap()
        .to_string();
    let elsewhere = create_note(&app, &owner).await["note_id"]
        .as_str()
        .unwrap()
        .to_string();
    save(&app, &owner, &note, "snap_owned").await;
    save(&app, &owner, &elsewhere, "snap_elsewhere").await;

    let cases = [
        (&other, format!("/api/v1/notes/{note}/versions")),
        (&other, format!("/api/v1/notes/{note}/versions/snap_owned")),
        (
            &owner,
            format!("/api/v1/notes/{note}/versions/snap_elsewhere"),
        ),
    ];
    for (token, uri) in &cases {
        let (status, _) = versions(&app, token, uri).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{uri}");
    }

    sqlx::query("UPDATE notes SET deleted_at = '2026-01-01T00:00:00Z' WHERE note_id = ?")
        .bind(&note)
        .execute(&db)
        .await
        .unwrap();
    for uri in [
        format!("/api/v1/notes/{note}/versions"),
        format!("/api/v1/notes/{note}/versions/snap_owned"),
    ] {
        let (status, _) = versions(&app, &owner, &uri).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{uri}");
    }
}

/// With plans, the free plan lists only what it keeps (7 days back, and the
/// note's text now) and says so; paid time lists further back.
#[tokio::test]
async fn the_plan_decides_how_far_back_history_lists() {
    let db = superstow_db::pool::test_pool().await;
    let mut state = AppState::for_tests(db.clone());
    state.engine = state.engine.clone().with_plan_limits(true);
    let app = build_router(state);
    let signed_up = signup_with_door(&app).await;
    let token = signed_up.session;
    let note_id = create_note(&app, &token).await["note_id"]
        .as_str()
        .unwrap()
        .to_string();
    snapshots::insert(
        &db,
        &SnapshotRow {
            snapshot_id: "snap_eight_days".into(),
            note_id: note_id.clone(),
            payload: "b2xk".into(),
            nonce: String::new(),
            associated_data: String::new(),
            op_count: 0,
            created_at: superstow_engine::iso_in(-time::Duration::days(8)),
        },
    )
    .await
    .unwrap();
    let list = format!("/api/v1/notes/{note_id}/versions");

    let (_, free) = versions(&app, &token, &list).await;
    assert_eq!(ids(&free).len(), 1, "{free}");
    assert_eq!(free["kept_by"], json!("free"));
    assert_eq!(free["kept_days"], json!(7));

    sqlx::query(
        "UPDATE accounts SET paid_through_at = '2099-01-01T00:00:00Z' WHERE account_id = ?",
    )
    .bind(&signed_up.account)
    .execute(&db)
    .await
    .unwrap();
    let (_, paid) = versions(&app, &token, &list).await;
    assert_eq!(ids(&paid)[1], "snap_eight_days", "{paid}");
    assert_eq!(paid["kept_by"], json!("paid"));
    assert_eq!(paid["kept_days"], json!(90));
}
