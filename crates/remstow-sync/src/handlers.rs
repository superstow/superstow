//! Apply routes. Auth and tenant selection are the caller's problem: the
//! server that mounts these routes decides who the caller is, opens that
//! caller's tenant engine, and inserts [`AccountId`] **and** that
//! [`Engine`](remstow_engine::Engine) into the request extensions before
//! these handlers run. The handlers never see a bearer and never choose a
//! database — whatever engine arrives is the only one they touch.

use axum::extract::{Extension, Json};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use remstow_engine::{shared_set_digest, ApplyOutcome, Engine, SealedNote};

use crate::wire::{
    AckRequest, AckResponse, PullResponse, PushOutcome, PushRequest, PushResponse, RelayStatus,
    WireProposal,
};

/// The account the caller is acting as. Inserted by the server's auth layer;
/// these handlers never look at a bearer themselves.
#[derive(Clone, Debug)]
pub struct AccountId(pub String);

/// The pairing id the request's bearer named, inserted by the relay's
/// pairing-auth middleware. A handler that acts on the pairing itself —
/// self-revocation is the one — needs it, and taking it from the verified
/// extension rather than re-reading the header keeps the two in step.
#[derive(Clone, Debug)]
pub struct PairingId(pub String);

/// The largest body a sync route accepts.
///
/// Push is whole-set by design — a retry after a network failure is safe,
/// and un-sharing is expressed by absence — so the payload scales with the
/// shared set, not with a per-request page. Axum's default body limit is
/// 2 MiB, which a real vault's sealed set crosses immediately. 64 MiB sits
/// well under Cloudflare's 100 MB free-tier upload cap, so the proxy never
/// becomes the smaller of the two limits.
const BODY_LIMIT: usize = 64 * 1024 * 1024;

pub fn router() -> Router {
    Router::new()
        .route("/push", post(push))
        .route("/pull", get(pull))
        .route("/ack", post(ack))
        .route("/status", get(status))
        .layer(axum::extract::DefaultBodyLimit::max(BODY_LIMIT))
}

struct SyncError(StatusCode, String);

impl IntoResponse for SyncError {
    fn into_response(self) -> Response {
        (self.0, self.1).into_response()
    }
}

impl From<remstow_engine::EngineError> for SyncError {
    fn from(e: remstow_engine::EngineError) -> Self {
        Self(StatusCode::INTERNAL_SERVER_ERROR, e.to_string())
    }
}

async fn push(
    Extension(engine): Extension<Engine>,
    Extension(AccountId(account_id)): Extension<AccountId>,
    Json(req): Json<PushRequest>,
) -> Result<Json<PushResponse>, SyncError> {
    let sealed: Vec<SealedNote> = req.notes.into_iter().map(Into::into).collect();
    let expected = shared_set_digest(&sealed, &req.shared_folders);
    if req.digest != expected {
        return Err(SyncError(
            StatusCode::BAD_REQUEST,
            "digest does not match the notes".into(),
        ));
    }
    let outcome = engine
        .apply_shared_set(&account_id, &sealed, &req.shared_folders, &req.as_of)
        .await?;
    Ok(Json(match outcome {
        ApplyOutcome::Applied {
            as_of,
            digest,
            notes,
        } => PushResponse {
            outcome: PushOutcome::Applied,
            as_of,
            digest,
            notes,
        },
        ApplyOutcome::Unchanged { as_of, digest } => PushResponse {
            outcome: PushOutcome::Unchanged,
            as_of,
            digest,
            notes: sealed.len(),
        },
    }))
}

async fn pull(
    Extension(engine): Extension<Engine>,
    Extension(AccountId(account_id)): Extension<AccountId>,
) -> Result<Json<PullResponse>, SyncError> {
    let rows = engine.pending_relay_proposals(&account_id).await?;
    Ok(Json(PullResponse {
        proposals: rows.into_iter().map(WireProposal::from_row).collect(),
    }))
}

async fn ack(
    Extension(engine): Extension<Engine>,
    Extension(AccountId(account_id)): Extension<AccountId>,
    Json(req): Json<AckRequest>,
) -> Result<Json<AckResponse>, SyncError> {
    let deleted = engine.acknowledge_proposals(&account_id, &req.ids).await?;
    Ok(Json(AckResponse { deleted }))
}

async fn status(
    Extension(engine): Extension<Engine>,
    Extension(AccountId(account_id)): Extension<AccountId>,
) -> Result<Json<RelayStatus>, SyncError> {
    let as_of = engine.relay_as_of(&account_id).await?;
    let note_count = engine.shared_note_count(&account_id).await?;
    Ok(Json(RelayStatus { as_of, note_count }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use http_body_util::BodyExt;
    use remstow_db::{
        accounts::{self, AccountRow},
        pool::test_pool,
        AccountStatus,
    };
    use remstow_engine::{shared_set_digest, Engine, SealedNote};
    use serde_json::{json, Value};
    use tower::ServiceExt;

    const ACCOUNT: &str = "ACRN-SYNC-TEST-01";
    const NOW: &str = "2026-09-07T00:00:00Z";

    fn note(id: &str, path: &str, snap: &str, body: &str) -> SealedNote {
        SealedNote {
            note_id: id.into(),
            path: Some(path.into()),
            note_type: "capture".into(),
            frontmatter: "{}".into(),
            structure: None,
            updated_at: NOW.into(),
            snapshot_id: snap.into(),
            ciphertext: body.into(),
        }
    }

    async fn app() -> (axum::Router, Engine) {
        let pool = test_pool().await;
        accounts::insert(
            &pool,
            &AccountRow {
                account_id: ACCOUNT.into(),
                passphrase_hash: "h".into(),
                kdf_params: "{}".into(),
                status: AccountStatus::Active,
                paid_through_at: None,
                last_login_at: None,
                polar_customer_id: None,
                created_at: NOW.into(),
            },
        )
        .await
        .unwrap();
        let engine = Engine::without_sink(pool);
        (router(), engine)
    }

    async fn call(
        (app, engine): (axum::Router, Engine),
        method: &str,
        uri: &str,
        body: Option<Value>,
        account: &str,
    ) -> (StatusCode, Value) {
        let mut builder = Request::builder().method(method).uri(uri);
        if body.is_some() {
            builder = builder.header("content-type", "application/json");
        }
        let mut req = builder
            .body(match body {
                Some(v) => Body::from(v.to_string()),
                None => Body::empty(),
            })
            .unwrap();
        req.extensions_mut().insert(AccountId(account.into()));
        req.extensions_mut().insert(engine);
        let res = app.oneshot(req).await.unwrap();
        let status = res.status();
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        let json = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes)
                .unwrap_or(Value::String(String::from_utf8_lossy(&bytes).into_owned()))
        };
        (status, json)
    }

    /// A shared set bigger than axum's default 2 MiB body limit must still
    /// push: whole-set is the design, so the limit is ours to raise, and a
    /// regression here ships as a 413 the user sees at the push button.
    #[tokio::test]
    async fn a_push_past_the_default_body_limit_is_accepted() {
        let (app, engine) = app().await;
        // ~3 MiB of ciphertext: enough that the request body alone crosses
        // the 2 MiB default long before the seal cost matters.
        let big = "CIPHER-".to_string() + &"x".repeat(3 * 1024 * 1024);
        let notes = vec![note("n-big", "work/big", "s-big", &big)];
        let body = json!({
            "digest": shared_set_digest(&notes, &[]),
            "as_of": NOW,
            "notes": notes.iter().map(crate::wire::WireNote::from).collect::<Vec<_>>(),
        });
        let (status, json) = call(
            (app.clone(), engine.clone()),
            "POST",
            "/push",
            Some(body),
            ACCOUNT,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(json["notes"], 1);
    }

    #[tokio::test]
    async fn push_then_status_then_unshare() {
        let (app, engine) = app().await;
        let notes = vec![
            note("n1", "work/plan", "s1", "CIPHER-PLAN"),
            note("n2", "work/salaries", "s2", "CIPHER-PAY"),
        ];
        let digest = shared_set_digest(&notes, &[]);
        let body = json!({
            "digest": digest,
            "as_of": NOW,
            "notes": notes.iter().map(crate::wire::WireNote::from).collect::<Vec<_>>(),
        });
        let (status, json) = call(
            (app.clone(), engine.clone()),
            "POST",
            "/push",
            Some(body),
            ACCOUNT,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(json["outcome"], "applied");
        assert_eq!(json["notes"], 2);

        let (status, json) = call(
            (app.clone(), engine.clone()),
            "GET",
            "/status",
            None,
            ACCOUNT,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(json["note_count"], 2);
        assert_eq!(json["as_of"], NOW);

        let remaining = vec![note("n1", "work/plan", "s1b", "CIPHER-PLAN-2")];
        let body = json!({
            "digest": shared_set_digest(&remaining, &[]),
            "as_of": "2026-09-08T00:00:00Z",
            "notes": remaining.iter().map(crate::wire::WireNote::from).collect::<Vec<_>>(),
        });
        let (status, json) = call(
            (app.clone(), engine.clone()),
            "POST",
            "/push",
            Some(body),
            ACCOUNT,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(json["outcome"], "applied");

        let (status, json) = call((app, engine), "GET", "/status", None, ACCOUNT).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(json["note_count"], 1);
    }

    #[tokio::test]
    async fn a_wrong_digest_is_refused() {
        let (app, engine) = app().await;
        let notes = [note("n1", "work/plan", "s1", "X")];
        let body = json!({
            "digest": "not-the-digest",
            "as_of": NOW,
            "notes": notes.iter().map(crate::wire::WireNote::from).collect::<Vec<_>>(),
        });
        let (status, _) = call((app, engine), "POST", "/push", Some(body), ACCOUNT).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn pull_then_ack_does_not_duplicate() {
        let (app, engine) = app().await;
        let (status, json) =
            call((app.clone(), engine.clone()), "GET", "/pull", None, ACCOUNT).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(json["proposals"].as_array().unwrap().len(), 0);

        let (status, json) = call(
            (app, engine),
            "POST",
            "/ack",
            Some(json!({ "ids": ["missing"] })),
            ACCOUNT,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(json["deleted"], 0);
    }
}
