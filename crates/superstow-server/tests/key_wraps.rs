//! Integration tests for key wraps, change-passphrase and the stored login
//! hash.
//!
//! Each test builds a fresh in-memory db + router and drives it via
//! `tower::ServiceExt::oneshot`. No TCP socket is opened.

use std::net::{IpAddr, Ipv4Addr, SocketAddr};

use axum::{
    body::Body,
    extract::ConnectInfo,
    http::{header, Method, Request, StatusCode},
};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use superstow_db::pool::test_pool;
use superstow_server::{build_router, AppState};
use tower::ServiceExt;

const HASH: &str = "1111111111111111111111111111111111111111111111111111111111111111";
const NEW_HASH: &str = "2222222222222222222222222222222222222222222222222222222222222222";
const WRONG_HASH: &str = "9999999999999999999999999999999999999999999999999999999999999999";

/// The shared request and response fixtures (see the file's own comment).
fn fixtures() -> Value {
    serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../fixtures/wire/key-wraps.json"
    )))
    .expect("fixture parses")
}

fn req(method: Method, uri: &str, body: Option<Value>, token: Option<&str>) -> Request<Body> {
    let mut b = Request::builder().method(method).uri(uri);
    if body.is_some() {
        b = b.header(header::CONTENT_TYPE, "application/json");
    }
    if let Some(t) = token {
        b = b.header(header::AUTHORIZATION, format!("Bearer {t}"));
    }
    let mut req = b
        .body(body.map_or_else(Body::empty, |v| Body::from(v.to_string())))
        .unwrap();
    req.extensions_mut().insert(ConnectInfo(SocketAddr::new(
        IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
        12345,
    )));
    req
}

async fn send(app: &axum::Router, r: Request<Body>) -> (StatusCode, Value) {
    let res = app.clone().oneshot(r).await.unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    // Axum's own extractor rejections are plain text, not the JSON envelope.
    let body = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()))
    };
    (status, body)
}

fn kdf(salt: &str) -> Value {
    json!({ "algorithm": "argon2id", "v": 19, "t": 2, "m": 19456, "p": 1, "salt": salt })
}

/// Sign up and return `(account_id, token)`. No door yet.
async fn signup(app: &axum::Router) -> (String, String) {
    let (status, body) = send(
        app,
        req(
            Method::POST,
            "/api/v1/auth/signup",
            Some(json!({ "passphrase_hash": HASH, "kdf_params": kdf("AAAAAAAAAAAAAAAAAAAAAA==") })),
            None,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    (
        body["account"]["account_id"].as_str().unwrap().to_string(),
        body["bearer_token"].as_str().unwrap().to_string(),
    )
}

async fn login(app: &axum::Router, account_id: &str, hash: &str) -> (StatusCode, Value) {
    send(
        app,
        req(
            Method::POST,
            "/api/v1/auth/login",
            Some(json!({ "account_id": account_id, "passphrase_hash": hash })),
            None,
        ),
    )
    .await
}

async fn put_door(app: &axum::Router, token: &str, body: Value) -> (StatusCode, Value) {
    send(
        app,
        req(
            Method::PUT,
            "/api/v1/account/key-wraps/passphrase",
            Some(body),
            Some(token),
        ),
    )
    .await
}

async fn get_doors(app: &axum::Router, token: &str) -> (StatusCode, Value) {
    send(
        app,
        req(Method::GET, "/api/v1/account/key-wraps", None, Some(token)),
    )
    .await
}

fn note_body() -> Value {
    json!({
        "type": "capture",
        "initial_snapshot": { "payload": "c2VlZA==", "nonce": "", "associated_data": "", "op_count": 0 },
        "initial_ops": []
    })
}

#[tokio::test]
async fn a_door_is_created_once_then_returned_and_never_replaced_by_a_session() {
    let app = build_router(AppState::for_tests(test_pool().await));
    let (_, token) = signup(&app).await;
    let fx = fixtures();

    let (status, body) = get_doors(&app, &token).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!([]));

    let (status, _) = put_door(&app, &token, fx["create_passphrase_wrap_request"].clone()).await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    // The response matches the shape the browser parses.
    let (status, body) = get_doors(&app, &token).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, fx["key_wraps_response"]);

    // A second door from a session alone is refused, and the first is kept.
    let mut other = fx["create_passphrase_wrap_request"].clone();
    other["wrapped_key"] = json!("b3RoZXI=");
    let (status, body) = put_door(&app, &token, other).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], "conflict");
    let (_, body) = get_doors(&app, &token).await;
    assert_eq!(body, fx["key_wraps_response"]);
}

#[tokio::test]
async fn doors_need_a_session_and_stay_with_their_account() {
    let app = build_router(AppState::for_tests(test_pool().await));
    let (status, _) = send(
        &app,
        req(Method::GET, "/api/v1/account/key-wraps", None, None),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let (_, mine) = signup(&app).await;
    let (_, theirs) = signup(&app).await;
    put_door(
        &app,
        &mine,
        fixtures()["create_passphrase_wrap_request"].clone(),
    )
    .await;
    let (_, body) = get_doors(&app, &theirs).await;
    assert_eq!(body, json!([]));
}

#[tokio::test]
async fn a_door_under_weak_kdf_params_is_refused() {
    let app = build_router(AppState::for_tests(test_pool().await));
    let (_, token) = signup(&app).await;
    let mut body = fixtures()["create_passphrase_wrap_request"].clone();
    body["kdf_params"]["t"] = json!(1);
    let (status, _) = put_door(&app, &token, body).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn an_unknown_field_is_refused_rather_than_ignored() {
    let app = build_router(AppState::for_tests(test_pool().await));
    let (_, token) = signup(&app).await;
    let mut body = fixtures()["create_passphrase_wrap_request"].clone();
    body["wrappedKey"] = body["wrapped_key"].clone();
    let (status, _) = put_door(&app, &token, body).await;
    assert!(status.is_client_error(), "got {status}");
}

#[tokio::test]
async fn an_account_without_a_door_cannot_write_notes() {
    let app = build_router(AppState::for_tests(test_pool().await));
    let (_, token) = signup(&app).await;

    let (status, body) = send(
        &app,
        req(
            Method::POST,
            "/api/v1/notes",
            Some(note_body()),
            Some(&token),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], "no_key_wrap");

    put_door(
        &app,
        &token,
        fixtures()["create_passphrase_wrap_request"].clone(),
    )
    .await;
    let (status, _) = send(
        &app,
        req(
            Method::POST,
            "/api/v1/notes",
            Some(note_body()),
            Some(&token),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
}

#[tokio::test]
async fn a_stolen_stored_hash_cannot_be_replayed_at_login() {
    let pool = test_pool().await;
    let app = build_router(AppState::for_tests(pool.clone()));
    let (account_id, _) = signup(&app).await;

    let stored: (String,) =
        sqlx::query_as("SELECT passphrase_hash FROM accounts WHERE account_id = ?")
            .bind(&account_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_ne!(stored.0, HASH, "the client hash is not stored verbatim");

    let (status, _) = login(&app, &account_id, &stored.0).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = login(&app, &account_id, HASH).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn changing_the_passphrase_swaps_the_door_and_signs_out_other_devices() {
    let pool = test_pool().await;
    let app = build_router(AppState::for_tests(pool.clone()));
    let (account_id, token) = signup(&app).await;
    let fx = fixtures();
    put_door(&app, &token, fx["create_passphrase_wrap_request"].clone()).await;

    // A note, so we can check its ciphertext is untouched by the change.
    let (status, note) = send(
        &app,
        req(
            Method::POST,
            "/api/v1/notes",
            Some(note_body()),
            Some(&token),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let note_id = note["note_id"].as_str().unwrap().to_string();
    let payload_before: (String,) =
        sqlx::query_as("SELECT payload FROM snapshots WHERE note_id = ?")
            .bind(&note_id)
            .fetch_one(&pool)
            .await
            .unwrap();

    // A second device.
    let (status, body) = login(&app, &account_id, HASH).await;
    assert_eq!(status, StatusCode::OK);
    let other = body["bearer_token"].as_str().unwrap().to_string();

    let mut change = fx["change_passphrase_request"].clone();
    change["current_passphrase_hash"] = json!(HASH);
    change["new_passphrase_hash"] = json!(NEW_HASH);
    let (status, body) = send(
        &app,
        req(
            Method::POST,
            "/api/v1/account/passphrase",
            Some(change.clone()),
            Some(&token),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["revoked_sessions"], 1);

    // This device stays signed in; the other one is out.
    let (status, doors) = get_doors(&app, &token).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(doors[0]["wrapped_key"], change["new_wrapped_key"]);
    assert_eq!(doors[0]["kdf_params"], change["new_kdf_params"]);
    let (status, _) = get_doors(&app, &other).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // Old passphrase refused, new one accepted, and login now hands out the
    // new KDF parameters.
    assert_eq!(
        login(&app, &account_id, HASH).await.0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(login(&app, &account_id, NEW_HASH).await.0, StatusCode::OK);
    let (_, params) = send(
        &app,
        req(
            Method::GET,
            &format!("/api/v1/auth/login-params?account_id={account_id}"),
            None,
            None,
        ),
    )
    .await;
    assert_eq!(params["kdf_params"], change["new_kdf_params"]);

    // Not one byte of note ciphertext changed.
    let payload_after: (String,) =
        sqlx::query_as("SELECT payload FROM snapshots WHERE note_id = ?")
            .bind(&note_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(payload_before, payload_after);
}

#[tokio::test]
async fn a_wrong_current_passphrase_is_refused_and_changes_nothing() {
    let app = build_router(AppState::for_tests(test_pool().await));
    let (account_id, token) = signup(&app).await;
    let fx = fixtures();
    put_door(&app, &token, fx["create_passphrase_wrap_request"].clone()).await;

    let mut change = fx["change_passphrase_request"].clone();
    change["current_passphrase_hash"] = json!(WRONG_HASH);
    let (status, body) = send(
        &app,
        req(
            Method::POST,
            "/api/v1/account/passphrase",
            Some(change),
            Some(&token),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body["code"], "not_authenticated");

    let (_, doors) = get_doors(&app, &token).await;
    assert_eq!(doors, fx["key_wraps_response"]);
    assert_eq!(login(&app, &account_id, HASH).await.0, StatusCode::OK);
}

/// The device that changes the passphrase keeps its own guess budget: it
/// proved the passphrase, so outsiders keeping the account's budget spent must
/// not lock it out once its session ends. Every other device is forgotten.
#[tokio::test]
async fn the_device_that_changes_the_passphrase_keeps_its_own_budget() {
    let app = build_router(AppState::for_tests(test_pool().await));
    let with_device = |mut r: Request<Body>, device: &str| {
        r.headers_mut().insert(
            header::COOKIE,
            format!("__Host-superstow_device={device}").parse().unwrap(),
        );
        r
    };
    let signup = app
        .clone()
        .oneshot(req(
            Method::POST,
            "/api/v1/auth/signup",
            Some(json!({ "passphrase_hash": HASH, "kdf_params": kdf("AAAAAAAAAAAAAAAAAAAAAA==") })),
            None,
        ))
        .await
        .unwrap();
    let device = signup
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .find_map(|v| v.strip_prefix("__Host-superstow_device="))
        .map(|v| v.split(';').next().unwrap().to_string())
        .expect("signup gives the device a cookie");
    let bytes = signup.into_body().collect().await.unwrap().to_bytes();
    let body: Value = serde_json::from_slice(&bytes).unwrap();
    let account_id = body["account"]["account_id"].as_str().unwrap().to_string();
    let token = body["bearer_token"].as_str().unwrap().to_string();
    let fx = fixtures();
    put_door(&app, &token, fx["create_passphrase_wrap_request"].clone()).await;

    let mut change = fx["change_passphrase_request"].clone();
    change["current_passphrase_hash"] = json!(HASH);
    change["new_passphrase_hash"] = json!(NEW_HASH);
    let changed = req(
        Method::POST,
        "/api/v1/account/passphrase",
        Some(change),
        Some(&token),
    );
    let (status, body) = send(&app, with_device(changed, &device)).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    for _ in 0..6 {
        login(&app, &account_id, WRONG_HASH).await;
    }
    assert_eq!(
        login(&app, &account_id, NEW_HASH).await.0,
        StatusCode::TOO_MANY_REQUESTS
    );
    let again = req(
        Method::POST,
        "/api/v1/auth/login",
        Some(json!({ "account_id": account_id, "passphrase_hash": NEW_HASH })),
        None,
    );
    let (status, body) = send(&app, with_device(again, &device)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
}
