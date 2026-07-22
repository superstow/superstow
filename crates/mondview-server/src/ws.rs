//! WebSocket handler. Authenticates via the same auth middleware as REST
//! endpoints (cookie or bearer header set before the WS upgrade), then:
//!
//! 1. Waits for a `{"type":"hello","since_event_id":N,"client_id":"…"}` frame.
//! 2. Subscribes to the in-process EventBus *before* draining the DB ring-
//!    buffer so no events can slip through the gap.
//! 3. Replays any missed events from the DB in ascending order.
//! 4. Forwards live events as they arrive, pinging on `ws_ping_interval`.
//! 5. Closes if 2 consecutive pings go unanswered (2× the ping interval).
//!
//! Events whose `origin` equals this connection's `client_id` are skipped —
//! a client never receives the echo of its own write (origin exclusion), so
//! the client's optimistic state isn't churned by its own broadcasts.

use std::time::Duration;

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Extension, State,
    },
    response::Response,
};
use serde_json::Value;
use tokio::{
    sync::broadcast,
    time::{self, interval},
};

use crate::auth::AuthContext;
use crate::state::AppState;

pub async fn handler(
    ws: WebSocketUpgrade,
    Extension(auth): Extension<AuthContext>,
    State(state): State<AppState>,
) -> Response {
    ws.on_upgrade(move |socket| handle_socket(socket, auth, state))
}

async fn handle_socket(mut socket: WebSocket, auth: AuthContext, state: AppState) {
    let (since_event_id, client_id) = match recv_hello(&mut socket).await {
        Some(hello) => hello,
        None => return,
    };

    // Subscribe before draining so we can't miss events that land in the gap.
    let mut rx = state.event_bus.subscribe(&auth.account_id);

    // A replay failure drops the socket rather than serving a partial history:
    // a client that reconnects and silently missed events is worse than one that
    // reconnects again.
    let replay = match state
        .engine
        .replay_events(&auth.account_id, since_event_id)
        .await
    {
        Ok(rows) => rows,
        Err(_) => return,
    };
    for row in replay {
        if let Some(text) = prepare_for_client(&row.payload, &client_id) {
            if socket.send(Message::Text(text)).await.is_err() {
                return;
            }
        }
    }

    // missed_pongs: consecutive pings sent without a Pong reply.
    // Two consecutive ≈ 60 s of silence → close.
    let mut missed_pongs: u8 = 0;
    let mut ping_timer = interval(state.ws_ping_interval);
    ping_timer.tick().await; // consume the immediate first tick

    loop {
        tokio::select! {
            msg = socket.recv() => {
                match msg {
                    Some(Ok(Message::Pong(_))) => { missed_pongs = 0; }
                    Some(Ok(Message::Close(_))) | None => return,
                    _ => {}
                }
            }
            event = rx.recv() => {
                match event {
                    Ok(payload) => {
                        if let Some(text) = prepare_for_client(&payload, &client_id) {
                            if socket.send(Message::Text(text)).await.is_err() {
                                return;
                            }
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        // Client will replay on next reconnect via since_event_id.
                    }
                    Err(broadcast::error::RecvError::Closed) => return,
                }
            }
            _ = ping_timer.tick() => {
                if socket.send(Message::Ping(vec![])).await.is_err() {
                    return;
                }
                missed_pongs += 1;
                if missed_pongs >= 2 {
                    return;
                }
            }
        }
    }
}

async fn recv_hello(socket: &mut WebSocket) -> Option<(i64, Option<String>)> {
    let Ok(Some(Ok(Message::Text(text)))) =
        time::timeout(Duration::from_secs(10), socket.recv()).await
    else {
        return None;
    };
    let v: Value = serde_json::from_str(&text).ok()?;
    if v.get("type")?.as_str()? != "hello" {
        return None;
    }
    let since = v.get("since_event_id").and_then(Value::as_i64).unwrap_or(0);
    // Cap the client id so a crafted hello can't pin an oversized String for
    // the connection lifetime. Empty/oversized -> treated as absent.
    let client_id = v
        .get("client_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= 64)
        .map(str::to_owned);
    Some((since, client_id))
}

/// Decide how to deliver `payload` to this connection:
/// - `None`  -> the event is an echo of this client's own write (its `origin`
///   equals this connection's `client_id`); skip it.
/// - `Some`  -> deliver, with the `origin` field stripped. `origin` is a
///   routing-only marker; it must never be exposed to a peer (otherwise one
///   tab could harvest another's id and selectively suppress its events).
///
/// Payloads we don't manage (non-JSON, or without an `origin`, e.g. proposal
/// events) are forwarded verbatim — no needless re-serialisation.
fn prepare_for_client(payload: &str, client_id: &Option<String>) -> Option<String> {
    let Ok(mut v) = serde_json::from_str::<Value>(payload) else {
        return Some(payload.to_owned());
    };
    let Some(origin) = v.get("origin").and_then(Value::as_str) else {
        return Some(payload.to_owned());
    };
    if client_id.as_deref() == Some(origin) {
        return None;
    }
    if let Some(obj) = v.as_object_mut() {
        obj.remove("origin");
    }
    Some(v.to_string())
}
