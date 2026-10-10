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
