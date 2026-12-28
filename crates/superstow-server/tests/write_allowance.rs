//! The daily allowance on bytes written, on a server with plans.

mod common;

use std::sync::Arc;

use axum::http::{header, Method, StatusCode};
use common::*;
use serde_json::{json, Value};
use superstow_db::{pool::test_pool, DbPool};
use superstow_server::{build_router, write_allowance::WriteAllowance, AppState};
use tower::ServiceExt;

const FREE: u64 = 40_000;
const PAID: u64 = 120_000;
/// One save's sealed body: a few fit in the free allowance.
const BODY: usize = 8_000;

async fn app_with(plan_limits: bool, free: u64, paid: u64) -> (axum::Router, DbPool) {
    let db = test_pool().await;
    let mut state = AppState::for_tests(db.clone());
    state.engine = state.engine.clone().with_plan_limits(plan_limits);
    state.write_allowance = Arc::new(WriteAllowance::new(free, paid));
    (build_router(state), db)
}

/// Save bodies of one size over the note until one is refused, or `most` have
/// landed. Returns how many landed.
async fn saves_until_refused(
    app: &axum::Router,
    session: &str,
    note: &Value,
    most: usize,
) -> usize {
    let uri = format!("/api/v1/notes/{}", note["note_id"].as_str().unwrap());
    for landed in 0..most {
        let (_, head) = send(app, Method::GET, &uri, Auth::Session(session), None).await;
        let next = superstow_crypto::new_snapshot_id();
        let req = request(
            Method::PATCH,
            &uri,
            Auth::Session(session),
            Some(json!({
                "snapshot": { "snapshot_id": next, "payload": "a".repeat(BODY), "nonce": "", "associated_data": "", "op_count": 1 },
                "ops": [],
                "previous_snapshot_id": head["snapshot_id"],
            })),
        );
        let res = app.clone().oneshot(req).await.unwrap();
        if res.status() == StatusCode::OK {
            continue;
        }
        assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
        let wait: u64 = res.headers()[header::RETRY_AFTER]
            .to_str()
            .unwrap()
            .parse()
            .unwrap();
        assert!((86_000..=86_400).contains(&wait), "{wait}");
        let body = read_json(res.into_body()).await;
        assert_eq!(body["code"], json!("rate_limited"));
        assert_eq!(
            body["details"],
            json!({ "retry_after_secs": wait, "limit": "daily_writes" })
        );
        // Nothing of it was stored.
        let (_, kept) = send(app, Method::GET, &uri, Auth::Session(session), None).await;
        assert_eq!(kept["snapshot_id"], head["snapshot_id"]);
        return landed;
    }
    most
}

/// Saves of the same size never pass the storage limit, so the allowance is
/// what stops them: the account's own, its plan's, and none without plans.
#[tokio::test]
async fn saves_of_one_size_stop_at_the_accounts_daily_allowance() {
    let (app, db) = app_with(true, FREE, PAID).await;
    let mine = signup_with_door(&app).await;
    let note = create_note(&app, &mine.session).await;
    assert_eq!(
        saves_until_refused(&app, &mine.session, &note, 100).await,
        4
    );

    // Another account has its own. A request that fails still spends: one
    // that is not JSON leaves room for one save fewer.
    let other = signup_with_door(&app).await;
    let theirs = create_note(&app, &other.session).await;
    let junk = json!("x".repeat(BODY));
    let (status, _) = send(
        &app,
        Method::POST,
        "/api/v1/notes",
        Auth::Session(&other.session),
        Some(junk),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(
        saves_until_refused(&app, &other.session, &theirs, 100).await,
        3
    );

    // Paid time gives more, at once.
    paid_until_2099(&db, &mine.account).await;
    assert_eq!(
        saves_until_refused(&app, &mine.session, &note, 100).await,
        13
    );

    let (app, _) = app_with(false, 0, 0).await;
    let own = signup_with_door(&app).await;
    let note = create_note(&app, &own.session).await;
    assert_eq!(saves_until_refused(&app, &own.session, &note, 20).await, 20);
}

/// Every route that stores what it is sent, from a browser or a bridge, spends
/// the account's allowance: with none left, each refuses.
#[tokio::test]
async fn every_route_that_stores_content_spends_the_allowance() {
    let (app, _) = app_with(true, 0, 0).await;
    let Signup { session, account } = signup_with_door(&app).await;
    let (_, token) = approved_bridge(&app, &session, &account).await;
    for (method, uri, bridge) in [
        (Method::POST, "/api/v1/notes", false),
        (Method::PATCH, "/api/v1/notes/note_any", false),
        (Method::POST, "/api/v1/notes/batch", false),
        (Method::POST, "/api/v1/proposals/prop_any/accept", false),
        (Method::POST, "/api/v1/proposals/prop_any/reject", false),
        (Method::POST, "/api/v1/bridge/proposals", true),
    ] {
        let auth = if bridge {
            Auth::Bridge(&token)
        } else {
            Auth::Session(&session)
        };
        let (status, body) = send(&app, method, uri, auth, Some(json!({}))).await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{uri}: {body}");
        assert_eq!(body["details"]["limit"], json!("daily_writes"), "{uri}");
    }
}
