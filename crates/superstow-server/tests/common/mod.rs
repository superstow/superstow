//! The harness the server's integration tests share: an app on a fresh
//! in-memory database, requests carrying each kind of credential, and the
//! sign-up and sign-in steps most tests start with.
//!
//! Requests go through `tower::ServiceExt::oneshot`, so no socket is opened
//! unless a test serves the router itself.

// Each file under `tests/` is its own crate and uses only part of this.
#![allow(dead_code)]

use std::net::{IpAddr, Ipv4Addr, SocketAddr};

use axum::{
    body::Body,
    extract::ConnectInfo,
    http::{header, Method, Request, StatusCode},
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use superstow_crypto::{
    ad::ad_for_bridge_wrap,
    bridge_wrap::{fingerprint, seal_to, BridgeKeyPair},
};
use superstow_db::{pool::test_pool, DbPool};
use superstow_server::{build_router, AppState};
use tower::ServiceExt;

/// A passphrase hash of the right shape. The server stores only a hash of it.
pub const FAKE_HASH: &str = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";

/// The salt every test account's key derivation names.
pub const SALT: &str = "AAAAAAAAAAAAAAAAAAAAAA==";

/// Key-derivation settings the server accepts, under `SALT`.
pub fn kdf_params() -> Value {
    json!({ "algorithm": "argon2id", "v": 19, "t": 2, "m": 19456, "p": 1, "salt": SALT })
}

/// The body of a sign-up with this passphrase hash.
pub fn signup_body(hash: &str) -> Value {
    json!({ "passphrase_hash": hash, "kdf_params": kdf_params() })
}

/// Where every test request comes from: loopback, as behind the proxy.
pub fn client_addr() -> SocketAddr {
    SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 12345)
}

/// The state a test app starts from, on a fresh in-memory database.
pub async fn test_state() -> AppState {
    AppState::for_tests(test_pool().await)
}

/// An app on a fresh in-memory database.
pub async fn test_app() -> axum::Router {
    build_router(test_state().await)
}

/// An app and its database, for tests that read or change rows directly.
pub async fn test_app_and_db() -> (axum::Router, DbPool) {
    let db = test_pool().await;
    (build_router(AppState::for_tests(db.clone())), db)
}

/// The credential a request carries.
pub enum Auth<'a> {
    None,
    /// A browser session's token, as a bearer.
    Session(&'a str),
    /// A session from one tab, named by the client id it sends.
    SessionFromTab(&'a str, &'a str),
    /// A browser session's token, in the session cookie.
    SessionCookie(&'a str),
    Bridge(&'a str),
}

/// A request from `client_addr()` with this credential and JSON body.
pub fn request(method: Method, uri: &str, auth: Auth<'_>, body: Option<Value>) -> Request<Body> {
    let mut req = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json");
    match auth {
        Auth::None => {}
        Auth::Session(t) => req = req.header(header::AUTHORIZATION, format!("Bearer {t}")),
        Auth::SessionFromTab(t, tab) => {
            req = req
                .header(header::AUTHORIZATION, format!("Bearer {t}"))
                .header("x-client-id", tab);
        }
        Auth::SessionCookie(t) => {
            req = req.header(header::COOKIE, format!("superstow_session={t}"))
        }
        Auth::Bridge(t) => req = req.header(header::AUTHORIZATION, format!("Bridge {t}")),
    }
    let mut req = req
        .body(body.map_or_else(Body::empty, |b| Body::from(b.to_string())))
        .unwrap();
    req.extensions_mut().insert(ConnectInfo(client_addr()));
    req
}

/// A response body that must be JSON.
pub async fn read_json(body: Body) -> Value {
    let bytes = body.collect().await.unwrap().to_bytes();
    serde_json::from_slice(&bytes).unwrap()
}

/// Send a request the test built and return its status and body. An empty
/// body reads as null, and one that is not JSON (axum's own extractor
/// rejections are plain text) as a string.
pub async fn call(app: &axum::Router, req: Request<Body>) -> (StatusCode, Value) {
    let res = app.clone().oneshot(req).await.unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    let body = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()))
    };
    (status, body)
}

/// Build a request with `request` and send it with `call`.
pub async fn send(
    app: &axum::Router,
    method: Method,
    uri: &str,
    auth: Auth<'_>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    call(app, request(method, uri, auth, body)).await
}

/// An account a test signed up, and the token of the session it signed up in.
pub struct Signup {
    pub account: String,
    pub session: String,
}

/// Sign up with `FAKE_HASH`. The account has no passphrase door yet.
pub async fn signup(app: &axum::Router) -> Signup {
    signup_as(app, FAKE_HASH).await
}

/// Sign up with this passphrase hash. The account has no passphrase door yet.
pub async fn signup_as(app: &axum::Router, hash: &str) -> Signup {
    let (status, body) = send(
        app,
        Method::POST,
        "/api/v1/auth/signup",
        Auth::None,
        Some(signup_body(hash)),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    Signup {
        account: body["account"]["account_id"].as_str().unwrap().to_string(),
        session: body["bearer_token"].as_str().unwrap().to_string(),
    }
}

/// Sign up with `FAKE_HASH` and add the passphrase door, as the web app does
/// right after sign-up. Note writes are refused without one.
pub async fn signup_with_door(app: &axum::Router) -> Signup {
    let signed_up = signup(app).await;
    add_door(app, &signed_up.session).await;
    signed_up
}

/// Give the account its passphrase door.
pub async fn add_door(app: &axum::Router, token: &str) {
    let (status, body) = send(
        app,
        Method::PUT,
        "/api/v1/account/key-wraps/passphrase",
        Auth::Session(token),
        Some(json!({ "wrapped_key": "dGVzdC13cmFw", "kdf_params": kdf_params() })),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
}

/// Sign in to an account with this passphrase hash.
pub async fn sign_in(app: &axum::Router, account: &str, hash: &str) -> (StatusCode, Value) {
    send(
        app,
        Method::POST,
        "/api/v1/auth/login",
        Auth::None,
        Some(json!({ "account_id": account, "passphrase_hash": hash })),
    )
    .await
}

/// Sign in with `FAKE_HASH` and return the new session's token.
pub async fn sign_in_token(app: &axum::Router, account: &str) -> String {
    let (status, body) = sign_in(app, account, FAKE_HASH).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body["bearer_token"].as_str().unwrap().to_string()
}

/// The request, as the proxy forwards it from this client address.
pub fn forwarded_for(mut req: Request<Body>, client: &str) -> Request<Body> {
    req.headers_mut()
        .insert("x-forwarded-for", client.parse().unwrap());
    req
}

/// The device cookie a response sets, if any.
pub fn device_cookie(response: &axum::response::Response) -> Option<String> {
    response
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .find_map(|v| v.strip_prefix("__Host-superstow_device="))
        .map(|v| v.split(';').next().unwrap().to_string())
}

/// The request, sent from the device this cookie names.
pub fn with_device_cookie(mut req: Request<Body>, device: &str) -> Request<Body> {
    req.headers_mut().insert(
        header::COOKIE,
        format!("__Host-superstow_device={device}").parse().unwrap(),
    );
    req
}

/// The body of a new capture note with a short sealed body.
pub fn note_body() -> Value {
    json!({
        "type": "capture",
        "initial_snapshot": { "payload": "c2VlZA==", "nonce": "", "associated_data": "", "op_count": 0 },
        "initial_ops": []
    })
}

/// Create a note from `note_body()` and return its record.
pub async fn create_note(app: &axum::Router, token: &str) -> Value {
    let (status, body) = send(
        app,
        Method::POST,
        "/api/v1/notes",
        Auth::Session(token),
        Some(note_body()),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    body
}

/// Create a note at a level. Shared notes are sealed under shared key v1.
pub async fn note(app: &axum::Router, session: &str, id: &str, access: &str) {
    let seal_key = if access == "private" { 0 } else { 1 };
    let (status, body) = send(
        app,
        Method::POST,
        "/api/v1/notes",
        Auth::Session(session),
        Some(json!({
            "note_id": id, "meta": "bWV0YQ", "access": access, "seal_key": seal_key,
            // Long enough that a test's re-seal under a shorter snapshot id fits
            // in it: a re-seal may not carry more than the head's text.
            "initial_snapshot": { "payload": "Ym9keSB0ZXh0IGxvbmcgZW5vdWdoIHRvIHJlLXNlYWw=", "nonce": "", "associated_data": "", "op_count": 0 },
            "initial_ops": []
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
}

/// Change a note through the browser's batch write, at its current version.
pub async fn change(app: &axum::Router, session: &str, id: &str, fields: Value) {
    let (_, all) = send(
        app,
        Method::GET,
        "/api/v1/account/notes",
        Auth::Session(session),
        None,
    )
    .await;
    let version = all
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["note_id"] == json!(id))
        .unwrap()["meta_version"]
        .clone();
    let mut change = json!({ "note_id": id, "expected_version": version });
    change
        .as_object_mut()
        .unwrap()
        .extend(fields.as_object().unwrap().clone());
    let (status, body) = send(
        app,
        Method::POST,
        "/api/v1/notes/batch",
        Auth::Session(session),
        Some(json!({ "notes": [change] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
}

pub async fn paid_until_2099(db: &superstow_db::DbPool, account: &str) {
    sqlx::query(
        "UPDATE accounts SET paid_through_at = '2099-01-01T00:00:00Z' WHERE account_id = ?",
    )
    .bind(account)
    .execute(db)
    .await
    .unwrap();
}

/// Request, approve and collect: returns the bridge's key pair and token.
pub async fn approved_bridge(
    app: &axum::Router,
    session: &str,
    account: &str,
) -> (BridgeKeyPair, String) {
    approved_bridge_named(app, session, account, None).await
}

/// As `approved_bridge`, with the name the person gave it when approving it,
/// if they gave one.
pub async fn approved_bridge_named(
    app: &axum::Router,
    session: &str,
    account: &str,
    name: Option<&str>,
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
    let mut approval = json!({
        "bridge_id": format!("pair_{}", &public[..20]),
        "wrapped_shared_key": wrap,
        "shared_key_version": 1,
    });
    if let Some(name) = name {
        approval["label"] = json!(name);
    }
    let (status, approved) = send(
        app,
        Method::POST,
        &format!("/api/v1/bridges/requests/{request_id}/approve"),
        Auth::Session(session),
        Some(approval),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{approved}");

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

/// A bridge's session read with a chosen `User-Agent`, or none.
pub async fn session_as(app: &axum::Router, token: &str, user_agent: Option<&str>) -> Value {
    let mut req = request(
        Method::GET,
        "/api/v1/bridge/session",
        Auth::Bridge(token),
        None,
    );
    if let Some(ua) = user_agent {
        req.headers_mut()
            .insert(header::USER_AGENT, ua.parse().unwrap());
    }
    let res = app.clone().oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    read_json(res.into_body()).await
}
