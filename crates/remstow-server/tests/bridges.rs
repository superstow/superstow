//! A bridge from request to revocation, with the real crypto on both sides:
//! the test plays the bridge (its key pair, opening its wrap) and the browser
//! (deriving the shared key, sealing it to the bridge).

use std::net::{IpAddr, Ipv4Addr, SocketAddr};

use axum::{
    body::Body,
    extract::ConnectInfo,
    http::{header, Method, Request, StatusCode},
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use http_body_util::BodyExt;
use remstow_core::{
    ad::ad_for_bridge_wrap,
    bridge_wrap::{fingerprint, open_sealed, seal_to, BridgeKeyPair},
};
use remstow_db::pool::test_pool;
use remstow_server::{build_router, AppState};
use serde_json::{json, Value};
use tower::ServiceExt;

const FAKE_HASH: &str = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";

enum Auth<'a> {
    None,
    Session(&'a str),
    Bridge(&'a str),
}

async fn send(
    app: &axum::Router,
    method: Method,
    uri: &str,
    auth: Auth<'_>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut req = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json");
    match auth {
        Auth::None => {}
        Auth::Session(t) => req = req.header(header::AUTHORIZATION, format!("Bearer {t}")),
        Auth::Bridge(t) => req = req.header(header::AUTHORIZATION, format!("Bridge {t}")),
    }
    let mut req = req
        .body(body.map_or_else(Body::empty, |b| Body::from(b.to_string())))
        .unwrap();
    req.extensions_mut().insert(ConnectInfo(SocketAddr::new(
        IpAddr::V4(Ipv4Addr::LOCALHOST),
        9,
    )));
    let res = app.clone().oneshot(req).await.unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn signup(app: &axum::Router) -> (String, String) {
    let kdf = json!({ "algorithm": "argon2id", "v": 19, "t": 2, "m": 19456, "p": 1,
                      "salt": "AAAAAAAAAAAAAAAAAAAAAA==" });
    let (_, body) = send(
        app,
        Method::POST,
        "/api/v1/auth/signup",
        Auth::None,
        Some(json!({ "passphrase_hash": FAKE_HASH, "kdf_params": kdf })),
    )
    .await;
    let token = body["bearer_token"].as_str().unwrap().to_string();
    let account = body["account"]["account_id"].as_str().unwrap().to_string();
    send(
        app,
        Method::PUT,
        "/api/v1/account/key-wraps/passphrase",
        Auth::Session(&token),
        Some(json!({ "wrapped_key": "dGVzdC13cmFw", "kdf_params": kdf })),
    )
    .await;
    (token, account)
}

/// Create a note at a level. Shared notes are sealed under shared key v1.
async fn note(app: &axum::Router, session: &str, id: &str, access: &str) {
    let seal_key = if access == "private" { 0 } else { 1 };
    let (status, body) = send(
        app,
        Method::POST,
        "/api/v1/notes",
        Auth::Session(session),
        Some(json!({
            "note_id": id, "meta": "bWV0YQ", "access": access, "seal_key": seal_key,
            "initial_snapshot": { "payload": "Ym9keQ", "nonce": "", "associated_data": "", "op_count": 0 },
            "initial_ops": []
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
}

async fn paid_until_2099(db: &remstow_db::DbPool, account: &str) {
    sqlx::query(
        "UPDATE accounts SET paid_through_at = '2099-01-01T00:00:00Z' WHERE account_id = ?",
    )
    .bind(account)
    .execute(db)
    .await
    .unwrap();
}

/// Request, approve and collect: returns the bridge's key pair and token.
async fn approved_bridge(
    app: &axum::Router,
    session: &str,
    account: &str,
) -> (BridgeKeyPair, String) {
    let pair = BridgeKeyPair::generate();
    let public = URL_SAFE_NO_PAD.encode(pair.public);
    let (status, created) = send(
        app,
        Method::POST,
        "/api/v1/bridge/requests",
        Auth::None,
        Some(json!({ "public_key": public, "label": "test laptop" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let fp = created["fingerprint"].as_str().unwrap().to_string();
    assert_eq!(fp, fingerprint(&pair.public));

    // The browser finds the request by the code and checks the key itself.
    let (_, found) = send(
        app,
        Method::GET,
        &format!("/api/v1/bridges/requests?fingerprint={fp}"),
        Auth::Session(session),
        None,
    )
    .await;
    let relayed: [u8; 32] = URL_SAFE_NO_PAD
        .decode(found[0]["public_key"].as_str().unwrap())
        .unwrap()
        .try_into()
        .unwrap();
    assert_eq!(fingerprint(&relayed), fp);
    let wrap = seal_to(&relayed, &[0x5a; 32], &ad_for_bridge_wrap(account, 1)).unwrap();
    let request_id = created["request_id"].as_str().unwrap();
    let (status, _) = send(
        app,
        Method::POST,
        &format!("/api/v1/bridges/requests/{request_id}/approve"),
        Auth::Session(session),
        Some(json!({ "wrapped_shared_key": wrap, "shared_key_version": 1 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let poll = |secret: &str| json!({ "poll_secret": secret });
    let secret = created["poll_secret"].as_str().unwrap();
    // Someone without the secret learns nothing.
    let (status, _) = send(
        app,
        Method::POST,
        &format!("/api/v1/bridge/requests/{request_id}/poll"),
        Auth::None,
        Some(poll("WRONGSECRETWRONGSECRETWRONGSECRE")),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (_, polled) = send(
        app,
        Method::POST,
        &format!("/api/v1/bridge/requests/{request_id}/poll"),
        Auth::None,
        Some(poll(secret)),
    )
    .await;
    assert_eq!(polled["status"], json!("approved"));
    // The token is handed over once.
    let (status, _) = send(
        app,
        Method::POST,
        &format!("/api/v1/bridge/requests/{request_id}/poll"),
        Auth::None,
        Some(poll(secret)),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    (pair, polled["token"].as_str().unwrap().to_string())
}

#[tokio::test]
async fn a_bridge_reads_shared_notes_and_nothing_private() {
    let app = build_router(AppState::for_tests(test_pool().await));
    let (session, account) = signup(&app).await;
    note(&app, &session, "note_private01", "private").await;
    note(&app, &session, "note_shared01", "shared").await;
    let (pair, token) = approved_bridge(&app, &session, &account).await;

    // Its session hands back the wrap, which only it can open.
    let (_, me) = send(
        &app,
        Method::GET,
        "/api/v1/bridge/session",
        Auth::Bridge(&token),
        None,
    )
    .await;
    let opened = open_sealed(
        &pair,
        me["wrapped_shared_key"].as_str().unwrap(),
        &ad_for_bridge_wrap(&account, 1),
    )
    .unwrap();
    assert_eq!(&opened[..], &[0x5a; 32]);

    let (_, notes) = send(
        &app,
        Method::GET,
        "/api/v1/bridge/notes",
        Auth::Bridge(&token),
        None,
    )
    .await;
    let ids: Vec<&str> = notes
        .as_array()
        .unwrap()
        .iter()
        .map(|n| n["note_id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, vec!["note_shared01"]);
    let (status, head) = send(
        &app,
        Method::GET,
        "/api/v1/bridge/notes/note_shared01",
        Auth::Bridge(&token),
        None,
    )
    .await;
    assert_eq!(
        (status, head["seal_key"].clone()),
        (StatusCode::OK, json!(1))
    );
    let (status, _) = send(
        &app,
        Method::GET,
        "/api/v1/bridge/notes/note_private01",
        Auth::Bridge(&token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // A bridge token is not a session, and a session is not a bridge token.
    let (status, _) = send(
        &app,
        Method::GET,
        "/api/v1/account/notes",
        Auth::Session(&token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = send(
        &app,
        Method::GET,
        "/api/v1/bridge/notes",
        Auth::Bridge(&session),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn revoking_stops_the_bridge_and_rotation_must_cover_the_rest() {
    let db = test_pool().await;
    let app = build_router(AppState::for_tests(db.clone()));
    let (session, account) = signup(&app).await;
    // Two bridges at once is a paid-plan thing.
    paid_until_2099(&db, &account).await;
    note(&app, &session, "note_shared02", "shared").await;
    let (_, first) = approved_bridge(&app, &session, &account).await;
    let (_, second) = approved_bridge(&app, &session, &account).await;

    let (_, bridges) = send(
        &app,
        Method::GET,
        "/api/v1/bridges",
        Auth::Session(&session),
        None,
    )
    .await;
    assert_eq!(bridges.as_array().unwrap().len(), 2);
    let first_id = first.split('.').next().unwrap();
    let second_id = second.split('.').next().unwrap();
    let (status, _) = send(
        &app,
        Method::DELETE,
        &format!("/api/v1/bridges/{first_id}"),
        Auth::Session(&session),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = send(
        &app,
        Method::GET,
        "/api/v1/bridge/notes",
        Auth::Bridge(&first),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // Rotating without re-sealing the shared note, or without a wrap for the
    // remaining bridge, is refused.
    let (_, head) = send(
        &app,
        Method::GET,
        "/api/v1/notes/note_shared02",
        Auth::Session(&session),
        None,
    )
    .await;
    let reseal = json!({
        "note_id": "note_shared02", "expected_version": 1, "meta": "bmV3", "seal_key": 2,
        "snapshot": { "snapshot_id": "snap_rot01", "payload": "bmV3Ym9keQ",
                      "previous_snapshot_id": head["snapshot_id"] }
    });
    for (notes, wraps) in [
        (
            json!([]),
            json!([{ "pairing_id": second_id, "wrapped_shared_key": "d3JhcA" }]),
        ),
        (json!([reseal.clone()]), json!([])),
    ] {
        let (status, body) = send(
            &app,
            Method::POST,
            "/api/v1/notes/batch",
            Auth::Session(&session),
            Some(
                json!({ "notes": notes, "rotation": { "shared_key_version": 2, "wraps": wraps } }),
            ),
        )
        .await;
        assert!(status.is_client_error(), "{status} {body}");
    }
    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/notes/batch",
        Auth::Session(&session),
        Some(json!({
            "notes": [reseal],
            "rotation": { "shared_key_version": 2,
                          "wraps": [{ "pairing_id": second_id, "wrapped_shared_key": "d3JhcA" }] }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (_, me) = send(
        &app,
        Method::GET,
        "/api/v1/bridge/session",
        Auth::Bridge(&second),
        None,
    )
    .await;
    assert_eq!(me["shared_key_version"], json!(2));
    let (_, account_view) = send(
        &app,
        Method::GET,
        "/api/v1/account",
        Auth::Session(&session),
        None,
    )
    .await;
    assert_eq!(account_view["shared_key_version"], json!(2));
}

#[tokio::test]
async fn trusted_edits_land_and_everything_else_waits_for_review() {
    let app = build_router(AppState::for_tests(test_pool().await));
    let (session, account) = signup(&app).await;
    note(&app, &session, "note_trusted01", "trusted").await;
    note(&app, &session, "note_shared03", "shared").await;
    note(&app, &session, "note_private02", "private").await;
    let (_, token) = approved_bridge(&app, &session, &account).await;
    let head = |id: &'static str| {
        let app = app.clone();
        let token = token.clone();
        async move {
            let (_, h) = send(
                &app,
                Method::GET,
                &format!("/api/v1/bridge/notes/{id}"),
                Auth::Bridge(&token),
                None,
            )
            .await;
            h["snapshot_id"].as_str().unwrap().to_string()
        }
    };
    let propose = |body: Value| {
        let app = app.clone();
        let token = token.clone();
        async move {
            send(
                &app,
                Method::POST,
                "/api/v1/bridge/proposals",
                Auth::Bridge(&token),
                Some(body),
            )
            .await
        }
    };
    let edit = |id: &str, pid: &str, base: &str| {
        json!({
            "proposal_id": pid, "target_note_id": id, "base_snapshot_id": base,
            "body": "Ym9keQ", "meta": "bWV0YQ", "seal_key": 1, "model": "test-model",
            "apply": { "snapshot_id": format!("snap_{pid}"), "payload": "bmV3" }
        })
    };

    // A trusted note whose head the agent read: lands.
    let base = head("note_trusted01").await;
    let (status, body) = propose(edit("note_trusted01", "prop_t1", &base)).await;
    assert_eq!(
        (status, body["status"].clone()),
        (StatusCode::CREATED, json!("applied")),
        "{body}"
    );
    assert_eq!(head("note_trusted01").await, "snap_prop_t1");

    // The same base again is now stale: it waits.
    let (_, body) = propose(edit("note_trusted01", "prop_t2", &base)).await;
    assert_eq!(body["status"], json!("pending"));

    // A shared note never lands directly.
    let base = head("note_shared03").await;
    let (_, body) = propose(edit("note_shared03", "prop_s1", &base)).await;
    assert_eq!(body["status"], json!("pending"));

    // A readable summary or prompt is refused: those travel sealed in meta.
    let mut leaky = edit("note_shared03", "prop_l1", &base);
    leaky["prompt_hint"] = json!("the agent's words about the note");
    let (status, _) = propose(leaky).await;
    assert!(status.is_client_error(), "{status}");

    // A private note is not there at all.
    let (status, _) = propose(edit("note_private02", "prop_p1", "x")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Sealed under the wrong key version: refused, so the bridge refetches.
    let mut wrong = edit("note_shared03", "prop_w1", &base);
    wrong["seal_key"] = json!(7);
    let (status, _) = propose(wrong).await;
    assert_eq!(status, StatusCode::CONFLICT);

    // A new note the bridge places in a trusted folder lands as a trusted note.
    let (_, body) = propose(json!({
        "proposal_id": "prop_n1", "body": "Ym9keQ", "meta": "bWV0YQ", "seal_key": 1,
        "apply": { "snapshot_id": "snap_n1", "payload": "bmV3", "note_id": "note_new01", "note_meta": "bWV0YQ" }
    }))
    .await;
    assert_eq!(body["status"], json!("applied"));
    let (_, shared) = send(
        &app,
        Method::GET,
        "/api/v1/bridge/notes",
        Auth::Bridge(&token),
        None,
    )
    .await;
    assert!(shared.to_string().contains("note_new01"));

    // The queue shows the pending ones, with their key and sealed metadata.
    let (_, pending) = send(
        &app,
        Method::GET,
        "/api/v1/account/proposals?status=pending",
        Auth::Session(&session),
        None,
    )
    .await;
    let ids: Vec<&str> = pending
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["proposal_id"].as_str().unwrap())
        .collect();
    assert_eq!(ids.len(), 2, "{pending}");
    assert!(ids.contains(&"prop_t2") && ids.contains(&"prop_s1"));
    assert_eq!(pending[0]["seal_key"], json!(1));
    assert_eq!(pending[0]["meta"], json!("bWV0YQ"));
}

#[tokio::test]
async fn a_body_under_the_wrong_key_and_sharing_before_a_rotation_are_refused() {
    let app = build_router(AppState::for_tests(test_pool().await));
    let (session, account) = signup(&app).await;
    note(&app, &session, "note_private03", "private").await;
    let (_, head) = send(
        &app,
        Method::GET,
        "/api/v1/notes/note_private03",
        Auth::Session(&session),
        None,
    )
    .await;
    let patch = |seal_key: i64| {
        json!({
            "previous_snapshot_id": head["snapshot_id"],
            "snapshot": { "snapshot_id": format!("snap_k{seal_key}"), "payload": "bmV3",
                          "nonce": "", "associated_data": "", "op_count": 0, "seal_key": seal_key },
            "ops": []
        })
    };
    // Sealed under a shared key, but the note is private: refused, not stored.
    let (status, _) = send(
        &app,
        Method::PATCH,
        "/api/v1/notes/note_private03",
        Auth::Session(&session),
        Some(patch(1)),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, _) = send(
        &app,
        Method::PATCH,
        "/api/v1/notes/note_private03",
        Auth::Session(&session),
        Some(patch(0)),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // A revoked bridge still holds key v1 until the key rotates: nothing new
    // may be sealed under v1 meanwhile.
    let (_, token) = approved_bridge(&app, &session, &account).await;
    let bridge_id = token.split('.').next().unwrap().to_string();
    send(
        &app,
        Method::DELETE,
        &format!("/api/v1/bridges/{bridge_id}"),
        Auth::Session(&session),
        None,
    )
    .await;
    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/notes",
        Auth::Session(&session),
        Some(json!({
            "note_id": "note_shared09", "meta": "bWV0YQ", "access": "shared", "seal_key": 1,
            "initial_snapshot": { "payload": "Ym9keQ", "nonce": "", "associated_data": "", "op_count": 0 },
            "initial_ops": []
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["details"]["rotation_owed"], json!(true));
}

/// Direct writes need paid time. Without it a trusted write waits for review
/// like a shared one, and nothing about the note or its level changes. A
/// server without plans has them for everyone: see the test above that runs
/// with limits off.
#[tokio::test]
async fn trusted_writes_land_only_with_paid_time() {
    let db = test_pool().await;
    let mut state = AppState::for_tests(db.clone());
    state.engine = state.engine.clone().with_plan_limits(true);
    let app = build_router(state);
    let (session, account) = signup(&app).await;
    note(&app, &session, "note_trusted04", "trusted").await;
    let (_, token) = approved_bridge(&app, &session, &account).await;
    let head = || {
        let app = app.clone();
        let token = token.clone();
        async move {
            let (_, h) = send(
                &app,
                Method::GET,
                "/api/v1/bridge/notes/note_trusted04",
                Auth::Bridge(&token),
                None,
            )
            .await;
            h["snapshot_id"].as_str().unwrap().to_string()
        }
    };
    let propose = |body: Value| {
        let app = app.clone();
        let token = token.clone();
        async move {
            let (status, res) = send(
                &app,
                Method::POST,
                "/api/v1/bridge/proposals",
                Auth::Bridge(&token),
                Some(body),
            )
            .await;
            assert_eq!(status, StatusCode::CREATED, "{res}");
            res["status"].as_str().unwrap().to_string()
        }
    };
    let edit = |pid: &str, base: &str| {
        json!({
            "proposal_id": pid, "target_note_id": "note_trusted04", "base_snapshot_id": base,
            "body": "Ym9keQ", "meta": "bWV0YQ", "seal_key": 1,
            "apply": { "snapshot_id": format!("snap_{pid}"), "payload": "bmV3" }
        })
    };
    let new_note = |pid: &str, note_id: &str| {
        json!({
            "proposal_id": pid, "body": "Ym9keQ", "meta": "bWV0YQ", "seal_key": 1,
            "apply": {
                "snapshot_id": format!("snap_{pid}"), "payload": "bmV3",
                "note_id": note_id, "note_meta": "bWV0YQ"
            }
        })
    };
    let listed = |note_id: &'static str| {
        let app = app.clone();
        let token = token.clone();
        async move {
            let (_, notes) = send(
                &app,
                Method::GET,
                "/api/v1/bridge/notes",
                Auth::Bridge(&token),
                None,
            )
            .await;
            notes.to_string().contains(note_id)
        }
    };

    // Free: both wait, and the vault has not changed.
    let base = head().await;
    assert_eq!(propose(edit("prop_free1", &base)).await, "pending");
    assert_eq!(head().await, base);
    assert_eq!(
        propose(new_note("prop_free2", "note_free01")).await,
        "pending"
    );
    assert!(!listed("note_free01").await);

    // Paid: both land.
    paid_until_2099(&db, &account).await;
    assert_eq!(propose(edit("prop_paid1", &base)).await, "applied");
    let base = head().await;
    assert_eq!(base, "snap_prop_paid1");
    assert_eq!(
        propose(new_note("prop_paid2", "note_paid01")).await,
        "applied"
    );
    assert!(listed("note_paid01").await);

    // Paid time ran out: back to review, and the note keeps its level.
    sqlx::query(
        "UPDATE accounts SET paid_through_at = '2020-01-01T00:00:00Z' WHERE account_id = ?",
    )
    .bind(&account)
    .execute(&db)
    .await
    .unwrap();
    assert_eq!(propose(edit("prop_lapsed1", &base)).await, "pending");
    assert_eq!(head().await, base);
    assert_eq!(
        propose(new_note("prop_lapsed2", "note_lapsed1")).await,
        "pending"
    );
    let (_, notes) = send(
        &app,
        Method::GET,
        "/api/v1/bridge/notes",
        Auth::Bridge(&token),
        None,
    )
    .await;
    let kept = notes
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["note_id"] == "note_trusted04")
        .unwrap();
    assert_eq!(kept["access"], json!("trusted"));
}

#[tokio::test]
async fn the_free_plan_connects_one_bridge() {
    let mut state = AppState::for_tests(test_pool().await);
    state.engine = state.engine.clone().with_plan_limits(true);
    let app = build_router(state);
    let (session, account) = signup(&app).await;
    approved_bridge(&app, &session, &account).await;
    let pair = BridgeKeyPair::generate();
    let (_, created) = send(
        &app,
        Method::POST,
        "/api/v1/bridge/requests",
        Auth::None,
        Some(json!({ "public_key": URL_SAFE_NO_PAD.encode(pair.public), "label": "second" })),
    )
    .await;
    let wrap = seal_to(&pair.public, &[1; 32], &ad_for_bridge_wrap(&account, 1)).unwrap();
    let (status, body) = send(
        &app,
        Method::POST,
        &format!(
            "/api/v1/bridges/requests/{}/approve",
            created["request_id"].as_str().unwrap()
        ),
        Auth::Session(&session),
        Some(json!({ "wrapped_shared_key": wrap, "shared_key_version": 1 })),
    )
    .await;
    assert_eq!(status, StatusCode::PAYMENT_REQUIRED, "{body}");
    assert_eq!(body["code"], json!("quota_exceeded"));
}

/// A request id is found only with the code, but deny used to need nothing
/// else: any signed-in account could deny requests in bulk. It now shares
/// find's budget. The source IP shown on the approve page is personal data,
/// held only while the request waits.
#[tokio::test]
async fn deny_is_rate_limited_and_the_source_ip_lives_only_while_pending() {
    use std::{sync::Arc, time::Duration};

    let db = test_pool().await;
    let mut state = AppState::for_tests(db.clone());
    state.bridge_find_limiter = Arc::new(remstow_server::rate_limit::RateLimiter::new(
        2,
        Duration::from_secs(60),
    ));
    let app = build_router(state);
    let (session_a, account_a) = signup(&app).await;
    let (session_b, _) = signup(&app).await;

    let pair = BridgeKeyPair::generate();
    let (_, created) = send(
        &app,
        Method::POST,
        "/api/v1/bridge/requests",
        Auth::None,
        Some(json!({ "public_key": URL_SAFE_NO_PAD.encode(pair.public), "label": "a laptop" })),
    )
    .await;
    let request_id = created["request_id"].as_str().unwrap().to_string();
    let (_, found) = send(
        &app,
        Method::GET,
        &format!(
            "/api/v1/bridges/requests?fingerprint={}",
            fingerprint(&pair.public)
        ),
        Auth::Session(&session_a),
        None,
    )
    .await;
    // Anyone who knows the code can look it up, so the address is shown only
    // as its network: enough to spot a stranger's, not to find a home.
    assert_eq!(found[0]["source_ip"], json!("127.0.0.0/24"), "{found}");
    assert!(found[0]["created_at"].is_string());

    // Account B spends its budget on denies, and is then refused.
    let deny = |session: String| {
        let app = app.clone();
        let uri = format!("/api/v1/bridges/requests/{request_id}/deny");
        async move {
            send(&app, Method::POST, &uri, Auth::Session(&session), None)
                .await
                .0
        }
    };
    assert_eq!(deny(session_b.clone()).await, StatusCode::NO_CONTENT);
    assert_eq!(deny(session_b.clone()).await, StatusCode::NOT_FOUND);
    assert_eq!(deny(session_b.clone()).await, StatusCode::TOO_MANY_REQUESTS);

    // Denied: the IP is gone. Approved and collected: gone too.
    approved_bridge(&app, &session_a, &account_a).await;
    let ips: Vec<Option<String>> = sqlx::query_scalar("SELECT source_ip FROM bridge_requests")
        .fetch_all(&db)
        .await
        .unwrap();
    assert_eq!(ips, vec![None, None]);
}

/// Each approval hands a bridge the shared key, so approvals are bounded per
/// account; and the find result says whether a request came from the
/// address the lookup came from (the browser cannot see its own).
#[tokio::test]
async fn approvals_are_rate_limited_and_the_source_is_compared() {
    use std::{sync::Arc, time::Duration};

    let mut state = AppState::for_tests(test_pool().await);
    state.bridge_approve_limiter = Arc::new(remstow_server::rate_limit::RateLimiter::new(
        1,
        Duration::from_secs(3600),
    ));
    let app = build_router(state);
    let (session, account) = signup(&app).await;

    let pair = BridgeKeyPair::generate();
    send(
        &app,
        Method::POST,
        "/api/v1/bridge/requests",
        Auth::None,
        Some(json!({ "public_key": URL_SAFE_NO_PAD.encode(pair.public), "label": "a laptop" })),
    )
    .await;
    let (_, found) = send(
        &app,
        Method::GET,
        &format!(
            "/api/v1/bridges/requests?fingerprint={}",
            fingerprint(&pair.public)
        ),
        Auth::Session(&session),
        None,
    )
    .await;
    assert_eq!(found[0]["from_this_address"], json!(true), "{found}");

    // The same lookup from a browser elsewhere (the proxy names it) is told
    // the request came from another address.
    let mut elsewhere = Request::builder()
        .method(Method::GET)
        .uri(format!(
            "/api/v1/bridges/requests?fingerprint={}",
            fingerprint(&pair.public)
        ))
        .header(header::AUTHORIZATION, format!("Bearer {session}"))
        .header("x-forwarded-for", "198.51.100.7")
        .body(Body::empty())
        .unwrap();
    elsewhere
        .extensions_mut()
        .insert(ConnectInfo(SocketAddr::new(
            IpAddr::V4(Ipv4Addr::LOCALHOST),
            9,
        )));
    let res = app.clone().oneshot(elsewhere).await.unwrap();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    let found_elsewhere: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(
        found_elsewhere[0]["from_this_address"],
        json!(false),
        "{found_elsewhere}"
    );

    approved_bridge(&app, &session, &account).await;
    let (status, _) = send(
        &app,
        Method::POST,
        &format!(
            "/api/v1/bridges/requests/{}/approve",
            found[0]["request_id"].as_str().unwrap()
        ),
        Auth::Session(&session),
        Some(json!({ "wrapped_shared_key": "d3JhcA", "shared_key_version": 1 })),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
}

/// The server cannot see where a bridge put a new note, so it takes the
/// bridge's word only once: the note lands, but it is not trusted for edits
/// until the browser has confirmed its level. An edit before then queues.
#[tokio::test]
async fn an_edit_to_a_bridge_note_the_browser_has_not_confirmed_waits() {
    let app = build_router(AppState::for_tests(test_pool().await));
    let (session, account) = signup(&app).await;
    let (_, token) = approved_bridge(&app, &session, &account).await;
    let propose = |body: Value| {
        let app = app.clone();
        let token = token.clone();
        async move {
            send(
                &app,
                Method::POST,
                "/api/v1/bridge/proposals",
                Auth::Bridge(&token),
                Some(body),
            )
            .await
        }
    };
    let (_, created) = propose(json!({
        "proposal_id": "prop_c1", "body": "Ym9keQ", "meta": "bWV0YQ", "seal_key": 1,
        "apply": { "snapshot_id": "snap_c1", "payload": "bmV3", "note_id": "note_brdg01", "note_meta": "bWV0YQ" }
    }))
    .await;
    assert_eq!(created["status"], json!("applied"), "{created}");

    let (_, edited) = propose(json!({
        "proposal_id": "prop_c2", "target_note_id": "note_brdg01", "base_snapshot_id": "snap_c1",
        "body": "ZWRpdA", "meta": "bWV0YQ", "seal_key": 1,
        "apply": { "snapshot_id": "snap_c2", "payload": "ZWRpdA" }
    }))
    .await;
    assert_eq!(edited["status"], json!("pending"), "{edited}");
}

#[tokio::test]
async fn the_note_list_says_whether_the_browser_has_confirmed_a_level() {
    let app = build_router(AppState::for_tests(test_pool().await));
    let (session, account) = signup(&app).await;
    let (_, token) = approved_bridge(&app, &session, &account).await;
    let (_, created) = send(
        &app,
        Method::POST,
        "/api/v1/bridge/proposals",
        Auth::Bridge(&token),
        Some(json!({
            "proposal_id": "prop_l1", "body": "Ym9keQ", "meta": "bWV0YQ", "seal_key": 1,
            "apply": { "snapshot_id": "snap_l1", "payload": "bmV3", "note_id": "note_brdg02", "note_meta": "bWV0YQ" }
        })),
    )
    .await;
    assert_eq!(created["status"], json!("applied"), "{created}");
    let listed = |app: axum::Router, session: String| async move {
        let (_, list) = send(
            &app,
            Method::GET,
            "/api/v1/account/notes",
            Auth::Session(&session),
            None,
        )
        .await;
        list.as_array()
            .and_then(|l| {
                l.iter()
                    .find(|n| n["note_id"] == json!("note_brdg02"))
                    .cloned()
            })
            .unwrap_or_else(|| panic!("the bridge note is not listed: {list}"))
    };
    let note = listed(app.clone(), session.clone()).await;
    assert_eq!(note["level_confirmed"], json!(false), "{note}");

    // A level written with `level_confirmed: false` keeps the note held; one
    // written without it confirms the note.
    for (flag, want) in [(Some(false), false), (None, true)] {
        let version = listed(app.clone(), session.clone()).await["meta_version"].clone();
        let mut change =
            json!({ "note_id": "note_brdg02", "expected_version": version, "access": "trusted" });
        if let Some(flag) = flag {
            change["level_confirmed"] = json!(flag);
        }
        let (status, body) = send(
            &app,
            Method::POST,
            "/api/v1/notes/batch",
            Auth::Session(&session),
            Some(json!({ "notes": [change] })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let note = listed(app.clone(), session.clone()).await;
        assert_eq!(note["level_confirmed"], json!(want), "{note}");
    }
}
