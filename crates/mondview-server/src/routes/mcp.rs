//! MCP pairing management endpoints.

use axum::{
    extract::{Extension, Path, State},
    http::StatusCode,
    Json,
};
use mondview_db::pairings::PairingRow;
use mondview_engine::PairingCreateInput;

use crate::auth::AuthContext;
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use crate::wire::{McpPairing, PairingCreateRequest, PairingCreateResponse, PairingRemintRequest};

fn pairing_from_row(row: &PairingRow) -> McpPairing {
    McpPairing {
        pairing_id: row.pairing_id.clone(),
        label: row.label.clone(),
        created_at: row.created_at.clone(),
        last_used_at: row.last_used_at.clone(),
        revoked_at: row.revoked_at.clone(),
        expires_at: row.expires_at.clone(),
        rate_limit_per_minute: row.rate_limit_per_minute.unwrap_or(60),
        auto_accept_hourly_cap: row.auto_accept_hourly_cap.unwrap_or(240),
    }
}

/// PATCH a pairing's rate limits (Settings → MCP Clients). Bounded.
pub async fn update_limits(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path(pairing_id): Path<String>,
    Json(req): Json<crate::wire::PairingLimitsRequest>,
) -> ApiResult<Json<McpPairing>> {
    let row = state
        .engine
        .update_pairing_limits(
            &ctx.account_id,
            &pairing_id,
            req.rate_limit_per_minute,
            req.auto_accept_hourly_cap,
        )
        .await?;
    Ok(Json(pairing_from_row(&row)))
}

pub async fn create(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Json(req): Json<PairingCreateRequest>,
) -> ApiResult<Json<PairingCreateResponse>> {
    let (row, bearer_token) = state
        .engine
        .create_pairing(
            &ctx.account_id,
            PairingCreateInput {
                label: req.label,
                wrapped_content_key: req.wrapped_content_key,
                pairing_key: req.pairing_key,
                ttl_days: req.ttl_days,
            },
        )
        .await?;

    Ok(Json(PairingCreateResponse {
        pairing: pairing_from_row(&row),
        bearer_token,
    }))
}

/// Rotate a pairing's bearer, returning the new one exactly once.
pub async fn remint(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path(pairing_id): Path<String>,
    Json(req): Json<PairingRemintRequest>,
) -> ApiResult<Json<PairingCreateResponse>> {
    let (row, bearer_token) = state
        .engine
        .remint_pairing(&ctx.account_id, &pairing_id, req.ttl_days)
        .await?;
    Ok(Json(PairingCreateResponse {
        pairing: pairing_from_row(&row),
        bearer_token,
    }))
}

pub async fn list(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
) -> ApiResult<Json<Vec<McpPairing>>> {
    let rows = state.engine.list_pairings(&ctx.account_id).await?;
    Ok(Json(rows.iter().map(pairing_from_row).collect()))
}

pub async fn revoke(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path(pairing_id): Path<String>,
) -> ApiResult<StatusCode> {
    let found = state
        .engine
        .revoke_pairing(&ctx.account_id, &pairing_id)
        .await?;
    if !found {
        return Err(ApiError::not_found("pairing not found"));
    }
    Ok(StatusCode::NO_CONTENT)
}
