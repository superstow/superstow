//! Plan, usage, checkout and the payment provider's webhook.

use axum::{
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode},
    Extension, Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use superstow_engine::billing::{PaidOrder, RefundedOrder, DURATIONS_MONTHS};

use crate::auth::AuthContext;
use crate::billing::{create_checkout, now_secs, verify_webhook};
use crate::client_ip::ClientIp;
use crate::error::{ApiError, ApiErrorCode, ApiResult};
use crate::state::AppState;

/// `GET /api/v1/billing`: the plan, what is used against it, and whether this
/// server takes payments at all.
pub async fn summary(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
) -> ApiResult<Json<Value>> {
    let plan = state.engine.plan(&ctx.account_id).await?;
    let usage = state.engine.usage(&ctx.account_id).await?;
    let payments = state.engine.list_payments(&ctx.account_id).await?;
    Ok(Json(json!({
        "enabled": state.polar.is_some(),
        "plan": if plan.paid { "paid" } else { "free" },
        "paid_through_at": plan.paid_through,
        "storage_used": usage.storage_bytes,
        "storage_limit": plan.storage_limit,
        "limits": state.polar.is_some(),
        "bridges_used": usage.bridges,
        "bridge_limit": plan.bridge_limit,
        "payments": payments.iter().map(|p| json!({
            "months": p.months,
            "amount_cents": p.amount_cents,
            "currency": p.currency,
            "status": p.status,
            "created_at": p.created_at,
        })).collect::<Vec<_>>(),
    })))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CheckoutRequest {
    pub months: i64,
}

/// `POST /api/v1/billing/checkout`: a hosted checkout for N months, as a URL
/// to send the browser to.
pub async fn checkout(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Json(req): Json<CheckoutRequest>,
) -> ApiResult<Json<Value>> {
    let Some(config) = state.polar.as_deref() else {
        return Err(ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            ApiErrorCode::ServerError,
            "this server does not take payments",
        ));
    };
    if !DURATIONS_MONTHS.contains(&req.months) {
        return Err(ApiError::invalid_input("months must be 1, 3, 6 or 12"));
    }
    if !state.checkout_limiter.check(ctx.account_id.clone()) {
        return Err(ApiError::rate_limited(
            "too many checkouts; try again in a while",
        ));
    }
    let url = create_checkout(&state.http, config, &ctx.account_id, req.months)
        .await
        .map_err(|e| {
            ApiError::new(
                StatusCode::BAD_GATEWAY,
                ApiErrorCode::ServerError,
                e.to_string(),
            )
        })?;
    Ok(Json(json!({ "url": url })))
}

fn header<'a>(headers: &'a HeaderMap, name: &str) -> &'a str {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
}

/// `POST /api/v1/billing/polar-webhook`: Polar's report of a paid or refunded
/// order. Verified against the raw body, applied once.
///
/// Anything signed but not for us (another event, an unknown product, a
/// partial refund) is acknowledged with 202 and ignored, so Polar does not
/// retry it and eventually disable the endpoint. A retried delivery is safe:
/// each order applies once, by its id.
pub async fn polar_webhook(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<StatusCode> {
    let Some(config) = state.polar.as_deref() else {
        return Err(ApiError::not_found("no payments here"));
    };
    let id = header(&headers, "webhook-id");
    if !verify_webhook(
        &config.webhook_secret,
        id,
        header(&headers, "webhook-timestamp"),
        header(&headers, "webhook-signature"),
        &body,
        now_secs(),
    ) {
        return Err(ApiError::not_authenticated("bad signature"));
    }
    let event: Value =
        serde_json::from_slice(&body).map_err(|_| ApiError::invalid_input("not JSON"))?;
    let order = &event["data"];
    let order_id = order["id"].as_str().unwrap_or_default();
    match event["type"].as_str() {
        Some("order.paid") => {
            let account_id = order["metadata"]["account_id"].as_str().unwrap_or_default();
            let months = order["metadata"]["months"].as_i64().unwrap_or_default();
            // The product paid for must be the one for that many months: the
            // metadata is ours, but only the product says what was bought.
            let product_months = order["product_id"]
                .as_str()
                .and_then(|p| config.months_for_product(p));
            if order_id.is_empty() || account_id.is_empty() || product_months != Some(months) {
                eprintln!("billing: ignored order {order_id}: product and duration disagree");
                return Ok(StatusCode::ACCEPTED);
            }
            let applied = state
                .engine
                .record_paid_order(PaidOrder {
                    provider: "polar",
                    order_id: order_id.to_string(),
                    account_id: account_id.to_string(),
                    months,
                    amount_cents: order["total_amount"].as_i64().unwrap_or(0),
                    currency: order["currency"].as_str().unwrap_or("usd").to_string(),
                })
                .await;
            match applied {
                Ok(_) => Ok(StatusCode::OK),
                // An account closed before its payment arrived: nothing to
                // extend; the operator refunds from Polar. Acknowledged, so
                // it is not retried. Any other failure is a 5xx, so Polar
                // retries it rather than the payment being lost.
                Err(superstow_engine::EngineError::NotFound(_)) => {
                    eprintln!("billing: order {order_id} paid for a closed account");
                    Ok(StatusCode::ACCEPTED)
                }
                Err(e) => Err(e.into()),
            }
        }
        Some("order.refunded") if order["status"].as_str() == Some("refunded") => {
            if order_id.is_empty() {
                return Ok(StatusCode::ACCEPTED);
            }
            state
                .engine
                .record_refund(RefundedOrder {
                    provider: "polar",
                    order_id: order_id.to_string(),
                    account_id: order["metadata"]["account_id"].as_str().map(str::to_string),
                    months: order["product_id"]
                        .as_str()
                        .and_then(|p| config.months_for_product(p)),
                })
                .await?;
            Ok(StatusCode::OK)
        }
        _ => Ok(StatusCode::ACCEPTED),
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DeleteAccountRequest {
    pub passphrase_hash: String,
}

/// `DELETE /api/v1/account`: erase the account and everything it owns, after
/// proving the passphrase. Rate-limited per host, and a wrong passphrase
/// counts against this session's guess budget.
pub async fn delete_account(
    State(state): State<AppState>,
    client_ip: ClientIp,
    Extension(ctx): Extension<AuthContext>,
    Json(req): Json<DeleteAccountRequest>,
) -> ApiResult<StatusCode> {
    if !state.host_guess_limiter.check(client_ip.0) {
        return Err(ApiError::rate_limited("too many attempts"));
    }
    state
        .engine
        .delete_account(&ctx.account_id, &ctx.session_id, &req.passphrase_hash)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}
