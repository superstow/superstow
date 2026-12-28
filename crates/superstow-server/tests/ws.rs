//! WebSocket tests. An upgrade without a session is refused through
//! `tower::ServiceExt::oneshot`; the rest bind a real `TcpListener` so the
//! upgrade handshake can complete, and use `tokio-tungstenite` as the client.

mod common;

use std::net::SocketAddr;

use axum::{
    body::Body,
    extract::ConnectInfo,
    http::{header, Method, Request, StatusCode},
};
use common::*;
use serde_json::{json, Value};
use superstow_db::pool::test_pool;
use superstow_server::{build_router, AppState};
use tokio::net::TcpListener;
use tower::ServiceExt;

#[tokio::test]
async fn ws_unauthenticated_returns_401() {
    let app = test_app().await;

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
        r.extensions_mut().insert(ConnectInfo(client_addr()));
        r
    };

    let res = app.oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn ws_authenticated_upgrades_and_receives_events() {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message as WsMsg;

    let (
        state,
        _pool,
        addr,
        Signup {
            account: account_id,
            session: token,
        },
    ) = ws_test_server().await;
    let mut ws = ws_connect(addr, &token).await;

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
    use tokio_tungstenite::tungstenite::Message as WsMsg;

    let (
        state,
        _pool,
        addr,
        Signup {
            account: account_id,
            session: token,
        },
    ) = ws_test_server().await;
    let mut ws = ws_connect(addr, &token).await;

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

    let (
        _state,
        pool,
        addr,
        Signup {
            account: account_id,
            session: token,
        },
    ) = ws_test_server().await;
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

    let (
        state,
        pool,
        addr,
        Signup {
            account: account_id,
            session: token,
        },
    ) = ws_test_server().await;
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

    emit_live(
        &state,
        &pool,
        &account_id,
        "vault.changed",
        &json!({ "type": "vault.changed" }),
        "2026-05-23T00:02:00Z",
    )
    .await;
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

    let (
        _state,
        pool,
        addr,
        Signup {
            account: account_id,
            session: token,
        },
    ) = ws_test_server().await;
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

    let (_state, _pool, addr, Signup { session: token, .. }) = ws_test_server().await;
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

    let (
        state,
        pool,
        addr,
        Signup {
            account: account_id,
            session: token,
        },
    ) = ws_test_server().await;
    let mut ws = ws_connect(addr, &token).await;
    ws.send(WsMsg::Text(
        r#"{"type":"hello","since_event_id":0}"#.to_string(),
    ))
    .await
    .unwrap();
    // Let the server finish the (empty) replay and start streaming.
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;

    emit_live(
        &state,
        &pool,
        &account_id,
        "vault.changed",
        &json!({ "type": "vault.changed" }),
        "2026-05-23T00:01:00Z",
    )
    .await;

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

    let (
        state,
        pool,
        addr,
        Signup {
            account: account_id,
            session: token,
        },
    ) = ws_test_server().await;
    let mut ws = ws_connect(addr, &token).await;
    ws.send(WsMsg::Text(
        r#"{"type":"hello","since_event_id":0,"client_id":"tab-1"}"#.to_string(),
    ))
    .await
    .unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;

    emit_live(
        &state,
        &pool,
        &account_id,
        "note.updated",
        &json!({ "type": "note.updated", "note_id": "n1", "origin": "tab-1" }),
        "2026-05-23T00:01:00Z",
    )
    .await;

    let v = next_json(&mut ws).await;
    assert_eq!(v["type"], "cursor");
    assert!(v["event_id"].as_i64().is_some());
    assert!(v.get("note_id").is_none() && v.get("origin").is_none());
}

/// A connection that says its page is visible marks its session as looking
/// at the app, and the push endpoint it names as a device of its account
/// looking at the app, which keeps push notifications from that device;
/// hidden or closed, it no longer does.
#[tokio::test]
async fn ws_presence_frames_say_whether_the_device_is_looking() {
    use futures_util::SinkExt;
    use tokio_tungstenite::tungstenite::Message as WsMsg;

    let (
        state,
        _pool,
        addr,
        Signup {
            session: token,
            account,
        },
    ) = ws_test_server().await;
    let session = superstow_crypto::session_id_for(&token);
    // A subscription saved by another session of the account (another tab's,
    // or one an unlock replaced): the same device, by its endpoint.
    let device = superstow_db::push_subscriptions::PushSubscriptionRow {
        session_id: "another-session".into(),
        account_id: account.clone(),
        endpoint: "https://fcm.googleapis.com/fcm/send/this-device".into(),
        p256dh: String::new(),
        auth: String::new(),
        notify_waiting: true,
        notify_landed: true,
        created_at: String::new(),
        last_sent_at: None,
        failures: 0,
    };
    let stranger = superstow_db::push_subscriptions::PushSubscriptionRow {
        account_id: "another-account".into(),
        ..device.clone()
    };
    let looking = || state.presence.is_visible(&session);

    let mut ws = ws_connect(addr, &token).await;
    let frame = |text: &str| WsMsg::Text(text.to_string());
    ws.send(frame(r#"{"type":"hello","since_event_id":0}"#))
        .await
        .unwrap();
    ws.send(frame(r#"{"type":"presence","visible":true}"#))
        .await
        .unwrap();
    until(looking).await;

    ws.send(frame(r#"{"type":"presence","visible":false}"#))
        .await
        .unwrap();
    until(|| !looking()).await;

    ws.send(frame(
        r#"{"type":"presence","visible":true,"endpoint":"https://FCM.googleapis.com:443/fcm/send/this-device"}"#,
    ))
    .await
    .unwrap();
    until(|| state.presence.is_looking(&device)).await;
    assert!(looking());
    assert!(
        !state.presence.is_looking(&stranger),
        "only for this account"
    );

    ws.close(None).await.unwrap();
    until(|| !looking() && !state.presence.is_looking(&device)).await;
}

/// Every way a session ends closes its open sockets at once, with the code
/// that says so, and no one else's: not the account's other sessions, except
/// where they end too, and not another account's.
#[tokio::test]
async fn ws_closes_as_soon_as_its_session_ends() {
    enum Ends {
        Revoked,
        SignedOut,
        PassphraseChanged,
        AccountDeleted,
    }
    for (name, ends) in [
        ("ended from Settings", Ends::Revoked),
        ("signed out", Ends::SignedOut),
        ("passphrase changed", Ends::PassphraseChanged),
        ("account deleted", Ends::AccountDeleted),
    ] {
        let (state, pool, addr, owner) = ws_test_server().await;
        let app = build_router(state);
        let ended = sign_in_token(&app, &owner.account).await;
        let stranger = signup(&app).await;

        let mut ended_ws = streaming(addr, &pool, &owner.account, &ended).await;
        let mut owner_ws = streaming(addr, &pool, &owner.account, &owner.session).await;
        let mut stranger_ws = streaming(addr, &pool, &stranger.account, &stranger.session).await;

        let auth = Auth::Session(&owner.session);
        let (status, body) = match ends {
            Ends::Revoked => {
                let id = superstow_crypto::session_id_for(&ended);
                let uri = format!("/api/v1/sessions/{id}");
                send(&app, Method::DELETE, &uri, auth, None).await
            }
            Ends::SignedOut => {
                let uri = "/api/v1/auth/sign-out";
                send(&app, Method::POST, uri, Auth::Session(&ended), None).await
            }
            Ends::PassphraseChanged => {
                let change = json!({
                    "current_passphrase_hash": FAKE_HASH,
                    "new_passphrase_hash": "2".repeat(64),
                    "new_kdf_params": kdf_params(),
                    "new_wrapped_key": "dGVzdC13cmFw",
                });
                let uri = "/api/v1/account/passphrase";
                send(&app, Method::POST, uri, auth, Some(change)).await
            }
            Ends::AccountDeleted => {
                let proof = json!({ "passphrase_hash": FAKE_HASH });
                send(&app, Method::DELETE, "/api/v1/account", auth, Some(proof)).await
            }
        };
        assert!(status.is_success(), "{name}: {status} {body}");

        assert_eq!(next_close(&mut ended_ws).await, 4401, "{name}");
        if matches!(ends, Ends::AccountDeleted) {
            assert_eq!(next_close(&mut owner_ws).await, 4401, "{name}");
        } else {
            assert_still_open(&mut owner_ws, name).await;
        }
        assert_still_open(&mut stranger_ws, name).await;
    }
}

/// What no signal reaches is still caught: a session that expires, by the
/// check on the ping timer, and one that ended after its socket was let in
/// but before it was listening, before it is sent anything.
#[tokio::test]
async fn ws_closes_on_a_session_that_ended_unannounced() {
    for (name, before_hello) in [("expired while open", false), ("ended on the way in", true)] {
        let pool = test_pool().await;
        let state = AppState {
            ws_ping_interval: std::time::Duration::from_millis(100),
            ..AppState::for_tests(pool.clone())
        };
        let (addr, owner) = serve_with_account(state).await;
        let expire = sqlx::query(
            "UPDATE sessions SET expires_at = '2020-01-01T00:00:00Z' WHERE account_id = ?",
        )
        .bind(&owner.account);

        let mut ws = if before_hello {
            insert_note_event(&pool, &owner.account, "note_unsent").await;
            let mut ws = ws_connect(addr, &owner.session).await;
            expire.execute(&pool).await.unwrap();
            say_hello(&mut ws).await;
            ws
        } else {
            let ws = streaming(addr, &pool, &owner.account, &owner.session).await;
            expire.execute(&pool).await.unwrap();
            ws
        };
        assert_eq!(next_close(&mut ws).await, 4401, "{name}");
    }
}

async fn say_hello(ws: &mut TestWs) {
    use futures_util::SinkExt;
    let hello = r#"{"type":"hello","since_event_id":0}"#.to_string();
    ws.send(tokio_tungstenite::tungstenite::Message::Text(hello))
        .await
        .unwrap();
}

/// A connection past its hello and listening: the server subscribes before it
/// replays, so once a replayed event is here it hears what comes next.
async fn streaming(
    addr: SocketAddr,
    pool: &superstow_db::DbPool,
    account: &str,
    token: &str,
) -> TestWs {
    let event_id = insert_note_event(pool, account, "note_ready").await;
    let mut ws = ws_connect(addr, token).await;
    say_hello(&mut ws).await;
    while next_json(&mut ws).await["event_id"] != event_id {}
    ws
}

/// The code of the close frame that must be the next thing but pings.
async fn next_close(ws: &mut TestWs) -> u16 {
    use futures_util::StreamExt;
    use tokio_tungstenite::tungstenite::Message as WsMsg;

    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            match ws.next().await {
                Some(Ok(WsMsg::Ping(_))) => {}
                Some(Ok(WsMsg::Close(Some(frame)))) => return frame.code.into(),
                other => panic!("expected a close frame, got {other:?}"),
            }
        }
    })
    .await
    .expect("the socket stayed open")
}

async fn assert_still_open(ws: &mut TestWs, name: &str) {
    use futures_util::StreamExt;
    let heard = tokio::time::timeout(std::time::Duration::from_millis(200), ws.next()).await;
    assert!(heard.is_err(), "{name}: expected silence, got {heard:?}");
}

/// Wait, up to two seconds, for `condition` to hold.
async fn until(condition: impl Fn() -> bool) {
    for _ in 0..200 {
        if condition() {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    panic!("the condition never held");
}

/// A server on a loopback port plus a signed-up account on it.
async fn ws_test_server() -> (AppState, superstow_db::DbPool, SocketAddr, Signup) {
    let pool = test_pool().await;
    let state = AppState::for_tests(pool.clone());
    let (addr, signup) = serve_with_account(state.clone()).await;
    (state, pool, addr, signup)
}

/// Serve this state on a loopback port and sign up an account on it.
async fn serve_with_account(state: AppState) -> (SocketAddr, Signup) {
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
    (addr, signup(&build_router(state)).await)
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

/// Store an event and send it live with its id, as a write does once it has
/// committed, without going through a route.
async fn emit_live(
    state: &AppState,
    pool: &superstow_db::DbPool,
    account_id: &str,
    event_type: &str,
    payload: &Value,
    at: &str,
) {
    let payload = payload.to_string();
    let event_id = superstow_db::events::insert(pool, account_id, event_type, &payload, at)
        .await
        .unwrap();
    state.event_bus.publish(
        account_id,
        std::sync::Arc::new(superstow_engine::events::with_event_id(&payload, event_id)),
    );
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
    use tokio::net::TcpStream;

    // Very short ping interval so the test completes in ~300 ms.
    let state = AppState {
        ws_ping_interval: std::time::Duration::from_millis(100),
        ..test_state().await
    };
    let (addr, Signup { session: token, .. }) = serve_with_account(state).await;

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
