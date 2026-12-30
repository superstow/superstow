//! An agent's proposal to move a note, as the server sees it: it waits for the
//! person, and is settled only by the batch that moves the note, and once. Where
//! the note goes is sealed, so nothing here can know it.

mod common;

use axum::http::{Method, StatusCode};
use common::*;
use serde_json::{json, Value};
use superstow_db::{pool::test_pool, DbPool};
use superstow_server::{build_router, AppState};

const UNDO: &str = "dW5kbw";

struct Vault {
    app: axum::Router,
    db: DbPool,
    session: String,
    bridge: String,
}

impl Vault {
    /// A paid account on a server with plans, one bridge, and one shared note.
    async fn new() -> Self {
        let db = test_pool().await;
        let mut state = AppState::for_tests(db.clone());
        state.engine = state.engine.clone().with_plan_limits(true);
        let app = build_router(state);
        let Signup { session, account } = signup_with_door(&app).await;
        paid_until_2099(&db, &account).await;
        note(&app, &session, "note_moved01", "shared").await;
        let (_, bridge) = approved_bridge(&app, &session, &account).await;
        Self {
            app,
            db,
            session,
            bridge,
        }
    }

    async fn as_person(
        &self,
        method: Method,
        uri: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        send(&self.app, method, uri, Auth::Session(&self.session), body).await
    }

    async fn file(&self, id: &str, fields: Value) -> (StatusCode, Value) {
        let mut body = json!({
            "proposal_id": id, "target_note_id": "note_moved01", "base_snapshot_id": "snap_x",
            "body": "Ym9keQ", "meta": "bWV0YQ", "seal_key": 1, "move": true
        });
        for (key, value) in fields.as_object().unwrap() {
            body[key] = value.clone();
        }
        let uri = "/api/v1/bridge/proposals";
        send(
            &self.app,
            Method::POST,
            uri,
            Auth::Bridge(&self.bridge),
            Some(body),
        )
        .await
    }

    /// Send the batch that moves the note, settling a proposal with it.
    async fn settle(&self, settle: Value) -> (StatusCode, Value) {
        self.settle_with(json!({ "meta": "bmV3" }), settle).await
    }

    async fn settle_with(&self, change: Value, settle: Value) -> (StatusCode, Value) {
        let mut note =
            json!({ "note_id": "note_moved01", "expected_version": self.version().await });
        for (key, value) in change.as_object().unwrap() {
            note[key] = value.clone();
        }
        let batch = json!({ "notes": [note], "settle_move": settle });
        self.as_person(Method::POST, "/api/v1/notes/batch", Some(batch))
            .await
    }

    async fn version(&self) -> i64 {
        sqlx::query_scalar("SELECT meta_version FROM notes WHERE note_id = 'note_moved01'")
            .fetch_one(&self.db)
            .await
            .unwrap()
    }

    async fn listed(&self, status: &str, id: &str) -> Option<Value> {
        let uri = format!("/api/v1/account/proposals?status={status}");
        let (_, list) = self.as_person(Method::GET, &uri, None).await;
        let mut rows = list.as_array().unwrap().iter();
        rows.find(|p| p["proposal_id"] == id).cloned()
    }

    async fn events(&self, id: &str) -> Vec<Value> {
        let rows: Vec<String> = sqlx::query_scalar(
            "SELECT payload FROM events WHERE event_type LIKE 'proposal.%' ORDER BY rowid",
        )
        .fetch_all(&self.db)
        .await
        .unwrap();
        rows.iter()
            .map(|row| serde_json::from_str::<Value>(row).unwrap())
            .filter(|event| event["proposal"]["proposal_id"] == id)
            .collect()
    }

    async fn sql(&self, sql: &str) {
        sqlx::query(sql).execute(&self.db).await.unwrap();
    }
}

fn accept(id: &str) -> Value {
    json!({ "accept": { "proposal_id": id, "undo_meta": UNDO } })
}

fn undo(id: &str, resolved_at: &Value) -> Value {
    json!({ "undo": { "proposal_id": id, "resolved_at": resolved_at } })
}

/// Even on a paid plan and from a bridge whose edits land, a move only waits. A
/// bridge that asks for more is refused.
#[tokio::test]
async fn a_move_always_waits_whatever_the_bridge_asks() {
    let v = Vault::new().await;
    for (id, fields) in [
        (
            "prop_apply",
            json!({ "apply": { "snapshot_id": "snap_1", "payload": "bmV3" } }),
        ),
        ("prop_asks", json!({ "move": { "lands": true } })),
        ("prop_flag", json!({ "lands": true })),
        ("prop_no_note", json!({ "target_note_id": null })),
    ] {
        let (status, body) = v.file(id, fields).await;
        assert!(status.is_client_error(), "{id}: {body}");
        assert!(v.listed("pending", id).await.is_none(), "{id}");
    }

    let (status, res) = v.file("prop_m", json!({})).await;
    assert_eq!(status, StatusCode::CREATED, "{res}");
    assert_eq!(res["status"], "pending");
    let row = v.listed("pending", "prop_m").await.unwrap();
    assert_eq!(row["move"], json!({}));
    // The note's text is no reason to call a move stale.
    assert_eq!(row["hints"], json!([]));
    assert_eq!(v.version().await, 1, "the note was never touched");
}

/// The note and the proposal change together or not at all, once.
#[tokio::test]
async fn a_move_is_settled_once_and_only_with_its_note() {
    let v = Vault::new().await;
    note(&v.app, &v.session, "note_other01", "shared").await;
    v.file("prop_m", json!({})).await;
    v.file("prop_edit", json!({ "move": false })).await;

    // Refused, and nothing written: a batch that leaves the note where it is, one
    // that also trashes it, one that is stale, one for a proposal to edit, and the
    // calls an app from before moves makes.
    let other = json!({
        "notes": [{ "note_id": "note_other01", "expected_version": 1, "meta": "bmV3" }],
        "settle_move": accept("prop_m")
    });
    let batch = "/api/v1/notes/batch";
    let refused = [
        v.as_person(Method::POST, batch, Some(other)).await,
        v.settle_with(json!({ "trashed": true }), accept("prop_m"))
            .await,
        v.settle_with(
            json!({ "meta": "bmV3", "expected_version": 9 }),
            accept("prop_m"),
        )
        .await,
        v.settle(accept("prop_edit")).await,
        v.as_person(
            Method::POST,
            "/api/v1/proposals/prop_m/accept",
            Some(json!({})),
        )
        .await,
    ];
    for (n, (status, body)) in refused.iter().enumerate() {
        assert!(status.is_client_error(), "{n}: {body}");
    }
    assert_eq!(v.version().await, 1);
    assert_eq!(v.events("prop_m").await.len(), 1);

    let (first, second) = tokio::join!(v.settle(accept("prop_m")), v.settle(accept("prop_m")));
    let landed = [&first, &second]
        .into_iter()
        .filter(|(s, _)| *s == StatusCode::OK)
        .count();
    assert_eq!(landed, 1, "{first:?} {second:?}");
    let (_, again) = v.settle(accept("prop_m")).await;
    assert_eq!(again["details"]["already_settled"], true, "{again}");
    assert_eq!(v.version().await, 2);

    let row = v.listed("resolved", "prop_m").await.unwrap();
    assert_eq!(row["auto_accepted"], false);
    assert_eq!(row["move"], json!({ "undo_meta": UNDO }));
    // A person's own review is announced to nobody.
    let event = v.events("prop_m").await.pop().unwrap();
    assert_eq!(event["type"], "proposal.resolved");
    assert!(event.get("bridge_id").is_none(), "{event}");
}

/// An undo takes back the accept it names and no other, for ten seconds, and not
/// once the shared key has moved on.
#[tokio::test]
async fn an_undone_move_waits_again() {
    let v = Vault::new().await;
    v.file("prop_m", json!({})).await;
    v.settle(accept("prop_m")).await;
    // The call an app from before moves makes would put nothing back.
    let old_app = "/api/v1/proposals/prop_m/undo";
    let (status, _) = v.as_person(Method::POST, old_app, None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let other = undo("prop_m", &json!("2026-01-01T00:00:00Z"));
    let (_, late) = v.settle(other).await;
    assert_eq!(late["details"]["already_settled"], true, "{late}");
    let row = v.listed("resolved", "prop_m").await.unwrap();
    let (status, body) = v.settle(undo("prop_m", &row["resolved_at"])).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let row = v.listed("pending", "prop_m").await.unwrap();
    assert_eq!(row["move"], json!({}));

    for sql in [
        "UPDATE proposals SET resolved_at = '2026-01-01T00:00:00Z'",
        "UPDATE accounts SET shared_key_version = 2",
    ] {
        let v = Vault::new().await;
        v.file("prop_m", json!({})).await;
        v.settle(accept("prop_m")).await;
        v.sql(sql).await;
        let row = v.listed("resolved", "prop_m").await.unwrap();
        let (status, body) = v.settle(undo("prop_m", &row["resolved_at"])).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{sql}: {body}");
        assert_eq!(v.version().await, 2, "{sql}");
    }
}
