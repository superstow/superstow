//! The daily allowance on bytes written, on a server with plans.

mod common;

use std::sync::Arc;

use axum::http::{header, Method, StatusCode};
use common::*;
use serde_json::{json, Value};
use superstow_db::{pool::test_pool, DbPool};
use superstow_server::{
    build_router,
    write_allowance::{Limits, Purpose, WriteAllowance},
    AppState,
};
use tower::ServiceExt;

const FREE: u64 = 40_000;
const PAID: u64 = 120_000;
/// The details' `limit` when the account has sent its own share, and when the
/// pool free accounts draw from is empty.
const ACCOUNT: &str = "daily_writes";
const POOL: &str = "shared_daily_writes";
/// One save's sealed body: a few fit in the free allowance.
const BODY: usize = 8_000;

/// More than any test sends.
const PLENTY: u64 = 1 << 30;

/// Saves limited to `FREE` and `PAID`, all of it the account's own.
fn small(_: Purpose) -> Limits {
    Limits {
        own: FREE,
        free: FREE,
        paid: PAID,
    }
}

fn same(own: u64, all: u64) -> Limits {
    Limits {
        own,
        free: all,
        paid: all,
    }
}

async fn app_with(
    plan_limits: bool,
    limits: impl Fn(Purpose) -> Limits,
    pool: u64,
) -> (axum::Router, DbPool) {
    let db = test_pool().await;
    let mut state = AppState::for_tests(db.clone());
    state.engine = state.engine.clone().with_plan_limits(plan_limits);
    state.write_allowance = Arc::new(WriteAllowance::new(limits, pool));
    (build_router(state), db)
}

/// Save bodies of one size over the note until one is refused, or `most` have
/// landed. Returns how many landed. `limit` is the one that refuses.
async fn saves_until_refused(
    app: &axum::Router,
    session: &str,
    note: &Value,
    most: usize,
    limit: &str,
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
            json!({ "retry_after_secs": wait, "limit": limit })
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
    let (app, db) = app_with(true, small, 0).await;
    let mine = signup_with_door(&app).await;
    let note = create_note(&app, &mine.session).await;
    assert_eq!(
        saves_until_refused(&app, &mine.session, &note, 100, ACCOUNT).await,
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
        saves_until_refused(&app, &other.session, &theirs, 100, ACCOUNT).await,
        3
    );

    // Paid time gives more, at once.
    paid_until_2099(&db, &mine.account).await;
    assert_eq!(
        saves_until_refused(&app, &mine.session, &note, 100, ACCOUNT).await,
        13
    );

    let (app, _) = app_with(false, |_| same(0, 0), 0).await;
    let own = signup_with_door(&app).await;
    let note = create_note(&app, &own.session).await;
    assert_eq!(
        saves_until_refused(&app, &own.session, &note, 20, ACCOUNT).await,
        20
    );
}

/// Past its own part, a free account draws from a pool all free accounts
/// share. One that empties it leaves every other its own part, and paid
/// accounts everything.
#[tokio::test]
async fn an_empty_pool_leaves_each_account_its_own_part() {
    let limits = |_| Limits {
        own: 20_000,
        free: PLENTY,
        paid: PAID,
    };
    let (app, db) = app_with(true, limits, 30_000).await;
    let flood = signup_with_door(&app).await;
    let note = create_note(&app, &flood.session).await;
    let landed = saves_until_refused(&app, &flood.session, &note, 100, POOL).await;
    assert_eq!(landed, 5);

    let mine = signup_with_door(&app).await;
    let note = create_note(&app, &mine.session).await;
    let landed = saves_until_refused(&app, &mine.session, &note, 100, POOL).await;
    assert_eq!(landed, 2);

    paid_until_2099(&db, &mine.account).await;
    let landed = saves_until_refused(&app, &mine.session, &note, 100, ACCOUNT).await;
    assert_eq!(landed, 13);
}

/// Every route that stores what it is sent, from a browser or a bridge, spends
/// the account's allowance for what it is for, and only that one: with none
/// left it refuses, and the routes for anything else still answer. So neither
/// an agent nor a run of saves can keep the person from un-sharing, deleting
/// or moving to a new key.
#[tokio::test]
async fn every_route_that_stores_content_spends_only_its_own_allowance() {
    for spent in [Purpose::Save, Purpose::Vault, Purpose::Proposal] {
        let limits = |purpose| {
            if purpose == spent {
                same(0, 0)
            } else {
                same(PLENTY, PLENTY)
            }
        };
        let (app, _) = app_with(true, limits, 0).await;
        let Signup { session, account } = signup_with_door(&app).await;
        let (_, token) = approved_bridge(&app, &session, &account).await;
        for (method, uri, purpose) in [
            (Method::POST, "/api/v1/notes", Purpose::Save),
            (Method::PATCH, "/api/v1/notes/note_any", Purpose::Save),
            (Method::POST, "/api/v1/notes/batch", Purpose::Vault),
            (
                Method::POST,
                "/api/v1/proposals/prop_any/accept",
                Purpose::Save,
            ),
            (
                Method::POST,
                "/api/v1/proposals/prop_any/reject",
                Purpose::Save,
            ),
            (Method::POST, "/api/v1/bridge/proposals", Purpose::Proposal),
        ] {
            let auth = if purpose == Purpose::Proposal {
                Auth::Bridge(&token)
            } else {
                Auth::Session(&session)
            };
            let (status, body) = send(&app, method, uri, auth, Some(json!({}))).await;
            assert_eq!(
                status == StatusCode::TOO_MANY_REQUESTS,
                purpose == spent,
                "{uri} with {spent:?} spent: {status} {body}"
            );
        }
    }
}
