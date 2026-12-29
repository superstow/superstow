//! WebSocket handler. Authenticates via the same auth middleware as REST
//! endpoints (cookie or bearer header set before the WS upgrade), then:
//!
//! 1. Waits for a `{"type":"hello","since_event_id":N,"client_id":"…"}` frame.
//! 2. Subscribes to the in-process EventBus *before* draining the DB ring-
//!    buffer so no events can slip through the gap.
//! 3. Replays any missed events from the DB in ascending order, each with its
//!    `event_id` and `"replayed": true`. If the client resumes from an event
//!    the ring no longer holds, it sends one `{"type":"resync","event_id":N}`
//!    frame instead (N the newest id, to resume from next time): a partial
//!    replay would look complete, so the client is told to re-read
//!    everything.
//! 4. Forwards live events as they arrive (also carrying `event_id`), pinging
//!    on `ws_ping_interval`. A subscriber that falls behind the live channel
//!    is disconnected, so it reconnects and replays what it missed.
//! 5. Closes if 2 consecutive pings go unanswered (2× the ping interval).
//!
//! A socket does not outlive its session. It checks that the session is still
//! there once it has subscribed (so one that ended on the way in is caught),
//! whenever the account's sessions change, and on each ping, which is what
//! catches an expiry; if not, it closes with [`SESSION_ENDED`].
//!
//! After the hello, the client may send
//! `{"type":"presence","visible":bool,"endpoint":"..."}` whenever its page is
//! shown, hidden, focused or left. `visible` is true while the person is
//! looking at the page (current apps send shown and focused; older ones send
//! shown only). A device with a visible connection, known by this session
//! or by the push endpoint named, gets no push notifications (see
//! `push::presence`); nothing else is read from the client.
//!
//! Events whose `origin` equals this connection's `client_id` are skipped —
//! a client never receives the echo of its own write (origin exclusion), so
//! the client's optimistic state isn't churned by its own broadcasts.

use std::time::Duration;

use axum::{
    extract::{
        ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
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
use crate::event_bus::BusMessage;
use crate::push::presence::PresenceGuard;
use crate::state::AppState;

/// The close code of a socket whose session has ended. The app confirms it
/// with a request before it acts on it.
const SESSION_ENDED: u16 = 4401;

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
    let rx = state.event_bus.subscribe(&auth.account_id);
    let presence = state
        .presence
        .connection(&auth.session_id, &auth.account_id);
    if close_if_ended(&mut socket, &state, &auth.session_id).await {
        return;
    }

    if since_event_id > 0 {
        match state
            .engine
            .has_event(&auth.account_id, since_event_id)
            .await
        {
            Ok(true) => {}
            Ok(false) => {
                let Ok(latest) = state.engine.latest_event_id(&auth.account_id).await else {
                    return;
                };
                let resync = serde_json::json!({ "type": "resync", "event_id": latest });
                if socket
                    .send(Message::Text(resync.to_string()))
                    .await
                    .is_err()
                {
                    return;
                }
                return stream_live(socket, rx, client_id, &state, &auth.session_id, presence)
                    .await;
            }
            Err(_) => return,
        }
    }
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
        let payload = superstow_engine::events::replayed_with_event_id(&row.payload, row.event_id);
        if let Some(text) = prepare_for_client(&payload, &client_id) {
            if socket.send(Message::Text(text)).await.is_err() {
                return;
            }
        }
    }

    stream_live(socket, rx, client_id, &state, &auth.session_id, presence).await;
}

/// Close the socket if its session has ended, and say whether it did. A
/// database that does not answer says nothing about the session, so the
/// socket stays and the next check asks again.
async fn close_if_ended(socket: &mut WebSocket, state: &AppState, session_id: &str) -> bool {
    if !matches!(state.engine.session_is_live(session_id).await, Ok(false)) {
        return false;
    }
    let frame = CloseFrame {
        code: SESSION_ENDED,
        reason: "session ended".into(),
    };
    let _ = socket.send(Message::Close(Some(frame))).await;
    true
}

async fn stream_live(
    mut socket: WebSocket,
    mut rx: broadcast::Receiver<BusMessage>,
    client_id: Option<String>,
    state: &AppState,
    session_id: &str,
    mut presence: PresenceGuard,
) {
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
                    Some(Ok(Message::Text(text))) => {
                        if let Some((visible, endpoint)) = presence_of(&text) {
                            presence.set(visible, endpoint);
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => return,
                    _ => {}
                }
            }
            event = rx.recv() => {
                match event {
                    Ok(BusMessage::SessionsEnded) => {
                        if close_if_ended(&mut socket, state, session_id).await {
                            return;
                        }
                    }
                    Ok(BusMessage::Event(payload)) => {
                        if let Some(text) = prepare_for_client(&payload, &client_id) {
                            if socket.send(Message::Text(text)).await.is_err() {
                                return;
                            }
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        // Events were dropped for this subscriber. Close so the
                        // client reconnects and replays from its last event id;
                        // carrying on would leave it silently behind.
                        return;
                    }
                    Err(broadcast::error::RecvError::Closed) => return,
                }
            }
            _ = ping_timer.tick() => {
                if close_if_ended(&mut socket, state, session_id).await {
                    return;
                }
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

/// What a `{"type":"presence","visible":bool,"endpoint":"..."}` frame says:
/// whether the page is visible, and the device's push endpoint in the form
/// subscriptions are stored in, if it named one the server would send to.
/// `None` for any other frame.
fn presence_of(text: &str) -> Option<(bool, Option<String>)> {
    let v: Value = serde_json::from_str(text).ok()?;
    if v.get("type")?.as_str()? != "presence" {
        return None;
    }
    let visible = v.get("visible")?.as_bool()?;
    let endpoint = v
        .get("endpoint")
        .and_then(Value::as_str)
        .and_then(|e| superstow_crypto::webpush::check_endpoint(e).ok())
        .map(|url| url.to_string());
    Some((visible, endpoint))
}

/// Decide how to deliver `payload` to this connection:
/// - an echo of this client's own write (its `origin` equals this
///   connection's `client_id`) is not delivered. Only its id is, as a bare
///   `{"type":"cursor","event_id":N}`, so the client's resume point moves past
///   its own writes too; `None` when the event has no id.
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
        let id = v.get("event_id").and_then(Value::as_i64)?;
        return Some(serde_json::json!({ "type": "cursor", "event_id": id }).to_string());
    }
    if let Some(obj) = v.as_object_mut() {
        obj.remove("origin");
    }
    Some(v.to_string())
}
