//! Web Push for this session's device: whether the server can send, the
//! subscription and its two switches, and a test notification.

use std::sync::Arc;

use axum::{extract::State, http::StatusCode, Extension, Json};
use serde::{Deserialize, Serialize};
use superstow_crypto::webpush::{self, EndpointError};
use superstow_engine::PushSubscriptionInput;

use crate::auth::AuthContext;
use crate::error::{ApiError, ApiResult};
use crate::push::{dispatcher, message, PushService};
use crate::state::AppState;

/// What `GET /api/v1/push` answers, for this session.
#[derive(Debug, Serialize)]
pub struct PushStatus {
    /// Whether this server sends notifications at all.
    pub available: bool,
    /// The key a browser subscribes with, base64url; `None` when unavailable.
    pub public_key: Option<String>,
    /// Whether this session has a subscription.
    pub subscribed: bool,
    pub waiting: bool,
    pub landed: bool,
}

#[derive(Debug, Deserialize)]
pub struct SubscriptionKeys {
    pub p256dh: String,
    pub auth: String,
}

/// A browser's subscription, as `PushSubscription.toJSON()` gives it, and the
/// switches. A switch left out keeps the device's choice, or is on for a
/// device new to the account.
#[derive(Debug, Deserialize)]
pub struct SaveSubscription {
    pub endpoint: String,
    pub keys: SubscriptionKeys,
    #[serde(default)]
    pub waiting: Option<bool>,
    #[serde(default)]
    pub landed: Option<bool>,
}

fn available(state: &AppState) -> ApiResult<&Arc<PushService>> {
    state
        .push
        .as_ref()
        .ok_or_else(|| ApiError::not_found("notifications are not set up on this server"))
}

async fn status_for(state: &AppState, session_id: &str) -> ApiResult<PushStatus> {
    let Some(push) = &state.push else {
        return Ok(PushStatus {
            available: false,
            public_key: None,
            subscribed: false,
            waiting: true,
            landed: true,
        });
    };
    let row = state.engine.push_subscription(session_id).await?;
    Ok(PushStatus {
        available: true,
        public_key: Some(push.config.key.public_key()),
        subscribed: row.is_some(),
        waiting: row.as_ref().is_none_or(|r| r.notify_waiting),
        landed: row.as_ref().is_none_or(|r| r.notify_landed),
    })
}

pub async fn get(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
) -> ApiResult<Json<PushStatus>> {
    Ok(Json(status_for(&state, &auth.session_id).await?))
}

pub async fn save(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Json(body): Json<SaveSubscription>,
) -> ApiResult<Json<PushStatus>> {
    let push = available(&state)?;
    if let Err(wait) = push.save_limiter.try_acquire(auth.session_id.clone()) {
        return Err(ApiError::rate_limited_for(
            "too many changes to notifications; try again shortly",
            wait,
        ));
    }
    // A push service missing from the list shows up here, by host only.
    if let Err(EndpointError::UnknownService(host)) = webpush::check_endpoint(&body.endpoint) {
        eprintln!("push: refused a subscription at {host}, not a known push service");
    }
    state
        .engine
        .save_push_subscription(
            &auth.account_id,
            &auth.session_id,
            PushSubscriptionInput {
                endpoint: body.endpoint,
                p256dh: body.keys.p256dh,
                auth: body.keys.auth,
                waiting: body.waiting,
                landed: body.landed,
            },
        )
        .await?;
    Ok(Json(status_for(&state, &auth.session_id).await?))
}

pub async fn delete(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
) -> ApiResult<StatusCode> {
    state
        .engine
        .delete_push_subscription(&auth.session_id)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Send the test notification to this session's device. Answers once it is
/// on its way: the push service's own answer can take a while.
pub async fn test(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
) -> ApiResult<StatusCode> {
    let push = available(&state)?.clone();
    if let Err(wait) = push.test_limiter.try_acquire(auth.session_id.clone()) {
        return Err(ApiError::rate_limited_for(
            "too many test notifications; try again shortly",
            wait,
        ));
    }
    let target = state
        .engine
        .push_subscription(&auth.session_id)
        .await?
        .ok_or_else(|| ApiError::not_found("notifications are not on for this device"))?;
    let engine = state.engine.clone();
    tokio::spawn(async move {
        let message = message::test_message(&push.config.public_url);
        dispatcher::deliver(&engine, push.sender.as_ref(), &target, &message).await;
    });
    Ok(StatusCode::ACCEPTED)
}
