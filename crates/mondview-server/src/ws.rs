//! WebSocket handler. Authenticates via the same auth middleware as REST
//! endpoints (cookie or bearer header set before the WS upgrade), then:
//!
//! 1. Waits for a `{"type":"hello","since_event_id":N}` client frame.
//! 2. Subscribes to the in-process EventBus *before* draining the DB ring-
//!    buffer so no events can slip through the gap.
//! 3. Replays any missed events from the DB in ascending order.
//! 4. Forwards live events as they arrive, pinging on `ws_ping_interval`.
//! 5. Closes if 2 consecutive pings go unanswered (2× the ping interval).

use std::time::Duration;

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Extension, State,
    },
    response::Response,
};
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
    let since_event_id = match recv_hello(&mut socket).await {
        Some(id) => id,
        None => return,
    };

    // Subscribe before draining so we can't miss events that land in the gap.
    let mut rx = state.event_bus.subscribe(&auth.account_id);

    let replay =
        match mondview_db::events::drain_since(&state.db, &auth.account_id, since_event_id).await {
            Ok(rows) => rows,
            Err(_) => return,
        };
    for row in replay {
        if socket.send(Message::Text(row.payload)).await.is_err() {
            return;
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
                        if socket.send(Message::Text((*payload).clone())).await.is_err() {
                            return;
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

async fn recv_hello(socket: &mut WebSocket) -> Option<i64> {
    let Ok(Some(Ok(Message::Text(text)))) =
        time::timeout(Duration::from_secs(10), socket.recv()).await
    else {
        return None;
    };
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    if v.get("type")?.as_str()? != "hello" {
        return None;
    }
    Some(v.get("since_event_id")?.as_i64().unwrap_or(0))
}
