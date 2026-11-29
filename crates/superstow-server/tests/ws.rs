//! Integration tests for the WebSocket event stream.
//!
//! These bind a real `TcpListener` so the upgrade handshake can complete; they
//! use `tokio-tungstenite` as the client.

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

// ─── helpers ───────────────────────────────────────────────────────────────

const FAKE_HASH: &str = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";

fn fake_addr() -> SocketAddr {
    SocketAddr::new(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)), 12345)
}

struct TestApp {
    router: axum::Router,
}

impl TestApp {
    async fn new() -> Self {
        let pool = test_pool().await;
        let router = build_router(AppState::for_tests(pool));
        TestApp { router }
    }
}

fn req_json(method: Method, uri: &str, body: Value) -> Request<Body> {
    let mut req = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    req.extensions_mut().insert(ConnectInfo(fake_addr()));
    req
}

async fn read_json(body: Body) -> Value {
    let bytes = body.collect().await.unwrap().to_bytes();
    serde_json::from_slice(&bytes).unwrap()
}

// ─── WebSocket tests ───────────────────────────────────────────────────────

#[tokio::test]
async fn ws_unauthenticated_returns_401() {
    let app = TestApp::new().await;

    // Upgrade request without a bearer token — expect 401 before upgrade.
    let req = {
        let mut r = Request::builder()
            .method(Method::GET)
            .uri("/api/v1/ws")
            .header(header::CONNECTION, "upgrade")
            .header(header::UPGRADE, "websocket")
            .header("sec-websocket-version", "13")
            .header("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==")
            .body(Body::empty())
            .unwrap();
        r.extensions_mut().insert(ConnectInfo(fake_addr()));
        r
    };

    let res = app.router.clone().oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn ws_authenticated_upgrades_and_receives_events() {
    use futures_util::{SinkExt, StreamExt};
    use tokio::net::TcpListener;
    use tokio_tungstenite::{connect_async, tungstenite::Message as WsMsg};

    let pool = test_pool().await;
    let state = AppState::for_tests(pool.clone());
    let router = build_router(state.clone());

    // Bind a real TCP listener so the WS upgrade can complete.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    tokio::spawn(async move {
        axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });

    // Sign up via the pool-backed state (same pool the server uses).
    // We need a real bearer token — use the router via HTTP first.
    let http_pool = pool.clone();
    let http_state = AppState::for_tests(http_pool);
    let http_router = build_router(http_state);

    let signup_req = req_json(
        Method::POST,
        "/api/v1/auth/signup",
        json!({
            "passphrase_hash": FAKE_HASH,
            "kdf_params": {
                "algorithm": "argon2id",
                "v": 19, "t": 2, "m": 19456, "p": 1,
                "salt": "AAAAAAAAAAAAAAAAAAAAAA=="
            }
        }),
    );
    let signup_res = http_router.oneshot(signup_req).await.unwrap();
    let signup_body = read_json(signup_res.into_body()).await;
    let token = signup_body["bearer_token"].as_str().unwrap().to_string();
    let account_id = signup_body["account"]["account_id"]
        .as_str()
        .unwrap()
        .to_string();

    // Connect to the real server.
    let url = format!("ws://{addr}/api/v1/ws"); // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket
    let req = tokio_tungstenite::tungstenite::client::IntoClientRequest::into_client_request(
        url.as_str(),
    )
    .unwrap();
    let mut req = req;
    req.headers_mut()
        .insert("authorization", format!("Bearer {token}").parse().unwrap());

    let (mut ws, _) = connect_async(req).await.expect("WS connect failed");

    // Send hello frame.
    ws.send(WsMsg::Text(
        r#"{"type":"hello","since_event_id":0}"#.to_string(),
    ))
    .await
    .unwrap();

    // Publish a live event via the event bus.
    let event_bus = state.event_bus.clone();
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    event_bus.publish(
        &account_id,
        std::sync::Arc::new(
            r#"{"type":"note.updated","note_id":"note_test","snapshot_id":"snap_test"}"#
                .to_string(),
        ),
    );

    // Should receive the event within 1 s.
    let msg = tokio::time::timeout(std::time::Duration::from_secs(1), ws.next())
        .await
        .expect("timed out waiting for WS event")
        .unwrap()
        .unwrap();

    if let WsMsg::Text(text) = msg {
        let v: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(v["type"], "note.updated");
    } else {
        panic!("expected text message, got {msg:?}");
    }
}

#[tokio::test]
async fn ws_excludes_events_from_own_origin() {
    use futures_util::{SinkExt, StreamExt};
    use tokio::net::TcpListener;
    use tokio_tungstenite::{connect_async, tungstenite::Message as WsMsg};

    let pool = test_pool().await;
    let state = AppState::for_tests(pool.clone());
    let router = build_router(state.clone());

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });

    // Sign up for a real bearer token + account id.
    let http_router = build_router(AppState::for_tests(pool.clone()));
    let signup_req = req_json(
        Method::POST,
        "/api/v1/auth/signup",
        json!({
            "passphrase_hash": FAKE_HASH,
            "kdf_params": {
                "algorithm": "argon2id",
                "v": 19, "t": 2, "m": 19456, "p": 1,
                "salt": "AAAAAAAAAAAAAAAAAAAAAA=="
            }
        }),
    );
    let signup_res = http_router.oneshot(signup_req).await.unwrap();
    let signup_body = read_json(signup_res.into_body()).await;
    let token = signup_body["bearer_token"].as_str().unwrap().to_string();
    let account_id = signup_body["account"]["account_id"]
        .as_str()
        .unwrap()
        .to_string();

    let url = format!("ws://{addr}/api/v1/ws"); // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket
    let mut req = tokio_tungstenite::tungstenite::client::IntoClientRequest::into_client_request(
        url.as_str(),
    )
    .unwrap();
    req.headers_mut()
        .insert("authorization", format!("Bearer {token}").parse().unwrap());
    let (mut ws, _) = connect_async(req).await.expect("WS connect failed");

    // Hello with this connection's client id.
    ws.send(WsMsg::Text(
        r#"{"type":"hello","since_event_id":0,"client_id":"client-A"}"#.to_string(),
    ))
    .await
    .unwrap();

    let event_bus = state.event_bus.clone();
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    // This connection's own write — must be skipped (origin == client-A).
    event_bus.publish(
        &account_id,
        std::sync::Arc::new(
            r#"{"type":"note.updated","note_id":"own","origin":"client-A"}"#.to_string(),
        ),
    );
    // Another client's write — must be delivered.
    event_bus.publish(
        &account_id,
        std::sync::Arc::new(
            r#"{"type":"note.updated","note_id":"remote","origin":"client-B"}"#.to_string(),
        ),
    );

    // The own-origin event is filtered, so the first frame received is the remote one.
    let msg = tokio::time::timeout(std::time::Duration::from_secs(1), ws.next())
        .await
        .expect("timed out waiting for WS event")
        .unwrap()
        .unwrap();
    if let WsMsg::Text(text) = msg {
        let v: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(v["note_id"], "remote");
        // `origin` is a routing-only marker; it must be stripped before the
        // event reaches a peer (so a tab can't harvest another tab's id).
        assert!(v.get("origin").is_none(), "origin must be stripped: {v}");
    } else {
        panic!("expected text message, got {msg:?}");
    }
}

#[tokio::test]
async fn ws_event_replay_since_event_id() {
    use futures_util::SinkExt;
    use tokio_tungstenite::tungstenite::Message as WsMsg;

    let (_state, pool, addr, token, account_id) = ws_test_server().await;
    let id1 = insert_note_event(&pool, &account_id, "note_r1").await;
    let id2 = insert_note_event(&pool, &account_id, "note_r2").await;

    // Resume from id1: only id2 is replayed, and it says which event it is.
    let mut ws = ws_connect(addr, &token).await;
    ws.send(WsMsg::Text(format!(
        r#"{{"type":"hello","since_event_id":{id1}}}"#
    )))
    .await
    .unwrap();

    let v = next_json(&mut ws).await;
    assert_eq!(v["note_id"], "note_r2");
    assert_eq!(v["event_id"], id2);
}

/// A replayed event says so, and a live one does not: a client that just
/// connected can tell the history it is caught up on from what happens now,
/// so it does not announce old events as new.
#[tokio::test]
async fn ws_marks_replayed_events_and_not_live_ones() {
    use futures_util::SinkExt;
    use tokio_tungstenite::tungstenite::Message as WsMsg;

    let (state, pool, addr, token, account_id) = ws_test_server().await;
    let old = insert_note_event(&pool, &account_id, "note_old").await;

    let mut ws = ws_connect(addr, &token).await;
    ws.send(WsMsg::Text(
        r#"{"type":"hello","since_event_id":0}"#.to_string(),
    ))
    .await
    .unwrap();
    let v = next_json(&mut ws).await;
    assert_eq!(
        (
            v["note_id"].clone(),
            v["event_id"].clone(),
            v["replayed"].clone()
        ),
        (json!("note_old"), json!(old), json!(true))
    );

    state
        .engine
        .emit_event(
            &account_id,
            "vault.changed",
            &json!({ "type": "vault.changed" }),
            "2026-05-23T00:02:00Z",
        )
        .await
        .unwrap();
    let v = next_json(&mut ws).await;
    assert_eq!(v["type"], "vault.changed");
    assert!(
        v.get("replayed").is_none(),
        "a live event is not replayed: {v}"
    );
}

/// A client resuming from an event the ring has pruned would get a replay
/// that looks complete but is not. It is told to re-read instead.
#[tokio::test]
async fn ws_resume_past_the_ring_sends_resync() {
    use futures_util::SinkExt;
    use tokio_tungstenite::tungstenite::Message as WsMsg;

    let (_state, pool, addr, token, account_id) = ws_test_server().await;
    let pruned = insert_note_event(&pool, &account_id, "note_old").await;
    let newest = insert_note_event(&pool, &account_id, "note_new").await;
    superstow_db::events::prune(&pool, &account_id, 1)
        .await
        .unwrap();

    let mut ws = ws_connect(addr, &token).await;
    ws.send(WsMsg::Text(format!(
        r#"{{"type":"hello","since_event_id":{pruned}}}"#
    )))
    .await
    .unwrap();

    // It names the newest id, so the next reconnect resumes from there.
    let v = next_json(&mut ws).await;
    assert_eq!(v, json!({ "type": "resync", "event_id": newest }));
}

/// The same check covers a cursor from a different database, e.g. one reset
/// in development: an id this account never had is not trusted either.
#[tokio::test]
async fn ws_resume_from_an_unknown_id_sends_resync() {
    use futures_util::SinkExt;
    use tokio_tungstenite::tungstenite::Message as WsMsg;

    let (_state, _pool, addr, token, _account_id) = ws_test_server().await;
    let mut ws = ws_connect(addr, &token).await;
    ws.send(WsMsg::Text(
        r#"{"type":"hello","since_event_id":999999}"#.to_string(),
    ))
    .await
    .unwrap();
    assert_eq!(
        next_json(&mut ws).await,
        json!({ "type": "resync", "event_id": 0 })
    );
}

/// A live event carries its id too, so the client's cursor moves while it is
/// connected and not only on replay.
#[tokio::test]
async fn ws_live_event_carries_its_event_id() {
    use futures_util::SinkExt;
    use tokio_tungstenite::tungstenite::Message as WsMsg;

    let (state, pool, addr, token, account_id) = ws_test_server().await;
    let mut ws = ws_connect(addr, &token).await;
    ws.send(WsMsg::Text(
        r#"{"type":"hello","since_event_id":0}"#.to_string(),
    ))
    .await
    .unwrap();
    // Let the server finish the (empty) replay and start streaming.
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;

    state
        .engine
        .emit_event(
            &account_id,
            "vault.changed",
            &json!({ "type": "vault.changed" }),
            "2026-05-23T00:01:00Z",
        )
        .await
        .unwrap();

    let v = next_json(&mut ws).await;
    assert_eq!(v["type"], "vault.changed");
    let id = v["event_id"].as_i64().expect("live event has an event_id");
    assert!(superstow_db::events::exists(&pool, &account_id, id)
        .await
        .unwrap());
}

/// A tab is not sent its own writes back, but it is sent their ids, so its
/// resume point keeps up when it is the only one writing.
#[tokio::test]
async fn ws_own_write_sends_only_its_event_id() {
    use futures_util::SinkExt;
    use tokio_tungstenite::tungstenite::Message as WsMsg;

    let (state, _pool, addr, token, account_id) = ws_test_server().await;
    let mut ws = ws_connect(addr, &token).await;
    ws.send(WsMsg::Text(
        r#"{"type":"hello","since_event_id":0,"client_id":"tab-1"}"#.to_string(),
    ))
    .await
    .unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;

    state
        .engine
        .emit_event(
            &account_id,
            "note.updated",
            &json!({ "type": "note.updated", "note_id": "n1", "origin": "tab-1" }),
            "2026-05-23T00:01:00Z",
        )
        .await
        .unwrap();

    let v = next_json(&mut ws).await;
    assert_eq!(v["type"], "cursor");
    assert!(v["event_id"].as_i64().is_some());
    assert!(v.get("note_id").is_none() && v.get("origin").is_none());
}

/// A server on a loopback port plus a signed-up account on it.
async fn ws_test_server() -> (AppState, superstow_db::DbPool, SocketAddr, String, String) {
    use tokio::net::TcpListener;

    let pool = test_pool().await;
    let state = AppState::for_tests(pool.clone());
    let router = build_router(state.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });

    let signup_req = req_json(
        Method::POST,
        "/api/v1/auth/signup",
        json!({
            "passphrase_hash": FAKE_HASH,
            "kdf_params": {
                "algorithm": "argon2id",
                "v": 19, "t": 2, "m": 19456, "p": 1,
                "salt": "AAAAAAAAAAAAAAAAAAAAAA=="
            }
        }),
    );
    let res = build_router(state.clone())
        .oneshot(signup_req)
        .await
        .unwrap();
    let body = read_json(res.into_body()).await;
    let token = body["bearer_token"].as_str().unwrap().to_string();
    let account_id = body["account"]["account_id"].as_str().unwrap().to_string();
    (state, pool, addr, token, account_id)
}

async fn insert_note_event(pool: &superstow_db::DbPool, account_id: &str, note_id: &str) -> i64 {
    superstow_db::events::insert(
        pool,
        account_id,
        "note.updated",
        &json!({ "type": "note.updated", "note_id": note_id }).to_string(),
        "2026-05-23T00:01:00Z",
    )
    .await
    .unwrap()
}

type TestWs =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn ws_connect(addr: SocketAddr, token: &str) -> TestWs {
    let url = format!("ws://{addr}/api/v1/ws"); // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket
    let mut req = tokio_tungstenite::tungstenite::client::IntoClientRequest::into_client_request(
        url.as_str(),
    )
    .unwrap();
    req.headers_mut()
        .insert("authorization", format!("Bearer {token}").parse().unwrap());
    tokio_tungstenite::connect_async(req).await.unwrap().0
}

async fn next_json(ws: &mut TestWs) -> Value {
    use futures_util::StreamExt;
    use tokio_tungstenite::tungstenite::Message as WsMsg;

    let msg = tokio::time::timeout(std::time::Duration::from_secs(2), ws.next())
        .await
        .expect("timed out waiting for a frame")
        .unwrap()
        .unwrap();
    match msg {
        WsMsg::Text(text) => serde_json::from_str(&text).unwrap(),
        other => panic!("expected a text frame, got {other:?}"),
    }
}

#[tokio::test]
async fn ws_heartbeat_closes_on_missed_pongs() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    let pool = test_pool().await;
    // Very short ping interval so the test completes in ~300 ms.
    let state = AppState {
        ws_ping_interval: std::time::Duration::from_millis(100),
        ..AppState::for_tests(pool.clone())
    };
    let router = build_router(state);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });

    // Sign up via a separate http router (same pool).
    let http_router = build_router(AppState::for_tests(pool.clone()));
    let signup_body = {
        let req = req_json(
            Method::POST,
            "/api/v1/auth/signup",
            json!({
                "passphrase_hash": FAKE_HASH,
                "kdf_params": {
                    "algorithm": "argon2id",
                    "v": 19, "t": 2, "m": 19456, "p": 1,
                    "salt": "AAAAAAAAAAAAAAAAAAAAAA=="
                }
            }),
        );
        read_json(http_router.oneshot(req).await.unwrap().into_body()).await
    };
    let token = signup_body["bearer_token"].as_str().unwrap().to_string();

    // Use raw TCP rather than tokio-tungstenite: the library auto-flushes a
    // pong reply on every poll_next(), so a high-level client can never
    // test the missed-pong closure path.
    let mut stream = TcpStream::connect(addr).await.unwrap();
    let upgrade = format!(
        "GET /api/v1/ws HTTP/1.1\r\nHost: {addr}\r\nUpgrade: websocket\r\n\
         Connection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
         Sec-WebSocket-Version: 13\r\nAuthorization: Bearer {token}\r\n\r\n"
    );
    stream.write_all(upgrade.as_bytes()).await.unwrap();

    let mut buf = vec![0u8; 2048];
    let n = stream.read(&mut buf).await.unwrap();
    assert!(
        String::from_utf8_lossy(&buf[..n]).contains("101"),
        "expected 101 Switching Protocols"
    );

    // Send hello frame (masked text, RFC 6455 §5.2).
    stream
        .write_all(&ws_masked_text_frame(
            br#"{"type":"hello","since_event_id":0}"#,
        ))
        .await
        .unwrap();

    // Do NOT send pong replies. After 2 consecutive missed pongs the server
    // must close the connection (2 × 100 ms = ~200 ms).
    let closed = tokio::time::timeout(std::time::Duration::from_secs(2), async {
        let mut buf = [0u8; 512];
        loop {
            let n = stream.read(&mut buf).await.unwrap_or(0);
            if n == 0 {
                return; // EOF — server closed TCP
            }
            // Opcode 0x8 = Close frame.
            if (buf[0] & 0x0F) == 0x8 {
                return;
            }
        }
    })
    .await;
    assert!(
        closed.is_ok(),
        "server did not close the connection within 2 s"
    );
}

// ─── misc helpers ──────────────────────────────────────────────────────────

/// Build a masked WebSocket text frame (RFC 6455 §5.2). Test-only; only
/// supports payloads < 126 bytes.
fn ws_masked_text_frame(payload: &[u8]) -> Vec<u8> {
    let mask: [u8; 4] = [0x37, 0xfa, 0x21, 0x3d];
    assert!(payload.len() < 126, "extend for larger payloads if needed");
    let mut frame = Vec::with_capacity(2 + 4 + payload.len());
    frame.push(0x81); // FIN=1, opcode=text(1)
    frame.push(0x80 | payload.len() as u8); // MASK=1
    frame.extend_from_slice(&mask);
    frame.extend(payload.iter().enumerate().map(|(i, &b)| b ^ mask[i % 4]));
    frame
}
