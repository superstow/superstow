//! MCP pairing management endpoints.

use axum::{
    extract::{Extension, Path, State},
    http::StatusCode,
    Json,
};
use mondview_core::new_pairing_id;
use mondview_db::pairings::{self, PairingRow};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

use crate::auth::AuthContext;
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use crate::wire::{McpPairing, PairingCreateRequest, PairingCreateResponse};

fn now_iso() -> String {
    OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .expect("Rfc3339 formatting is infallible")
}

fn pairing_from_row(row: &PairingRow) -> McpPairing {
    McpPairing {
        pairing_id: row.pairing_id.clone(),
        label: row.label.clone(),
        created_at: row.created_at.clone(),
        last_used_at: row.last_used_at.clone(),
        revoked_at: row.revoked_at.clone(),
    }
}

pub async fn create(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Json(req): Json<PairingCreateRequest>,
) -> ApiResult<Json<PairingCreateResponse>> {
    if req.label.is_empty() || req.label.len() > 64 {
        return Err(ApiError::invalid_input("label must be 1–64 characters"));
    }
    if req.wrapped_content_key.is_empty() {
        return Err(ApiError::invalid_input("wrapped_content_key is required"));
    }
    if req.pairing_key.is_empty() {
        return Err(ApiError::invalid_input("pairing_key is required"));
    }

    let pairing_id = new_pairing_id();
    let (bearer_token, bearer_token_hash) = mondview_core::generate_pairing_bearer(&pairing_id);
    let now = now_iso();

    pairings::insert(
        &state.db,
        &PairingRow {
            pairing_id: pairing_id.clone(),
            account_id: ctx.account_id.clone(),
            label: req.label.clone(),
            wrapped_content_key: Some(req.wrapped_content_key),
            pairing_key: Some(req.pairing_key),
            bearer_token_hash: Some(bearer_token_hash),
            created_at: now,
            last_used_at: None,
            revoked_at: None,
        },
    )
    .await?;

    let row = pairings::get_by_id(&state.db, &pairing_id, &ctx.account_id)
        .await?
        .ok_or_else(|| ApiError::not_found("pairing not found after insert"))?;

    Ok(Json(PairingCreateResponse {
        pairing: pairing_from_row(&row),
        bearer_token,
    }))
}

pub async fn list(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
) -> ApiResult<Json<Vec<McpPairing>>> {
    let rows = pairings::list_for_account(&state.db, &ctx.account_id).await?;
    Ok(Json(rows.iter().map(pairing_from_row).collect()))
}

pub async fn revoke(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path(pairing_id): Path<String>,
) -> ApiResult<StatusCode> {
    let found = pairings::revoke(&state.db, &pairing_id, &ctx.account_id, &now_iso()).await?;
    if !found {
        return Err(ApiError::not_found("pairing not found"));
    }
    Ok(StatusCode::NO_CONTENT)
}
