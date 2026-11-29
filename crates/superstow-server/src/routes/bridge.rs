//! Bridge endpoints.
//!
//! Three audiences, kept apart by how each authenticates:
//!
//! - **A bridge asking to be approved** (no credential yet): create a request,
//!   poll it with the secret only it holds. Rate-limited per IP.
//! - **An approved bridge** (`Authorization: Bridge <token>`): its session and
//!   wrapped shared key, the shared notes, a shared note's head (or several
//!   at once), and the shared rules. Nothing private is reachable here; the
//!   queries filter on the note's level and key, not on anything the bridge
//!   sends.
//! - **The signed-in browser** (the normal session): find a request by its
//!   fingerprint, approve it, list, rename and revoke bridges. There is no deny: a
//!   request belongs to no account until one approves it, and anyone who has
//!   seen the code can find it, so a deny from them must not reach the bridge.
//!   The browser just drops a request it refuses, and it expires.
//!
//! A bridge token is not a session: the session middleware accepts only
//! `Bearer` and the session cookie, and this one only `Bridge`.

use std::collections::HashSet;
use std::net::{IpAddr, Ipv6Addr};

use axum::{
    extract::{Path, Query, Request, State},
    http::{HeaderMap, StatusCode},
    middleware::Next,
    response::Response,
    Extension, Json,
};
use serde::Deserialize;
use superstow_db::bridges::{BridgeRow, SharedHeadRow};
use superstow_engine::bridges::{BridgeProposalInput, PollOutcome};

use super::notes::{client_origin, HeadsInput, HEADS_RESPONSE_BUDGET, MAX_HEADS_PER_REQUEST};
use crate::auth::AuthContext;
use crate::client_ip::ClientIp;
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;
use crate::wire::{
    Bridge, BridgeApproveRequest, BridgeCreateRequest, BridgeCreated, BridgePoll,
    BridgePollRequest, BridgeProposalResult, BridgeRenameRequest, BridgeRequestView, BridgeSession,
    SharedDoc, SharedHeads, SharedNote, SharedSnapshot,
};

/// The newest bridge release, announced to bridges in their session so an
/// older one can tell its agent. Kept equal to the bridge crate's version (a
/// test checks it), so bumping that version means the next server deploy
/// announces it. Push the `bridge-v<version>` tag and confirm the package is
/// on npm before that server is released: a bridge told to move to a version
/// npm does not have yet cannot follow the advice.
pub const LATEST_BRIDGE_VERSION: &str = "0.1.0";

/// The longest `User-Agent` read for a version; anything longer is ignored.
const MAX_BRIDGE_USER_AGENT: usize = 40;

/// The version in a bridge's `User-Agent` (`superstow-bridge/1.2.3`, with an
/// optional `-pre-release` or `+build` suffix), or `None` for anything else:
/// another client, junk, or a value too long to be one.
pub(crate) fn client_version_from_ua(ua: &str) -> Option<String> {
    if ua.len() > MAX_BRIDGE_USER_AGENT {
        return None;
    }
    let version = ua.strip_prefix("superstow-bridge/")?;
    let (core, suffix) = match version.find(['-', '+']) {
        Some(at) => (&version[..at], Some(&version[at + 1..])),
        None => (version, None),
    };
    let numeric = |p: &str| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit());
    let parts: Vec<&str> = core.split('.').collect();
    if parts.len() != 3 || !parts.iter().all(|p| numeric(p)) {
        return None;
    }
    if let Some(suffix) = suffix {
        let allowed = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'+');
        if suffix.is_empty() || !suffix.bytes().all(allowed) {
            return None;
        }
    }
    Some(version.to_string())
}

/// The approved bridge making this request.
#[derive(Debug, Clone)]
pub struct BridgeContext {
    pub bridge: BridgeRow,
}

/// Resolve `Authorization: Bridge <token>` to a bridge, or 401.
pub async fn middleware(
    State(state): State<AppState>,
    mut req: Request,
    next: Next,
) -> Result<Response, ApiError> {
    let token = req
        .headers()
        .get(http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bridge "))
        .map(str::trim)
        .filter(|t| !t.is_empty() && t.len() <= 256)
        .ok_or_else(|| ApiError::not_authenticated("missing bridge token"))?
        .to_string();
    let client_version = req
        .headers()
        .get(http::header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .and_then(client_version_from_ua);
    let bridge = state
        .engine
        .authenticate_bridge(&token, client_version.as_deref())
        .await?;
    state
        .bridge_limiter
        .try_acquire(bridge.pairing_id.clone())
        .map_err(|wait| ApiError::rate_limited_for("too many requests from this bridge", wait))?;
    req.extensions_mut().insert(BridgeContext { bridge });
    Ok(next.run(req).await)
}

fn view(bridge: BridgeRow) -> Bridge {
    let fingerprint =
        superstow_engine::bridges::fingerprint_of(&bridge.public_key).unwrap_or_default();
    Bridge {
        bridge_id: bridge.pairing_id,
        label: bridge.label,
        public_key: bridge.public_key,
        fingerprint,
        shared_key_version: bridge.shared_key_version.unwrap_or(0),
        created_at: bridge.created_at,
        last_used_at: bridge.last_used_at,
        revoked_at: bridge.revoked_at,
        client_version: bridge.client_version,
    }
}

/* ───────────────────────── a bridge asking to be approved ───────────────────────── */

/// `POST /api/v1/bridge/requests`
pub async fn create_request(
    State(state): State<AppState>,
    ClientIp(client_ip): ClientIp,
    Json(req): Json<BridgeCreateRequest>,
) -> ApiResult<(StatusCode, Json<BridgeCreated>)> {
    state
        .bridge_request_limiter
        .try_acquire(client_ip)
        .map_err(|wait| ApiError::rate_limited_for("too many bridge requests", wait))?;
    let created = state
        .engine
        .create_bridge_request(&req.public_key, &req.label, Some(&client_ip.to_string()))
        .await?;
    Ok((
        StatusCode::CREATED,
        Json(BridgeCreated {
            request_id: created.row.request_id,
            poll_secret: created.poll_secret,
            fingerprint: created.row.fingerprint,
            expires_at: created.row.expires_at,
        }),
    ))
}

/// `POST /api/v1/bridge/requests/:id/poll`
pub async fn poll_request(
    State(state): State<AppState>,
    ClientIp(client_ip): ClientIp,
    Path(request_id): Path<String>,
    Json(req): Json<BridgePollRequest>,
) -> ApiResult<Json<BridgePoll>> {
    // A poll is cheap, but a wrong secret is a guess: bounded per source.
    state
        .bridge_poll_limiter
        .try_acquire(client_ip)
        .map_err(|wait| ApiError::rate_limited_for("too many polls", wait))?;
    let outcome = state
        .engine
        .poll_bridge_request(&request_id, &req.poll_secret)
        .await?;
    Ok(Json(match outcome {
        PollOutcome::Pending => BridgePoll::Pending,
        PollOutcome::Approved { token } => BridgePoll::Approved { token },
        PollOutcome::Expired => BridgePoll::Expired,
    }))
}

/* ──────────────────────────────── an approved bridge ──────────────────────────────── */

/// `GET /api/v1/bridge/session`
pub async fn session(Extension(ctx): Extension<BridgeContext>) -> ApiResult<Json<BridgeSession>> {
    let wrapped = ctx
        .bridge
        .wrapped_content_key
        .clone()
        .ok_or_else(|| ApiError::not_authenticated("bridge revoked"))?;
    Ok(Json(BridgeSession {
        bridge_id: ctx.bridge.pairing_id,
        account_id: ctx.bridge.account_id,
        shared_key_version: ctx.bridge.shared_key_version.unwrap_or(0),
        wrapped_shared_key: wrapped,
        latest_bridge_version: Some(LATEST_BRIDGE_VERSION.to_string()),
        label: ctx.bridge.label,
    }))
}

/// `GET /api/v1/bridge/notes`: shared and trusted live notes, sealed.
pub async fn notes(
    State(state): State<AppState>,
    Extension(ctx): Extension<BridgeContext>,
) -> ApiResult<Json<Vec<SharedNote>>> {
    let rows = state
        .engine
        .bridge_shared_notes(&ctx.bridge.account_id)
        .await?;
    Ok(Json(
        rows.into_iter()
            .map(|r| SharedNote {
                note_id: r.note_id,
                meta: r.meta,
                meta_version: r.meta_version,
                access: r.access,
                seal_key: r.seal_key,
                updated_at: r.updated_at,
                head_snapshot_id: r.head_snapshot_id,
            })
            .collect(),
    ))
}

/// `GET /api/v1/bridge/notes/:id`: a shared note's head, sealed.
pub async fn note(
    State(state): State<AppState>,
    Extension(ctx): Extension<BridgeContext>,
    Path(note_id): Path<String>,
) -> ApiResult<Json<SharedSnapshot>> {
    let head = state
        .engine
        .bridge_shared_head(&ctx.bridge.account_id, &note_id)
        .await?;
    Ok(Json(shared_snapshot(head)))
}

fn shared_snapshot(head: SharedHeadRow) -> SharedSnapshot {
    SharedSnapshot {
        note_id: head.note_id,
        snapshot_id: head.snapshot_id,
        ciphertext: head.payload,
        seal_key: head.seal_key,
    }
}

/// `POST /api/v1/bridge/notes/heads`: several shared notes' heads in one
/// request, so a bridge searching its notes pays one request per hundred
/// rather than one per note. Each is read under the per-note read's rules,
/// and a note the bridge may not read is left out exactly as a missing one
/// is. As in the browser's heads route, a response that reaches its size
/// budget stops early; `remaining` names the ids it did not get to.
pub async fn heads(
    State(state): State<AppState>,
    Extension(ctx): Extension<BridgeContext>,
    Json(input): Json<HeadsInput>,
) -> ApiResult<Json<SharedHeads>> {
    if input.note_ids.len() > MAX_HEADS_PER_REQUEST {
        return Err(ApiError::invalid_input(format!(
            "at most {MAX_HEADS_PER_REQUEST} notes per request"
        )));
    }
    let mut seen = HashSet::new();
    let mut heads = Vec::with_capacity(input.note_ids.len());
    let mut bytes = 0;
    let mut ids = input.note_ids.iter();
    for note_id in ids.by_ref() {
        if !seen.insert(note_id.as_str()) {
            continue;
        }
        let Some(head) = state
            .engine
            .bridge_find_shared_head(&ctx.bridge.account_id, note_id)
            .await?
        else {
            continue;
        };
        bytes += head.payload.len();
        heads.push(shared_snapshot(head));
        if bytes >= HEADS_RESPONSE_BUDGET {
            break;
        }
    }
    // Only ids the bridge sent and this response never looked at: nothing
    // here says whether any of them exists.
    let remaining = ids.filter(|id| seen.insert(id.as_str())).cloned().collect();
    Ok(Json(SharedHeads { heads, remaining }))
}

/// `GET /api/v1/bridge/rules`: the shared rules document, or null.
pub async fn rules(
    State(state): State<AppState>,
    Extension(ctx): Extension<BridgeContext>,
) -> ApiResult<Json<Option<SharedDoc>>> {
    let docs = state.engine.list_vault_docs(&ctx.bridge.account_id).await?;
    Ok(Json(
        docs.into_iter()
            .find(|d| d.name == "shared_rules")
            .map(|d| SharedDoc {
                payload: d.payload,
                version: d.version,
            }),
    ))
}

/// `POST /api/v1/bridge/proposals`: an agent's write. Lands at once for a
/// trusted target the agent read the head of (or a new note the bridge places
/// in a trusted folder), within the bridge's hourly cap and with paid time or
/// no plans on this server; otherwise queued.
pub async fn propose(
    State(state): State<AppState>,
    Extension(ctx): Extension<BridgeContext>,
    Json(input): Json<BridgeProposalInput>,
) -> ApiResult<(StatusCode, Json<BridgeProposalResult>)> {
    let outcome = state
        .engine
        .submit_bridge_proposal(&ctx.bridge, input)
        .await?;
    Ok((
        StatusCode::CREATED,
        Json(BridgeProposalResult {
            proposal_id: outcome.proposal.proposal_id,
            status: if outcome.applied {
                "applied"
            } else {
                "pending"
            }
            .to_string(),
            note_id: outcome.note_id.or(outcome.proposal.target_note_id),
        }),
    ))
}

/* ─────────────────────────────── the signed-in browser ─────────────────────────────── */

#[derive(Debug, Deserialize)]
pub struct FingerprintQuery {
    pub fingerprint: String,
}

/// `GET /api/v1/bridges/requests?fingerprint=XXXXX-XXXXX`
pub async fn find_requests(
    State(state): State<AppState>,
    ClientIp(client_ip): ClientIp,
    Extension(ctx): Extension<AuthContext>,
    Query(q): Query<FingerprintQuery>,
) -> ApiResult<Json<Vec<BridgeRequestView>>> {
    if !state.bridge_find_limiter.check(ctx.account_id.clone()) {
        return Err(ApiError::rate_limited("too many lookups"));
    }
    let fingerprint = q.fingerprint.trim().to_ascii_uppercase();
    if fingerprint.len() > 16 {
        return Err(ApiError::invalid_input("fingerprint is too long"));
    }
    let rows = state.engine.find_bridge_requests(&fingerprint).await?;
    let here = client_ip.to_string();
    Ok(Json(
        rows.into_iter()
            .map(|r| BridgeRequestView {
                from_this_address: r.source_ip.as_deref() == Some(here.as_str()),
                request_id: r.request_id,
                public_key: r.public_key,
                fingerprint: r.fingerprint,
                label: r.label,
                created_at: r.created_at,
                expires_at: r.expires_at,
                source_ip: r.source_ip.as_deref().and_then(network_of),
            })
            .collect(),
    ))
}

/// The network a request came from, not its address. Anyone signed in who
/// knows a code can look it up, so the full address would hand a bridge
/// user's home IP to whoever saw their code; the network is still enough to
/// see that a request is not from here. The exact comparison is
/// `from_this_address`, made server-side.
fn network_of(ip: &str) -> Option<String> {
    Some(match ip.parse::<IpAddr>().ok()?.to_canonical() {
        IpAddr::V4(v4) => {
            let [a, b, c, _] = v4.octets();
            format!("{a}.{b}.{c}.0/24")
        }
        IpAddr::V6(v6) => {
            let prefix = u128::from(v6) & !((1u128 << 80) - 1);
            format!("{}/48", Ipv6Addr::from(prefix))
        }
    })
}

/// `POST /api/v1/bridges/requests/:id/approve`
pub async fn approve(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    headers: HeaderMap,
    Path(request_id): Path<String>,
    Json(req): Json<BridgeApproveRequest>,
) -> ApiResult<Json<Bridge>> {
    // Each approval hands a bridge the shared key; a run of them is a sign
    // of someone clicking through links, not of a person at their bridge.
    if !state.bridge_approve_limiter.check(ctx.account_id.clone()) {
        return Err(ApiError::rate_limited("too many approvals"));
    }
    let bridge = state
        .engine
        .approve_bridge_request(
            &ctx.account_id,
            &request_id,
            &req.bridge_id,
            &req.wrapped_shared_key,
            req.shared_key_version,
            req.label.as_deref(),
            client_origin(&headers),
        )
        .await?;
    Ok(Json(view(bridge)))
}

/// `GET /api/v1/bridges`
pub async fn list(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
) -> ApiResult<Json<Vec<Bridge>>> {
    let rows = state.engine.list_bridges(&ctx.account_id).await?;
    Ok(Json(rows.into_iter().map(view).collect()))
}

/// `PATCH /api/v1/bridges/:id`: rename one of the account's connected bridges.
pub async fn rename(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    Path(bridge_id): Path<String>,
    Json(req): Json<BridgeRenameRequest>,
) -> ApiResult<Json<Bridge>> {
    let bridge = state
        .engine
        .rename_bridge(&ctx.account_id, &bridge_id, &req.label)
        .await?;
    Ok(Json(view(bridge)))
}

/// `DELETE /api/v1/bridges/:id`. The browser rotates the shared key after.
pub async fn revoke(
    State(state): State<AppState>,
    Extension(ctx): Extension<AuthContext>,
    headers: HeaderMap,
    Path(bridge_id): Path<String>,
) -> ApiResult<StatusCode> {
    state
        .engine
        .revoke_bridge(&ctx.account_id, &bridge_id, client_origin(&headers))
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::{client_version_from_ua, network_of, LATEST_BRIDGE_VERSION};

    /// The bridge crate's version, from its Cargo.toml.
    fn bridge_crate_version() -> String {
        let cargo = std::fs::read_to_string(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../superstow-bridge/Cargo.toml"),
        )
        .expect("the bridge crate's Cargo.toml");
        cargo
            .lines()
            .find_map(|l| l.strip_prefix("version = \""))
            .and_then(|v| v.strip_suffix('"'))
            .expect("a version line")
            .to_string()
    }

    #[test]
    fn the_latest_bridge_is_the_bridge_crate_version() {
        assert_eq!(LATEST_BRIDGE_VERSION, bridge_crate_version());
    }

    /// The User-Agent the bridge sends, built as it builds it (its own tests
    /// pin that format), reads back as the bridge's version.
    #[test]
    fn the_bridges_own_user_agent_reads_back_as_its_version() {
        let version = bridge_crate_version();
        let ua = format!("superstow-bridge/{version}");
        assert_eq!(client_version_from_ua(&ua), Some(version));
    }

    #[test]
    fn a_bridge_version_is_read_only_from_a_well_formed_user_agent() {
        for (ua, want) in [
            ("superstow-bridge/0.1.0", Some("0.1.0")),
            ("superstow-bridge/10.20.30", Some("10.20.30")),
            ("superstow-bridge/0.2.0-rc.1", Some("0.2.0-rc.1")),
            ("superstow-bridge/1.0.0-dev+abc", Some("1.0.0-dev+abc")),
            ("superstow-bridge/1.0.0+build.5", Some("1.0.0+build.5")),
            ("superstow-bridge/1.0.0+", None),
            ("superstow-bridge/1.0+build", None),
            ("superstow-bridge/", None),
            ("superstow-bridge/1.2", None),
            ("superstow-bridge/1.2.3.4", None),
            ("superstow-bridge/1..3", None),
            ("superstow-bridge/1.2.x", None),
            ("superstow-bridge/1.2.3-", None),
            ("superstow-bridge/1.2.3 extra", None),
            ("superstow-bridge/1.2.3-<b>", None),
            ("Superstow-Bridge/1.2.3", None),
            ("curl/8.0.0", None),
            ("", None),
        ] {
            assert_eq!(client_version_from_ua(ua).as_deref(), want, "{ua:?}");
        }
        let long = format!("superstow-bridge/1.2.3-{}", "x".repeat(40));
        assert_eq!(client_version_from_ua(&long), None);
    }

    #[test]
    fn a_source_is_shown_only_as_its_network() {
        assert_eq!(network_of("203.0.113.7").as_deref(), Some("203.0.113.0/24"));
        assert_eq!(
            network_of("2001:db8:1:2::").as_deref(),
            Some("2001:db8:1::/48")
        );
        assert_eq!(network_of("not an address"), None);
    }
}
