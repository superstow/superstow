//! Pairing registration: the desktop presents its account's provision
//! credential once, and the relay writes a relay pairing into that account's
//! tenant file and indexes it in the control plane.
//!
//! The credential is **per-account by construction** — it is presented as
//! `<account_id>.<secret>` and looked up in a table keyed by account — so no
//! server-wide bootstrap credential can exist. A leaked credential is one
//! tenant's problem.
//!
//! The wrap the desktop submits is verified to open under the pairing key
//! with the shared-key wrap tag before anything is stored. The relay cannot
//! know it is the *right* key — it never sees the shared key itself — but a
//! wrap under the wrong tag (the vault's content key, say) fails here, at
//! provisioning, instead of failing every future agent request.

use std::net::SocketAddr;

use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::Engine as _;
use remstow_core::{ad_for_shared_key_wrap, decrypt_envelope};
use remstow_engine::PairingCreateInput;

use crate::relay::{bearer, rfc3339_expired, RelayState};

/// How many provisioning attempts one source IP may make per window. The
/// credential is high-entropy, so this bounds brute force without touching a
/// legitimate desktop. Read by [`RelayState::new`].
pub(crate) const PROVISION_ATTEMPTS_PER_MINUTE: u32 = 10;

// `Result<_, Response>` is axum's idiom for a handler that can refuse. The lint
// assumes a large `Err` weighs down a hot path; an HTTP handler returns once,
// and `Box<Response>` does not implement `IntoResponse`, so there is no smaller
// type to hand back.
#[allow(clippy::result_large_err)]
pub async fn provision(
    State(relay): State<RelayState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(req): Json<remstow_sync::ProvisionRequest>,
) -> Result<Json<remstow_sync::ProvisionResponse>, Response> {
    if !relay.provision_limiter.check(addr.ip()) {
        return Err(too_many_requests());
    }

    // The credential names its own account: `<account_id>.<secret>`. The
    // lookup is by that account, so a credential for one account cannot
    // provision another, whatever account the body might wish for.
    let token = bearer(&headers).ok_or_else(unauthorized)?;
    let (claimed_account, _) = token.split_once('.').ok_or_else(unauthorized)?;
    let credential = relay
        .map
        .provision_credential(claimed_account)
        .await
        .ok_or_else(unauthorized)?;
    if credential
        .expires_at
        .as_deref()
        .is_some_and(rfc3339_expired)
    {
        return Err(unauthorized());
    }
    // `verify_pairing_bearer` checks that the token's id half matches
    // `claimed_account` and that the secret's SHA-256 matches the stored
    // hash, in constant time. The credential reuses that token shape.
    if !remstow_core::verify_pairing_bearer(token, &credential.secret_hash, claimed_account) {
        return Err(unauthorized());
    }

    // The tenant file is checkout's work. A credential without one means the
    // account is real but the relay is not ready; refusing leaves no file
    // behind and no partial state.
    let handle = relay
        .map
        .handle_for(claimed_account)
        .await
        .ok_or_else(tenant_missing)?;

    // The pairing key must be a usable key, and the wrap must authenticate
    // under the shared-key tag with it. Neither proves the wrap carries the
    // right key — only the desktop knows that — but a mis-tagged wrap is
    // refused here instead of surfacing as an undecryptable pairing later.
    let pairing_key = decode_pairing_key(&req.pairing_key).ok_or_else(bad_wrap)?;
    let opened = match decrypt_envelope(
        &req.wrapped_shared_key,
        &pairing_key,
        &ad_for_shared_key_wrap(claimed_account),
    ) {
        Ok(opened) => opened,
        Err(_) => return Err(bad_wrap()),
    };
    if opened.len() != 32 {
        return Err(bad_wrap());
    }

    // Pairing material goes into the tenant file sealed under the server's
    // at-rest key, bound to (account, pairing id) so a value cannot be
    // transplanted between rows or tenant files. The id is needed for the
    // binding before the row exists, so it is minted here rather than read
    // back — `create_pairing` accepts a caller-minted id and this is the
    // only place that can know it in advance.
    let pairing_id = remstow_core::new_pairing_id();
    let sealed_pairing_key = crate::at_rest::seal_at_rest(
        &relay.config.at_rest_key,
        claimed_account,
        &pairing_id,
        &req.pairing_key,
    )
    .map_err(|_| internal_error_response())?;
    let sealed_shared_wrap = crate::at_rest::seal_at_rest(
        &relay.config.at_rest_key,
        claimed_account,
        &pairing_id,
        &req.wrapped_shared_key,
    )
    .map_err(|_| internal_error_response())?;

    let (row, bearer_token) = handle
        .engine
        .create_pairing_with_id(
            claimed_account,
            &pairing_id,
            PairingCreateInput {
                label: req.label,
                wrapped_content_key: sealed_shared_wrap,
                pairing_key: sealed_pairing_key,
                ttl_days: req.ttl_days,
            },
        )
        .await
        .map_err(reject)?;

    // The index row is what makes the pairing live. Written after the
    // pairing row: a crash between the two leaves an inert row in the tenant
    // file that authenticates nothing, and the desktop re-provisions.
    let now = time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default();
    relay
        .map
        .index_pairing(&row.pairing_id, claimed_account, &now)
        .await
        .map_err(|_| internal_error_response())?;

    Ok(Json(remstow_sync::ProvisionResponse {
        pairing_id: row.pairing_id,
        bearer_token,
        account_id: claimed_account.to_string(),
    }))
}

fn decode_pairing_key(encoded: &str) -> Option<[u8; 32]> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .ok()?;
    <[u8; 32]>::try_from(bytes.as_slice()).ok()
}

fn reject(e: remstow_engine::EngineError) -> Response {
    let status = match e {
        remstow_engine::EngineError::InvalidInput(_) => StatusCode::BAD_REQUEST,
        _ => StatusCode::INTERNAL_SERVER_ERROR,
    };
    (status, e.to_string()).into_response()
}

fn bad_wrap() -> Response {
    (
        StatusCode::BAD_REQUEST,
        "wrapped_shared_key does not authenticate under the pairing key with \
         the shared-key wrap tag; mint it with wrap_shared_key_for_pairing",
    )
        .into_response()
}

fn tenant_missing() -> Response {
    (
        StatusCode::CONFLICT,
        "this account has no relay tenant file; it is created at checkout, \
         never by a request",
    )
        .into_response()
}

fn too_many_requests() -> Response {
    (
        StatusCode::TOO_MANY_REQUESTS,
        "too many provisioning attempts; try again in a minute",
    )
        .into_response()
}

fn unauthorized() -> Response {
    (StatusCode::UNAUTHORIZED, "unauthorized").into_response()
}

pub(crate) fn internal_error_response() -> Response {
    (StatusCode::INTERNAL_SERVER_ERROR, "internal error").into_response()
}
