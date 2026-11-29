//! Integration tests for the proposals slice (6.5.E).
//!
//! Tests use `tower::ServiceExt::oneshot` (no TCP). The WebSocket tests are
//! in `ws.rs`.

use std::net::{IpAddr, Ipv4Addr, SocketAddr};

use axum::{
    body::Body,
    extract::ConnectInfo,
    http::{header, Method, Request, StatusCode},
};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use superstow_db::{
    pairings::{self, PairingRow},
    pool::test_pool,
    proposals::{self, ProposalRow},
    ProposalStatus,
};
use superstow_server::{build_router, AppState};
use tower::ServiceExt;

// ─── helpers ───────────────────────────────────────────────────────────────

const FAKE_HASH: &str = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";

fn fake_addr() -> SocketAddr {
    SocketAddr::new(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)), 12345)
}

struct TestApp {
    router: axum::Router,
    pool: superstow_db::DbPool,
}

impl TestApp {
    async fn new() -> Self {
        let pool = test_pool().await;
        let router = build_router(AppState::for_tests(pool.clone()));
        TestApp { router, pool }
    }

    /// Sign up and return `(account_id, bearer_token)`.
    async fn signup(&self) -> (String, String) {
        let req = req_json(
            Method::POST,
            "/api/v1/auth/signup",
            json!({
                "passphrase_hash": FAKE_HASH,
                "kdf_params": {
                    "algorithm": "argon2id",
                    "v": 19, "t": 2, "m": 19456, "p": 1,
                    "salt": "AAAAAAAAAAAAAAAAAAAAAA=="
                }
            }),
        );
        let res = self.router.clone().oneshot(req).await.unwrap();
        let body = read_json(res.into_body()).await;
        let token = body["bearer_token"].as_str().unwrap().to_string();
        add_door(&self.router, &token).await;
        (
            body["account"]["account_id"].as_str().unwrap().to_string(),
            token,
        )
    }

    /// Create a note and return its NoteMetadata JSON.
    async fn create_note(&self, token: &str) -> Value {
        let req = authed(
            req_json(
                Method::POST,
                "/api/v1/notes",
                json!({
                    "type": "capture",
                    "initial_snapshot": {
                        "payload": "c2VlZA==",
                        "nonce": "",
                        "associated_data": "",
                        "op_count": 0
                    },
                    "initial_ops": []
                }),
            ),
            token,
        );
        let res = self.router.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::CREATED);
        read_json(res.into_body()).await
    }

    /// Insert a pairing row directly (bypasses HTTP to avoid needing MCP routes).
    async fn insert_pairing(&self, pairing_id: &str, account_id: &str) {
        pairings::insert(
            &self.pool,
            &PairingRow {
                pairing_id: pairing_id.to_string(),
                account_id: account_id.to_string(),
                label: "test pairing".to_string(),
                wrapped_content_key: Some("key".to_string()),
                pairing_key: Some("pkey".to_string()),
                bearer_token_hash: Some("hash".to_string()),
                created_at: "2026-05-23T00:00:00Z".to_string(),
                last_used_at: None,
                revoked_at: None,
                expires_at: None,
                rate_limit_per_minute: None,
                auto_accept_hourly_cap: None,
            },
        )
        .await
        .unwrap();
    }

    /// Insert a proposal row directly.
    async fn insert_proposal(
        &self,
        proposal_id: &str,
        account_id: &str,
        pairing_id: &str,
        target_note_id: Option<&str>,
        status: ProposalStatus,
        resolved_at: Option<&str>,
    ) {
        proposals::insert(
            &self.pool,
            &ProposalRow {
                proposal_id: proposal_id.to_string(),
                account_id: account_id.to_string(),
                target_note_id: target_note_id.map(String::from),
                path: None,
                pairing_id: pairing_id.to_string(),
                body_ciphertext: "body_enc".to_string(),
                nonce: String::new(),
                associated_data: "ad".to_string(),
                status,
                resolution_reason_ciphertext: None,
                created_at: "2026-05-23T00:00:00Z".to_string(),
                resolved_at: resolved_at.map(String::from),
                hints_json: None,
                auto_accepted: false,
                frontmatter_json: None,
                model: None,
                prompt_hint: None,
                summary: None,
                session_id: None,
                base_snapshot_id: None,
                sealed_under: superstow_db::proposals::SEALED_UNDER_CONTENT.into(),
            },
        )
        .await
        .unwrap();
    }

    /// `GET /account/proposals`, returning the parsed JSON array.
    async fn list_proposals(&self, token: &str, query: &str) -> Value {
        let res = self
            .router
            .clone()
            .oneshot(authed(
                req_empty(Method::GET, &format!("/api/v1/account/proposals{query}")),
                token,
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        read_json(res.into_body()).await
    }
}

fn req_json(method: Method, uri: &str, body: Value) -> Request<Body> {
    let mut req = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    req.extensions_mut().insert(ConnectInfo(fake_addr()));
    req
}

fn req_empty(method: Method, uri: &str) -> Request<Body> {
    let mut req = Request::builder()
        .method(method)
        .uri(uri)
        .body(Body::empty())
        .unwrap();
    req.extensions_mut().insert(ConnectInfo(fake_addr()));
    req
}

fn authed(mut req: Request<Body>, token: &str) -> Request<Body> {
    req.headers_mut().insert(
        header::AUTHORIZATION,
        format!("Bearer {token}").parse().unwrap(),
    );
    req
}

async fn read_json(body: Body) -> Value {
    let bytes = body.collect().await.unwrap().to_bytes();
    serde_json::from_slice(&bytes).unwrap()
}

// ─── REST tests ────────────────────────────────────────────────────────────

/// Every resolved proposal holds a full sealed body and nothing deletes one, so
/// a list with no status, which read them all, is refused: History reads the
/// newest resolved and the queue reads what is pending.
#[tokio::test]
async fn a_list_with_no_status_or_an_unknown_one_is_refused() {
    let app = TestApp::new().await;
    let (account_id, token) = app.signup().await;
    app.insert_pairing("pair_1", &account_id).await;
    app.insert_proposal(
        "prop_a",
        &account_id,
        "pair_1",
        None,
        ProposalStatus::Accepted,
        Some("2026-05-23T00:01:00Z"),
    )
    .await;

    for query in ["", "?status=", "?status=PENDING", "?status=all"] {
        let res = app
            .router
            .clone()
            .oneshot(authed(
                req_empty(Method::GET, &format!("/api/v1/account/proposals{query}")),
                &token,
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST, "{query}");
    }
}

#[tokio::test]
async fn list_proposals_filter_pending() {
    let app = TestApp::new().await;
    let (account_id, token) = app.signup().await;
    app.insert_pairing("pair_f", &account_id).await;
    app.insert_proposal(
        "prop_p",
        &account_id,
        "pair_f",
        None,
        ProposalStatus::Pending,
        None,
    )
    .await;
    app.insert_proposal(
        "prop_r",
        &account_id,
        "pair_f",
        None,
        ProposalStatus::Rejected,
        Some("2026-05-23T00:01:00Z"),
    )
    .await;

    let res = app
        .router
        .clone()
        .oneshot(authed(
            req_empty(Method::GET, "/api/v1/account/proposals?status=pending"),
            &token,
        ))
        .await
        .unwrap();
    let body = read_json(res.into_body()).await;
    assert_eq!(body.as_array().unwrap().len(), 1);
    assert_eq!(body[0]["proposal_id"], "prop_p");
}

#[tokio::test]
async fn list_proposals_filter_resolved() {
    let app = TestApp::new().await;
    let (account_id, token) = app.signup().await;
    app.insert_pairing("pair_g", &account_id).await;
    app.insert_proposal(
        "prop_pe",
        &account_id,
        "pair_g",
        None,
        ProposalStatus::Pending,
        None,
    )
    .await;
    app.insert_proposal(
        "prop_ac",
        &account_id,
        "pair_g",
        None,
        ProposalStatus::Accepted,
        Some("2026-05-23T00:01:00Z"),
    )
    .await;

    let res = app
        .router
        .clone()
        .oneshot(authed(
            req_empty(Method::GET, "/api/v1/account/proposals?status=resolved"),
            &token,
        ))
        .await
        .unwrap();
    let body = read_json(res.into_body()).await;
    assert_eq!(body.as_array().unwrap().len(), 1);
    assert_eq!(body[0]["proposal_id"], "prop_ac");
}

#[tokio::test]
async fn accept_proposal_happy_path() {
    let app = TestApp::new().await;
    let (account_id, token) = app.signup().await;
    app.insert_pairing("pair_ah", &account_id).await;
    app.insert_proposal(
        "prop_ah",
        &account_id,
        "pair_ah",
        None,
        ProposalStatus::Pending,
        None,
    )
    .await;

    let res = app
        .router
        .clone()
        .oneshot(authed(
            req_json(
                Method::POST,
                "/api/v1/proposals/prop_ah/accept",
                json!({ "edited_ops": null }),
            ),
            &token,
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let body = read_json(res.into_body()).await;
    assert_eq!(body["status"], "accepted");
    assert!(body["resolved_at"].as_str().is_some());
}

#[tokio::test]
async fn accept_proposal_conflict_409() {
    let app = TestApp::new().await;
    let (account_id, token) = app.signup().await;
    let note = app.create_note(&token).await;
    let note_id = note["note_id"].as_str().unwrap();

    app.insert_pairing("pair_c", &account_id).await;

    // Proposal was created before the note was updated — simulate by setting
    // created_at earlier than the note's updated_at.
    proposals::insert(
        &app.pool,
        &ProposalRow {
            proposal_id: "prop_c".to_string(),
            account_id: account_id.clone(),
            target_note_id: Some(note_id.to_string()),
            path: None,
            pairing_id: "pair_c".to_string(),
            body_ciphertext: "body".to_string(),
            nonce: String::new(),
            associated_data: "ad".to_string(),
            status: ProposalStatus::Pending,
            resolution_reason_ciphertext: None,
            // Older than the note's created_at.
            created_at: "2020-01-01T00:00:00Z".to_string(),
            resolved_at: None,
            hints_json: None,
            auto_accepted: false,
            frontmatter_json: None,
            model: None,
            prompt_hint: None,
            summary: None,
            session_id: None,
            base_snapshot_id: None,
            sealed_under: superstow_db::proposals::SEALED_UNDER_CONTENT.into(),
        },
    )
    .await
    .unwrap();

    // The note was just created (updated_at = now), which is already far newer
    // than the proposal's created_at of 2020-01-01. No additional PATCH needed.
    let res = app
        .router
        .clone()
        .oneshot(authed(
            req_json(
                Method::POST,
                "/api/v1/proposals/prop_c/accept",
                json!({ "edited_ops": null }),
            ),
            &token,
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::CONFLICT);
    let body = read_json(res.into_body()).await;
    assert_eq!(body["code"], "conflict");
}

#[tokio::test]
async fn accept_with_edited_ops_inserts_ops() {
    let app = TestApp::new().await;
    let (account_id, token) = app.signup().await;
    let note = app.create_note(&token).await;
    let note_id = note["note_id"].as_str().unwrap();

    app.insert_pairing("pair_eo", &account_id).await;
    // created_at matches note's created_at/updated_at so no conflict.
    let note_updated_at = note["updated_at"].as_str().unwrap().to_string();
    proposals::insert(
        &app.pool,
        &ProposalRow {
            proposal_id: "prop_eo".to_string(),
            account_id: account_id.clone(),
            target_note_id: Some(note_id.to_string()),
            path: None,
            pairing_id: "pair_eo".to_string(),
            body_ciphertext: "body".to_string(),
            nonce: String::new(),
            associated_data: "ad".to_string(),
            status: ProposalStatus::Pending,
            resolution_reason_ciphertext: None,
            created_at: note_updated_at.clone(),
            resolved_at: None,
            hints_json: None,
            auto_accepted: false,
            frontmatter_json: None,
            model: Some("claude-opus-4.8".to_string()),
            prompt_hint: Some("tighten the intro".to_string()),
            summary: None,
            session_id: Some("run-7f3a".to_string()),
            base_snapshot_id: None,
            sealed_under: superstow_db::proposals::SEALED_UNDER_CONTENT.into(),
        },
    )
    .await
    .unwrap();

    let res = app
        .router
        .clone()
        .oneshot(authed(
            req_json(
                Method::POST,
                "/api/v1/proposals/prop_eo/accept",
                json!({
                    "edited_ops": [{
                        "kind": "paragraph.replace",
                        "payload_ciphertext": "cGF5bG9hZA==",
                        "nonce": "",
                        "associated_data": ""
                    }]
                }),
            ),
            &token,
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    // Verify ops were inserted, carrying the proposal's agent provenance as
    // immutable history (pairing + model + prompt hint + session).
    let res2 = app
        .router
        .clone()
        .oneshot(authed(
            req_empty(Method::GET, &format!("/api/v1/notes/{note_id}/ops")),
            &token,
        ))
        .await
        .unwrap();
    let ops_body = read_json(res2.into_body()).await;
    assert_eq!(ops_body.as_array().unwrap().len(), 1);
    assert_eq!(ops_body[0]["kind"], "paragraph.replace");
    assert_eq!(ops_body[0]["provenance"]["pairing_id"], "pair_eo");
    assert_eq!(ops_body[0]["provenance"]["model"], "claude-opus-4.8");
    assert_eq!(
        ops_body[0]["provenance"]["prompt_hint"],
        "tighten the intro"
    );
    assert_eq!(ops_body[0]["provenance"]["session_id"], "run-7f3a");
}

#[tokio::test]
async fn accept_rejects_oversized_materialized_snapshot() {
    let app = TestApp::new().await;
    let (account_id, token) = app.signup().await;
    let note = app.create_note(&token).await;
    let note_id = note["note_id"].as_str().unwrap();
    app.insert_pairing("pair_big", &account_id).await;
    let note_updated_at = note["updated_at"].as_str().unwrap().to_string();
    proposals::insert(
        &app.pool,
        &ProposalRow {
            proposal_id: "prop_big".to_string(),
            account_id: account_id.clone(),
            target_note_id: Some(note_id.to_string()),
            path: None,
            pairing_id: "pair_big".to_string(),
            body_ciphertext: "body".to_string(),
            nonce: String::new(),
            associated_data: "ad".to_string(),
            status: ProposalStatus::Pending,
            resolution_reason_ciphertext: None,
            created_at: note_updated_at,
            resolved_at: None,
            hints_json: None,
            auto_accepted: false,
            frontmatter_json: None,
            model: None,
            prompt_hint: None,
            summary: None,
            session_id: None,
            base_snapshot_id: None,
            sealed_under: superstow_db::proposals::SEALED_UNDER_CONTENT.into(),
        },
    )
    .await
    .unwrap();

    // A materialised snapshot whose ciphertext exceeds the ceiling is refused
    // before it can be stored as the head. Sized above the 1.5 MiB ceiling but
    // below axum's 2 MiB request-body limit, so the handler check is what fires.
    let huge = "a".repeat(1_600_000);
    let res = app
        .router
        .clone()
        .oneshot(authed(
            req_json(
                Method::POST,
                "/api/v1/proposals/prop_big/accept",
                json!({
                    "edited_ops": [{
                        "kind": "paragraph.replace",
                        "payload_ciphertext": "cGF5bG9hZA==",
                        "nonce": "",
                        "associated_data": ""
                    }],
                    "materialized_snapshot": { "snapshot_id": "snap_big", "payload": huge }
                }),
            ),
            &token,
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
}

/// A materialised snapshot is a sealed body like any other, so one that is
/// not encoded text is refused: storage is counted with SQLite's `length()`,
/// which counts characters and stops at a NUL.
#[tokio::test]
async fn accept_rejects_an_unencoded_materialized_snapshot() {
    let app = TestApp::new().await;
    let (account_id, token) = app.signup().await;
    let note = app.create_note(&token).await;
    let note_id = note["note_id"].as_str().unwrap();
    app.insert_pairing("pair_enc", &account_id).await;
    proposals::insert(
        &app.pool,
        &ProposalRow {
            proposal_id: "prop_enc".to_string(),
            account_id: account_id.clone(),
            target_note_id: Some(note_id.to_string()),
            path: None,
            pairing_id: "pair_enc".to_string(),
            body_ciphertext: "body".to_string(),
            nonce: String::new(),
            associated_data: "ad".to_string(),
            status: ProposalStatus::Pending,
            resolution_reason_ciphertext: None,
            created_at: note["updated_at"].as_str().unwrap().to_string(),
            resolved_at: None,
            hints_json: None,
            auto_accepted: false,
            frontmatter_json: None,
            model: None,
            prompt_hint: None,
            summary: None,
            session_id: None,
            base_snapshot_id: None,
            sealed_under: superstow_db::proposals::SEALED_UNDER_CONTENT.into(),
        },
    )
    .await
    .unwrap();

    let accept = |payload: String| {
        let router = app.router.clone();
        let token = token.clone();
        async move {
            router
                .oneshot(authed(
                    req_json(
                        Method::POST,
                        "/api/v1/proposals/prop_enc/accept",
                        json!({
                            "edited_ops": [{
                                "kind": "paragraph.replace",
                                "payload_ciphertext": "cGF5bG9hZA==",
                                "nonce": "",
                                "associated_data": ""
                            }],
                            "materialized_snapshot": { "snapshot_id": "snap_enc", "payload": payload }
                        }),
                    ),
                    &token,
                ))
                .await
                .unwrap()
                .status()
        }
    };
    for payload in [format!("\0{}", "A".repeat(4096)), "\u{e9}".repeat(10)] {
        assert_eq!(
            accept(payload.clone()).await,
            StatusCode::BAD_REQUEST,
            "{payload:.8}"
        );
    }
    // The same accept with encoded text lands.
    assert_eq!(accept("bmV3".to_string()).await, StatusCode::OK);
}

#[tokio::test]
async fn reject_proposal() {
    let app = TestApp::new().await;
    let (account_id, token) = app.signup().await;
    app.insert_pairing("pair_rj", &account_id).await;
    app.insert_proposal(
        "prop_rj",
        &account_id,
        "pair_rj",
        None,
        ProposalStatus::Pending,
        None,
    )
    .await;

    let res = app
        .router
        .clone()
        .oneshot(authed(
            req_json(
                Method::POST,
                "/api/v1/proposals/prop_rj/reject",
                json!({
                    "reason_ciphertext": "cmVhc29u",
                    "nonce": null,
                    "associated_data": null
                }),
            ),
            &token,
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let body = read_json(res.into_body()).await;
    assert_eq!(body["status"], "rejected");
    assert_eq!(body["resolution_reason_ciphertext"], "cmVhc29u");
}

#[tokio::test]
async fn dismiss_proposal_returns_204() {
    let app = TestApp::new().await;
    let (account_id, token) = app.signup().await;
    app.insert_pairing("pair_dm", &account_id).await;
    app.insert_proposal(
        "prop_dm",
        &account_id,
        "pair_dm",
        None,
        ProposalStatus::Pending,
        None,
    )
    .await;

    let res = app
        .router
        .clone()
        .oneshot(authed(
            req_empty(Method::DELETE, "/api/v1/proposals/prop_dm"),
            &token,
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn undo_within_window() {
    let app = TestApp::new().await;
    let (account_id, token) = app.signup().await;
    app.insert_pairing("pair_uw", &account_id).await;

    // resolved_at = now (within 10 s window).
    use time::{format_description::well_known::Rfc3339, OffsetDateTime};
    let resolved_now = OffsetDateTime::now_utc().format(&Rfc3339).unwrap();

    app.insert_proposal(
        "prop_uw",
        &account_id,
        "pair_uw",
        None,
        ProposalStatus::Rejected,
        Some(&resolved_now),
    )
    .await;

    let res = app
        .router
        .clone()
        .oneshot(authed(
            req_empty(Method::POST, "/api/v1/proposals/prop_uw/undo"),
            &token,
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let body = read_json(res.into_body()).await;
    assert_eq!(body["status"], "pending");
    assert_eq!(body["resolved_at"], Value::Null);
}

#[tokio::test]
async fn undo_outside_window_returns_400() {
    let app = TestApp::new().await;
    let (account_id, token) = app.signup().await;
    app.insert_pairing("pair_ow", &account_id).await;

    app.insert_proposal(
        "prop_ow",
        &account_id,
        "pair_ow",
        None,
        ProposalStatus::Rejected,
        Some("2020-01-01T00:00:00Z"),
    )
    .await;

    let res = app
        .router
        .clone()
        .oneshot(authed(
            req_empty(Method::POST, "/api/v1/proposals/prop_ow/undo"),
            &token,
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn undo_pending_is_idempotent() {
    let app = TestApp::new().await;
    let (account_id, token) = app.signup().await;
    app.insert_pairing("pair_ip", &account_id).await;
    app.insert_proposal(
        "prop_ip",
        &account_id,
        "pair_ip",
        None,
        ProposalStatus::Pending,
        None,
    )
    .await;

    let res = app
        .router
        .clone()
        .oneshot(authed(
            req_empty(Method::POST, "/api/v1/proposals/prop_ip/undo"),
            &token,
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let body = read_json(res.into_body()).await;
    assert_eq!(body["status"], "pending");
}

#[tokio::test]
async fn proposals_isolated_between_accounts() {
    let app = TestApp::new().await;
    let (account_a, token_a) = app.signup().await;
    let (account_b, token_b) = app.signup().await;

    app.insert_pairing("pair_ia", &account_a).await;
    app.insert_proposal(
        "prop_ia",
        &account_a,
        "pair_ia",
        None,
        ProposalStatus::Pending,
        None,
    )
    .await;

    // Account B should not see Account A's proposal.
    let res = app
        .router
        .clone()
        .oneshot(authed(
            req_empty(Method::GET, "/api/v1/account/proposals?status=pending"),
            &token_b,
        ))
        .await
        .unwrap();
    let body = read_json(res.into_body()).await;
    assert_eq!(body.as_array().unwrap().len(), 0);

    // Account B cannot accept A's proposal.
    let res2 = app
        .router
        .clone()
        .oneshot(authed(
            req_json(
                Method::POST,
                "/api/v1/proposals/prop_ia/accept",
                json!({ "edited_ops": null }),
            ),
            &token_b,
        ))
        .await
        .unwrap();
    assert_eq!(res2.status(), StatusCode::NOT_FOUND);

    // Suppress unused warning from second signup.
    let _ = (account_b, token_a);
}

// ─── Error-path tests ──────────────────────────────────────────────────────

#[tokio::test]
async fn accept_non_pending_returns_400() {
    let app = TestApp::new().await;
    let (account_id, token) = app.signup().await;
    app.insert_pairing("pair_np_a", &account_id).await;
    app.insert_proposal(
        "prop_np_a",
        &account_id,
        "pair_np_a",
        None,
        ProposalStatus::Accepted,
        Some("2026-05-23T00:01:00Z"),
    )
    .await;

    let res = app
        .router
        .clone()
        .oneshot(authed(
            req_json(
                Method::POST,
                "/api/v1/proposals/prop_np_a/accept",
                json!({ "edited_ops": null }),
            ),
            &token,
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn reject_non_pending_returns_400() {
    let app = TestApp::new().await;
    let (account_id, token) = app.signup().await;
    app.insert_pairing("pair_np_r", &account_id).await;
    app.insert_proposal(
        "prop_np_r",
        &account_id,
        "pair_np_r",
        None,
        ProposalStatus::Rejected,
        Some("2026-05-23T00:01:00Z"),
    )
    .await;

    let res = app
        .router
        .clone()
        .oneshot(authed(
            req_json(
                Method::POST,
                "/api/v1/proposals/prop_np_r/reject",
                json!({ "reason_ciphertext": null, "nonce": null, "associated_data": null }),
            ),
            &token,
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn dismiss_non_pending_returns_400() {
    let app = TestApp::new().await;
    let (account_id, token) = app.signup().await;
    app.insert_pairing("pair_np_d", &account_id).await;
    app.insert_proposal(
        "prop_np_d",
        &account_id,
        "pair_np_d",
        None,
        ProposalStatus::Dismissed,
        Some("2026-05-23T00:01:00Z"),
    )
    .await;

    let res = app
        .router
        .clone()
        .oneshot(authed(
            req_empty(Method::DELETE, "/api/v1/proposals/prop_np_d"),
            &token,
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn edited_ops_without_target_note_returns_400() {
    let app = TestApp::new().await;
    let (account_id, token) = app.signup().await;
    app.insert_pairing("pair_nt", &account_id).await;
    // Proposal has no target_note_id.
    app.insert_proposal(
        "prop_nt",
        &account_id,
        "pair_nt",
        None,
        ProposalStatus::Pending,
        None,
    )
    .await;

    let res = app
        .router
        .clone()
        .oneshot(authed(
            req_json(
                Method::POST,
                "/api/v1/proposals/prop_nt/accept",
                json!({
                    "edited_ops": [{
                        "kind": "paragraph.replace",
                        "payload_ciphertext": "cGF5bG9hZA==",
                        "nonce": "",
                        "associated_data": ""
                    }]
                }),
            ),
            &token,
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
}

// ─── Hints tests ───────────────────────────────────────────────────────────

#[tokio::test]
async fn stale_read_hint_when_note_updated() {
    let app = TestApp::new().await;
    let (account_id, token) = app.signup().await;
    // Create a note — this gives us a note with a real updated_at.
    let note_meta = app.create_note(&token).await;
    let note_id = note_meta["note_id"].as_str().unwrap();

    app.insert_pairing("pair_sr", &account_id).await;

    // Insert a proposal with a created_at older than the note's updated_at.
    proposals::insert(
        &app.pool,
        &ProposalRow {
            proposal_id: "prop_sr".to_string(),
            account_id: account_id.clone(),
            target_note_id: Some(note_id.to_string()),
            path: None,
            pairing_id: "pair_sr".to_string(),
            body_ciphertext: "body".to_string(),
            nonce: String::new(),
            associated_data: "ad".to_string(),
            status: ProposalStatus::Pending,
            resolution_reason_ciphertext: None,
            // Older than the note's created_at.
            created_at: "2020-01-01T00:00:00Z".to_string(),
            resolved_at: None,
            hints_json: None,
            auto_accepted: false,
            frontmatter_json: None,
            model: None,
            prompt_hint: None,
            summary: None,
            session_id: None,
            base_snapshot_id: None,
            sealed_under: superstow_db::proposals::SEALED_UNDER_CONTENT.into(),
        },
    )
    .await
    .unwrap();

    let res = app
        .router
        .clone()
        .oneshot(authed(
            req_empty(Method::GET, "/api/v1/account/proposals?status=pending"),
            &token,
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let body = read_json(res.into_body()).await;
    let proposals = body.as_array().unwrap();
    assert_eq!(proposals.len(), 1);
    let hints = proposals[0]["hints"].as_array().unwrap();
    assert!(
        hints.iter().any(|h| h["kind"] == "stale_read"),
        "expected a stale_read hint, got: {hints:?}"
    );
}

/// The `hints` field is tri-state on the wire and the distinction is easy to
/// lose: pending proposals always carry an array (empty if there is nothing to
/// say), resolved ones omit the field entirely (`skip_serializing_if`). The
/// handler's early return is what encodes that; without these tests, removing it
/// would give every resolved proposal an `[]` and the rest of the suite would
/// stay green.
#[tokio::test]
async fn pending_proposals_serialise_an_empty_hints_array() {
    let app = TestApp::new().await;
    let (account_id, token) = app.signup().await;
    app.insert_pairing("pair_h", &account_id).await;
    // Pending, no target note and no stored hints -> nothing to report.
    app.insert_proposal(
        "prop_h",
        &account_id,
        "pair_h",
        None,
        ProposalStatus::Pending,
        None,
    )
    .await;

    let body = app.list_proposals(&token, "?status=pending").await;
    let proposals = body.as_array().unwrap();
    assert_eq!(proposals.len(), 1);
    assert_eq!(
        proposals[0]["hints"],
        json!([]),
        "a pending proposal with nothing to report still carries an array"
    );
}

/// The list also looks up each bridge proposal's key and sealed metadata. That
/// read has to stay on the listed rows, or a pending list reads the whole history.
#[tokio::test]
async fn the_pending_list_does_not_read_a_resolved_proposals_seal() {
    let app = TestApp::new().await;
    let (account_id, token) = app.signup().await;
    app.insert_pairing("pair_s", &account_id).await;
    app.insert_proposal(
        "prop_pending",
        &account_id,
        "pair_s",
        None,
        ProposalStatus::Pending,
        None,
    )
    .await;
    superstow_db::bridges::set_proposal_seal(&app.pool, "prop_pending", 1, "sealed")
        .await
        .unwrap();
    app.insert_proposal(
        "prop_old",
        &account_id,
        "pair_s",
        None,
        ProposalStatus::Accepted,
        Some("2026-05-23T01:00:00Z"),
    )
    .await;
    // Invalid UTF-8, which cannot decode: reading this row fails the request.
    sqlx::query(
        "UPDATE proposals SET seal_key = 1, meta = CAST(x'ff' AS TEXT) \
         WHERE proposal_id = 'prop_old'",
    )
    .execute(&app.pool)
    .await
    .unwrap();

    let body = app.list_proposals(&token, "?status=pending").await;

    let proposals = body.as_array().unwrap();
    assert_eq!(proposals.len(), 1);
    assert_eq!(proposals[0]["proposal_id"], "prop_pending");
    assert_eq!(proposals[0]["seal_key"], 1);
    assert_eq!(proposals[0]["meta"], "sealed");
}

#[tokio::test]
async fn resolved_proposals_omit_the_hints_field() {
    let app = TestApp::new().await;
    let (account_id, token) = app.signup().await;
    app.insert_pairing("pair_r", &account_id).await;
    app.insert_proposal(
        "prop_r",
        &account_id,
        "pair_r",
        None,
        ProposalStatus::Accepted,
        Some("2026-05-23T01:00:00Z"),
    )
    .await;

    let body = app.list_proposals(&token, "?status=resolved").await;
    let proposals = body.as_array().unwrap();
    assert_eq!(proposals.len(), 1);
    assert_eq!(
        proposals[0]["hints"],
        Value::Null,
        "a resolved proposal omits hints entirely, rather than sending an empty list"
    );
}

/// Stored hints (written by MCP at propose time) are merged, and the derived
/// stale-read hint is appended AFTER them. Order is part of the contract and
/// nothing else pins it; nor did anything cover the merge loop, since every
/// other fixture leaves `hints_json` null.
#[tokio::test]
async fn stored_hints_are_merged_and_the_stale_hint_appended_last() {
    let app = TestApp::new().await;
    let (account_id, token) = app.signup().await;
    let note_meta = app.create_note(&token).await;
    let note_id = note_meta["note_id"].as_str().unwrap();
    app.insert_pairing("pair_m", &account_id).await;

    let stored = json!([{
        "kind": "refs_deleted",
        "deleted_note_paths": ["captures/other"]
    }])
    .to_string();

    proposals::insert(
        &app.pool,
        &ProposalRow {
            proposal_id: "prop_m".to_string(),
            account_id: account_id.clone(),
            target_note_id: Some(note_id.to_string()),
            path: None,
            pairing_id: "pair_m".to_string(),
            body_ciphertext: "body".to_string(),
            nonce: String::new(),
            associated_data: "ad".to_string(),
            status: ProposalStatus::Pending,
            resolution_reason_ciphertext: None,
            // Older than the note, so the target also reads as stale.
            created_at: "2020-01-01T00:00:00Z".to_string(),
            resolved_at: None,
            // NB set below: `proposals::insert` does not persist hints_json.
            hints_json: None,
            auto_accepted: false,
            frontmatter_json: None,
            model: None,
            prompt_hint: None,
            summary: None,
            session_id: None,
            base_snapshot_id: None,
            sealed_under: superstow_db::proposals::SEALED_UNDER_CONTENT.into(),
        },
    )
    .await
    .unwrap();
    // `proposals::insert` omits hints_json from its column list, so the stored
    // hints are written the way MCP writes them: a follow-up update.
    proposals::set_hints(&app.pool, "prop_m", &account_id, &stored)
        .await
        .unwrap();

    let body = app.list_proposals(&token, "?status=pending").await;
    let proposals = body.as_array().unwrap();
    let hints = proposals[0]["hints"].as_array().unwrap();
    assert_eq!(
        hints.len(),
        2,
        "stored hint plus the derived one: {hints:?}"
    );
    assert_eq!(
        hints[0]["kind"],
        json!("refs_deleted"),
        "stored hints come first"
    );
    assert_eq!(
        hints[1]["kind"],
        json!("stale_read"),
        "the derived stale hint is appended last"
    );
    // The one field the handler still needs the target row for.
    assert_eq!(
        hints[1]["note_id"],
        json!(note_id),
        "the stale hint names the target note"
    );
    assert!(
        hints[1]["note_path"].is_string(),
        "and carries its path, projected from the target row"
    );
}

/// Give the account its passphrase door, as the web app does right after
/// signup. Note writes are refused without one.
async fn add_door(app: &axum::Router, token: &str) {
    let req = authed(
        req_json(
            Method::PUT,
            "/api/v1/account/key-wraps/passphrase",
            json!({
                "wrapped_key": "dGVzdC13cmFw",
                "kdf_params": {
                    "algorithm": "argon2id",
                    "v": 19, "t": 2, "m": 19456, "p": 1,
                    "salt": "AAAAAAAAAAAAAAAAAAAAAA=="
                }
            }),
        ),
        token,
    );
    let res = app.clone().oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::NO_CONTENT);
}

/// Accepting an edit and undoing it both move the note's head, so both tell
/// other tabs with `note.updated`, and the notes list names the head they
/// moved it to: a client that cached the old body must not keep showing it.
#[tokio::test]
async fn accept_and_undo_announce_the_moved_head() {
    let app = TestApp::new().await;
    let (account_id, token) = app.signup().await;
    let note = app.create_note(&token).await;
    let note_id = note["note_id"].as_str().unwrap().to_string();
    app.insert_pairing("pair_hd", &account_id).await;
    app.insert_proposal(
        "prop_hd",
        &account_id,
        "pair_hd",
        Some(&note_id),
        ProposalStatus::Pending,
        None,
    )
    .await;
    // Proposed after the note was written, so the accept is not stale.
    sqlx::query("UPDATE proposals SET created_at = ? WHERE proposal_id = 'prop_hd'")
        .bind(note["updated_at"].as_str().unwrap())
        .execute(&app.pool)
        .await
        .unwrap();

    let head = |router: axum::Router, token: String, note_id: String| async move {
        let res = router
            .oneshot(authed(
                req_empty(Method::GET, "/api/v1/account/notes"),
                &token,
            ))
            .await
            .unwrap();
        let notes = read_json(res.into_body()).await;
        notes
            .as_array()
            .unwrap()
            .iter()
            .find(|n| n["note_id"] == json!(note_id))
            .unwrap()["head_snapshot_id"]
            .clone()
    };
    let before = head(app.router.clone(), token.clone(), note_id.clone()).await;
    assert!(before.as_str().unwrap().starts_with("snap_"));

    let res = app
        .router
        .clone()
        .oneshot(authed(
            req_json(
                Method::POST,
                "/api/v1/proposals/prop_hd/accept",
                json!({
                    "materialized_snapshot": {
                        "snapshot_id": "snap_accepted",
                        "payload": "bmV3",
                        "seal_key": 0
                    }
                }),
            ),
            &token,
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(
        head(app.router.clone(), token.clone(), note_id.clone()).await,
        json!("snap_accepted")
    );

    let res = app
        .router
        .clone()
        .oneshot(authed(
            req_empty(Method::POST, "/api/v1/proposals/prop_hd/undo"),
            &token,
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(
        head(app.router.clone(), token.clone(), note_id.clone()).await,
        before
    );

    let rows: Vec<(String,)> = sqlx::query_as(
        "SELECT payload FROM events WHERE account_id = ? AND event_type = 'note.updated' \
         ORDER BY event_id",
    )
    .bind(&account_id)
    .fetch_all(&app.pool)
    .await
    .unwrap();
    let heads: Vec<Value> = rows
        .iter()
        .map(|(p,)| serde_json::from_str::<Value>(p).unwrap())
        .filter(|v| v["note_id"] == json!(note_id))
        .map(|v| v["snapshot_id"].clone())
        .collect();
    assert_eq!(heads, vec![json!("snap_accepted"), before]);
}
