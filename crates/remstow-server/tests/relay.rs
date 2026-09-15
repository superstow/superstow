//! Relay tenancy, at the HTTP surface.
//!
//! Two tenant files, one control plane, and proof that a credential for one
//! account cannot reach the other's — not by pushing, not by pulling, not by
//! naming the other account in a request, not over MCP. This is the code
//! where a mistake is a vault disclosure rather than a bug, so the refusal is
//! pinned from the first commit, and every guard here must fail if removed.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{header, Request, StatusCode};
use base64::Engine as _;
use http_body_util::BodyExt;
use remstow_core::{
    ad_for_mcp_wrapped_key, ad_for_proposal, ad_for_shared_key_wrap, decrypt_envelope,
    derive_shared_key, encrypt_envelope, generate_pairing_bearer, snapshot_id_for,
};
use remstow_db::accounts::AccountRow;
use remstow_db::{
    accounts, connect, control, notes, pairings, proposals, run_migrations, AccountStatus, DbPool,
    ProposalStatus,
};
use remstow_engine::push::{seal_for_relay, wrap_shared_key_for_pairing, PushNote, PushSet};
use remstow_engine::{shared_set_digest, SealedNote};
use remstow_server::rate_limit::IpRateLimiter;
use remstow_server::tenants::is_safe_account_id;
use remstow_server::{build_relay_router, RelayState, TenantMap};
use serde_json::{json, Value};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use tempfile::TempDir;
use tower::ServiceExt;

const NOW: &str = "2026-09-07T00:00:00Z";
const ACCOUNT_A: &str = "ACRN-TENANT-AAAA-0001";
const ACCOUNT_B: &str = "ACRN-TENANT-BBBB-0002";
const PAIRING_A: &str = "pair-a-0001";
const PAIRING_B: &str = "pair-b-0002";

// Distinct content keys, so each tenant's shared key really is their own.
const CONTENT_KEY_A: [u8; 32] = [0x41u8; 32];
const CONTENT_KEY_B: [u8; 32] = [0x42u8; 32];

fn shared_key(content_key: &[u8; 32]) -> [u8; 32] {
    *derive_shared_key(content_key)
}

fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// A relay config with the OAuth door configured but pointed nowhere in
/// particular; OAuth-flow tests override the GitHub origins to their stub.
fn test_relay_config() -> remstow_server::oauth::RelayConfig {
    use remstow_server::oauth::RelayConfig;
    RelayConfig {
        base_url: "https://relay.example".into(),
        github_base: "https://github.example".into(),
        github_api_base: "https://api.github.example".into(),
        github_client_id: "Iv1_test".into(),
        github_client_secret: "secret".into(),
        bearer_host: "bearer.example".into(),
        jwt_secret: zeroize::Zeroizing::new(vec![0x77u8; 32]),
        at_rest_key: remstow_server::at_rest::derive_at_rest_key("test-at-rest-secret")
            .expect("non-empty secret derives"),
        token_ttl_days: 7,
    }
}

struct Harness {
    _dir: TempDir,
    app: axum::Router,
    map: TenantMap,
    tenants_dir: PathBuf,
    token_a: String,
    token_b: String,
    /// Relay-issued agent tokens (the OAuth door), one per allowlisted
    /// subject: A's agent and B's agent.
    agent_token_a: String,
    agent_token_b: String,
    #[allow(dead_code)] // kept: a test asserting per-client behaviour will need it
    oauth_client_id: String,
}

/// The work checkout and provisioning do by hand, for two tenants: the
/// control-plane rows that make each account real, one empty tenant file
/// each, and one relay pairing per tenant wrapping that tenant's shared key.
async fn harness() -> Harness {
    let dir = tempfile::tempdir().unwrap();
    let control_url = format!("sqlite://{}/control.db", dir.path().display());
    let tenants_dir = dir.path().join("tenants");
    std::fs::create_dir_all(&tenants_dir).unwrap();

    let mut token_a = String::new();
    let mut token_b = String::new();

    // Checkout: the control-plane row and the empty tenant file, together.
    let map = TenantMap::open(&control_url, &tenants_dir, None)
        .await
        .unwrap();
    for (account, content_key) in [(ACCOUNT_A, CONTENT_KEY_A), (ACCOUNT_B, CONTENT_KEY_B)] {
        control::insert_account(map.control(), account, None, NOW)
            .await
            .unwrap();
        let db = tenant_file_at(&tenants_dir, account).await;
        // The account row the tenant file's own foreign keys require; the
        // desktop's vault holds the real one, and provisioning copies the id.
        accounts::insert(
            &db,
            &AccountRow {
                account_id: account.into(),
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

        // Provisioning: the desktop registers its relay pairing, which wraps
        // the derived shared key (never the content key) under the pairing key.
        let pairing_id = if account == ACCOUNT_A {
            PAIRING_A
        } else {
            PAIRING_B
        };
        let pairing_key: [u8; 32] = if account == ACCOUNT_A {
            [0x21u8; 32]
        } else {
            [0x22u8; 32]
        };
        let wrapped =
            wrap_shared_key_for_pairing(&shared_key(&content_key), &pairing_key, account).unwrap();
        let (token, hash) = generate_pairing_bearer(pairing_id);
        // The relay stores pairing material sealed under its at-rest key,
        // bound to (account, pairing) -- seed the fixture the way the
        // provision endpoint writes it, not in the clear.
        let at_rest = test_relay_config().at_rest_key;
        let sealed_key = remstow_server::at_rest::seal_at_rest(
            &at_rest,
            account,
            pairing_id,
            &b64(&pairing_key),
        )
        .unwrap();
        let sealed_wrap =
            remstow_server::at_rest::seal_at_rest(&at_rest, account, pairing_id, &wrapped).unwrap();
        pairings::insert(
            &db,
            &remstow_db::pairings::PairingRow {
                pairing_id: pairing_id.into(),
                account_id: account.into(),
                label: "relay pairing".into(),
                wrapped_content_key: Some(sealed_wrap),
                pairing_key: Some(sealed_key),
                bearer_token_hash: Some(hash),
                created_at: NOW.into(),
                last_used_at: None,
                revoked_at: None,
                expires_at: None,
                rate_limit_per_minute: None,
                auto_accept_hourly_cap: None,
            },
        )
        .await
        .unwrap();

        // The identity edge: the control plane resolves this pairing id to
        // this account, and nothing else.
        control::index_pairing(map.control(), pairing_id, account, NOW)
            .await
            .unwrap();

        // The mint-time token is the only copy that will ever exist; the
        // desktop keeps it, the relay stores only its hash.
        if account == ACCOUNT_A {
            token_a = token;
        } else {
            token_b = token;
        }
    }

    // The OAuth edge: both subjects allowlisted, GitHub stubbed, one
    // registered client, and an agent token per tenant.
    let gh_subjects: std::collections::HashMap<String, i64> =
        [("gh_A".to_string(), 111), ("gh_B".to_string(), 222)]
            .into_iter()
            .collect();
    let (github_base, github_api, _gh_web, _gh_api) = stub_github_multi(gh_subjects).await;
    let mut config = test_relay_config();
    config.github_base = github_base;
    config.github_api_base = github_api;
    control::allowlist_bind(map.control(), "111", ACCOUNT_A, NOW)
        .await
        .unwrap();
    control::allowlist_bind(map.control(), "222", ACCOUNT_B, NOW)
        .await
        .unwrap();

    let app = build_relay_router(RelayState {
        map: Arc::new(map.clone()),
        config: config.clone(),
        provision_limiter: Arc::new(IpRateLimiter::new(10_000, Duration::from_secs(60))),
        oauth_limiter: Arc::new(IpRateLimiter::new(10_000, Duration::from_secs(60))),
    });

    let (status, body) = send(
        &app,
        "POST",
        "/api/oauth/register",
        Some(json!({
            "client_name": "agents",
            "redirect_uris": ["https://claude.example/oauth/callback"],
            "token_endpoint_auth_method": "none",
        })),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let oauth_client_id = body["client_id"].as_str().unwrap().to_string();

    let verifier = "harness-verifier-0123456789-0123456789-0123456789-012";
    let challenge = {
        use base64::Engine as _;
        use sha2::{Digest, Sha256};
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
    };

    async fn agent_flow(
        app: &axum::Router,
        config: &remstow_server::oauth::RelayConfig,
        client_id: &str,
        verifier: &str,
        challenge: &str,
        gh_code: &str,
    ) -> String {
        let authorize = format!(
            "/api/oauth/authorize?response_type=code&client_id={}&redirect_uri={}&state=s1&code_challenge={}&code_challenge_method=S256&resource={}",
            urlencoding_encode(client_id),
            urlencoding_encode("https://claude.example/oauth/callback"),
            urlencoding_encode(challenge),
            urlencoding_encode(&config.resource()),
        );
        let res = send_raw(app, "GET", &authorize).await;
        assert_eq!(res.status(), StatusCode::FOUND, "authorize redirects");
        let state = location_param(&res, "state").expect("relay state on the GitHub hop");
        let res = send_raw(
            app,
            "GET",
            &format!("/api/oauth/callback?code={gh_code}&state={state}"),
        )
        .await;
        assert_eq!(res.status(), StatusCode::FOUND, "callback redirects");
        let code = location_param(&res, "code").unwrap_or_else(|| {
            panic!(
                "allowlisted subject {gh_code} yields a code; got location={:?}",
                location_of(&res)
            )
        });
        let (status, body) = send_form(
            app,
            "/api/oauth/token",
            &format!(
                "grant_type=authorization_code&code={code}&code_verifier={}&redirect_uri={}&client_id={}",
                urlencoding_encode(verifier),
                urlencoding_encode("https://claude.example/oauth/callback"),
                urlencoding_encode(client_id),
            ),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body["access_token"].as_str().unwrap().to_string()
    }

    let agent_token_a = agent_flow(
        &app,
        &config,
        &oauth_client_id,
        verifier,
        &challenge,
        "gh_A",
    )
    .await;
    let agent_token_b = agent_flow(
        &app,
        &config,
        &oauth_client_id,
        verifier,
        &challenge,
        "gh_B",
    )
    .await;

    Harness {
        _dir: dir,
        app,
        map,
        tenants_dir,
        token_a,
        token_b,
        agent_token_a,
        agent_token_b,
        oauth_client_id,
    }
}

/// Open a tenant file that already exists on disk. Connect would happily
/// create a missing file, so callers that assert on a file's contents check
/// existence first.
async fn tenant_file_at(tenants_dir: &Path, account: &str) -> DbPool {
    let path = tenants_dir.join(format!("{account}.db"));
    let db = connect(&format!("sqlite://{}", path.display()))
        .await
        .unwrap();
    run_migrations(&db).await.unwrap();
    db
}

// ── request helpers ──────────────────────────────────────────────────────────

async fn send(
    app: &axum::Router,
    method: &str,
    uri: &str,
    body: Option<Value>,
    token: Option<&str>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    if body.is_some() {
        builder = builder.header(header::CONTENT_TYPE, "application/json");
    }
    if let Some(t) = token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {t}"));
    }
    let mut req = builder
        .body(
            body.map(|v| Body::from(v.to_string()))
                .unwrap_or_else(|| Body::from(Vec::new())),
        )
        .unwrap();
    req.extensions_mut().insert(ConnectInfo(SocketAddr::new(
        IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
        12345,
    )));
    let res = app.clone().oneshot(req).await.unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    let json = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap_or(Value::Null)
    };
    (status, json)
}

/// One note sealed under the tenant's shared key, through the same functions
/// the desktop push path uses: body sealed by `seal_for_relay`, snapshot id
/// derived from the body, associated data unchanged.
fn sealed_note(note_id: &str, path: &str, body: &str, content_key: &[u8; 32]) -> SealedNote {
    let set = PushSet {
        shared_folders: Vec::new(),
        notes: vec![PushNote {
            note_id: note_id.into(),
            path: Some(path.into()),
            note_type: "capture".into(),
            frontmatter: "{}".into(),
            structure: None,
            updated_at: NOW.into(),
            snapshot_id: snapshot_id_for(content_key, body),
            body: body.into(),
        }],
        withheld: 0,
    };
    seal_for_relay(&set, &shared_key(content_key))
        .unwrap()
        .notes
        .remove(0)
}

fn push_body(notes: &[SealedNote], as_of: &str) -> Value {
    json!({
        "digest": shared_set_digest(notes, &[]),
        "as_of": as_of,
        "notes": notes.iter().map(remstow_sync::WireNote::from).collect::<Vec<_>>(),
    })
}

async fn existing_tenant_db(h: &Harness, account: &str) -> DbPool {
    let path = h.tenants_dir.join(format!("{account}.db"));
    assert!(
        path.exists(),
        "{account}.db must exist before this assertion"
    );
    connect(&format!("sqlite://{}", path.display()))
        .await
        .unwrap()
}

async fn note_ids_in(h: &Harness, account: &str) -> Vec<String> {
    let db = existing_tenant_db(h, account).await;
    notes::list_ids(&db, account).await.unwrap()
}

// ── the router is still the narrow router ────────────────────────────────────

#[tokio::test]
async fn health_is_unauthenticated() {
    let h = harness().await;
    let (status, _) = send(&h.app, "GET", "/api/v1/health", None, None).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn sync_without_a_pairing_is_refused() {
    let h = harness().await;
    let (status, _) = send(&h.app, "GET", "/api/v1/relay/status", None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

/// Sync is the desktop's surface. An OAuth-shaped bearer (no `id.secret`
/// form) resolves to no pairing in the control plane, and is refused.
#[tokio::test]
async fn an_oauth_shaped_token_is_refused_on_sync() {
    let h = harness().await;
    let (status, _) = send(
        &h.app,
        "GET",
        "/api/v1/relay/status",
        None,
        Some("gho_agent_oauth_token"),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn the_notes_api_is_not_mounted() {
    let h = harness().await;
    let (status, _) = send(&h.app, "GET", "/api/v1/account", None, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

// ── two tenants, correctly routed ────────────────────────────────────────────

/// Both tenants push, and each status read sees only its own set. The
/// positive half of the map: tenancy routes, it does not merely refuse.
#[tokio::test]
async fn each_tenant_pushes_and_reads_only_its_own_set() {
    let h = harness().await;
    let a = sealed_note("note_a", "work/plan-a", "PLAN A", &CONTENT_KEY_A);
    let b = sealed_note("note_b", "work/plan-b", "PLAN B", &CONTENT_KEY_B);

    let (status, body) = send(
        &h.app,
        "POST",
        "/api/v1/relay/push",
        Some(push_body(&[a], NOW)),
        Some(&h.token_a),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["outcome"], "applied");

    let (status, body) = send(
        &h.app,
        "POST",
        "/api/v1/relay/push",
        Some(push_body(&[b], NOW)),
        Some(&h.token_b),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let (status, body) = send(
        &h.app,
        "GET",
        "/api/v1/relay/status",
        None,
        Some(&h.token_a),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["note_count"], 1, "A sees one note");

    let (status, body) = send(
        &h.app,
        "GET",
        "/api/v1/relay/status",
        None,
        Some(&h.token_b),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["note_count"], 1, "B sees one note");

    assert_eq!(note_ids_in(&h, ACCOUNT_A).await, ["note_a"]);
    assert_eq!(note_ids_in(&h, ACCOUNT_B).await, ["note_b"]);
}

// ── cross-tenant refusal ─────────────────────────────────────────────────────

/// A's credential, a push body that names B's account_id (an attacker's guess
/// at the API), and B's note id reused in the hope the relay trusts the body.
/// Everything lands in A's file under A's account; B's file and B's pushed
/// bytes are untouched.
#[tokio::test]
async fn a_token_cannot_apply_into_b_even_when_the_request_names_b() {
    let h = harness().await;
    // B pushes its own note first, so there is something to be corrupted.
    let b_note = sealed_note("note_b", "work/plan-b", "PLAN B", &CONTENT_KEY_B);
    let b_ciphertext = b_note.ciphertext.clone();
    let (status, body) = send(
        &h.app,
        "POST",
        "/api/v1/relay/push",
        Some(push_body(&[b_note], NOW)),
        Some(&h.token_b),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    // A pushes with its own valid token, but the JSON names B's account_id
    // and recycles B's note id.
    let forged = sealed_note("note_b", "work/plan-b", "FORGED", &CONTENT_KEY_A);
    let mut body = push_body(&[forged], NOW);
    body["account_id"] = json!(ACCOUNT_B);

    let (status, body) = send(
        &h.app,
        "POST",
        "/api/v1/relay/push",
        Some(body),
        Some(&h.token_a),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    // The write landed in A's file — the only account the credential names.
    assert_eq!(
        note_ids_in(&h, ACCOUNT_A).await,
        ["note_b"],
        "the push applied to the authenticated account's file"
    );
    // B's file still holds exactly what B pushed, under B's key.
    let db = existing_tenant_db(&h, ACCOUNT_B).await;
    let snap = remstow_db::snapshots::get_latest_for_note(&db, "note_b", ACCOUNT_B)
        .await
        .unwrap()
        .expect("B's note must survive");
    assert_eq!(
        snap.payload, b_ciphertext,
        "a request naming B must not rewrite B's stored bytes"
    );
}

/// A pull returns only A's proposals; an ack naming B's proposal deletes
/// nothing of B's.
#[tokio::test]
async fn a_token_cannot_pull_or_ack_bs_proposals() {
    let h = harness().await;
    seed_pending_proposal(&h, ACCOUNT_A, "prop_a", PAIRING_A).await;
    seed_pending_proposal(&h, ACCOUNT_B, "prop_b", PAIRING_B).await;

    let (status, body) = send(&h.app, "GET", "/api/v1/relay/pull", None, Some(&h.token_a)).await;
    assert_eq!(status, StatusCode::OK);
    let pulled: Vec<&str> = body["proposals"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["proposal_id"].as_str().unwrap())
        .collect();
    assert_eq!(
        pulled,
        ["prop_a"],
        "A's pull must be A's proposals only: {body}"
    );

    let (status, body) = send(
        &h.app,
        "POST",
        "/api/v1/relay/ack",
        Some(json!({ "ids": ["prop_b"] })),
        Some(&h.token_a),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["deleted"], 0, "A cannot acknowledge B's proposal");

    let db = existing_tenant_db(&h, ACCOUNT_B).await;
    let remaining = proposals::list_pending(&db, ACCOUNT_B).await.unwrap();
    assert_eq!(remaining.len(), 1, "B's proposal must still be pending");
    assert_eq!(remaining[0].proposal_id, "prop_b");
}

/// Over MCP, an OAuth agent for A lists and reads only A's notes. Reading
/// B's note id is answered from A's file — where it does not exist — and
/// B's body never appears anywhere in the response. This is the agent-level
/// proof: the identity that reaches MCP is a GitHub subject via the
/// allowlist, and it lands in exactly one tenant file.
#[tokio::test]
async fn an_oauth_agent_cannot_read_the_other_tenant() {
    let h = harness().await;
    let a = sealed_note("note_a", "work/plan-a", "PLAN A BODY", &CONTENT_KEY_A);
    let b = sealed_note("note_b", "work/plan-b", "B ONLY SECRET", &CONTENT_KEY_B);
    let (status, body) = send(
        &h.app,
        "POST",
        "/api/v1/relay/push",
        Some(push_body(&[a], NOW)),
        Some(&h.token_a),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = send(
        &h.app,
        "POST",
        "/api/v1/relay/push",
        Some(push_body(&[b], NOW)),
        Some(&h.token_b),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    // A's agent reads A's own note, decrypted through A's shared key.
    let (status, body) = mcp_call(
        &h,
        &h.agent_token_a,
        "read_note",
        json!({ "note_id": "note_a" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(
        body.to_string().contains("PLAN A BODY"),
        "A's agent must read A's own note: {body}"
    );

    // A's agent cannot read B's note, and cannot even be told it exists.
    let (status, body) = mcp_call(
        &h,
        &h.agent_token_a,
        "read_note",
        json!({ "note_id": "note_b" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let text = body.to_string();
    assert!(
        text.contains("note_not_found") || text.contains("note_not_permitted"),
        "B's note must be absent or refused for A's agent: {text}"
    );
    assert!(
        !text.contains("B ONLY SECRET"),
        "the response leaked the other tenant's body"
    );

    // The listing is A's listing.
    let (status, body) = mcp_call(&h, &h.agent_token_a, "list_notes", json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let text = body.to_string();
    assert!(
        text.contains("note_a"),
        "A's own note must be listed: {text}"
    );
    assert!(
        !text.contains("note_b") && !text.contains("B ONLY SECRET"),
        "the listing leaked the other tenant: {text}"
    );

    // And B's agent sees the mirror image: B's note, never A's.
    let (status, body) = mcp_call(
        &h,
        &h.agent_token_b,
        "read_note",
        json!({ "note_id": "note_b" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(
        body.to_string().contains("B ONLY SECRET"),
        "B's agent reads B's note: {body}"
    );
    let (status, body) = mcp_call(
        &h,
        &h.agent_token_b,
        "read_note",
        json!({ "note_id": "note_a" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(
        !body.to_string().contains("PLAN A BODY"),
        "B's agent must not read A's note: {body}"
    );
}

/// The doors are strict in both directions: a pairing bearer is not an OAuth
/// token, and an OAuth token is not a pairing bearer.
#[tokio::test]
async fn each_door_refuses_the_other_credential() {
    let h = harness().await;
    // A's pairing bearer at the OAuth door: refused, with a 401 that points
    // a compliant client at the flow it should be running instead.
    let (status, _) = send(
        &h.app,
        "POST",
        "/mcp",
        Some(json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" })),
        Some(&h.token_a),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // A's agent token at the pairing door: refused, bare.
    let (status, _) = send(
        &h.app,
        "POST",
        "/bearer/mcp",
        Some(json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" })),
        Some(&h.agent_token_a),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

/// A client that probes a door with a GET before committing to the flow
/// must meet the same 401 a POST-without-auth meets: with metadata at the
/// OAuth door so discovery starts, bare at the pairing door so OAuth
/// auto-detection does not half-fire. Answering axum's bare 405 taught
/// probe-first clients there was no auth surface at all -- no popup, a
/// phantom "connected", an empty tool list.
#[tokio::test]
async fn a_get_probe_meets_the_doors_auth_signal() {
    let h = harness().await;
    let res = send_raw(&h.app, "GET", "/mcp").await;
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
    let wa = res.headers()[header::WWW_AUTHENTICATE].to_str().unwrap();
    assert!(
        wa.contains("resource_metadata=")
            && wa.contains("/.well-known/oauth-protected-resource/mcp"),
        "unexpected www-authenticate: {wa}"
    );

    let res = send_raw(&h.app, "GET", "/bearer/mcp").await;
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(
        res.headers()[header::WWW_AUTHENTICATE].to_str().unwrap(),
        "Bearer"
    );
}

/// Streamable HTTP opens the SSE channel with GET after OAuth. Ignoring the
/// token on that GET 401s a connected client and it never POSTs tools/list —
/// phantom "connected", empty catalogue.
#[tokio::test]
async fn an_authenticated_get_opens_the_sse_channel() {
    let h = harness().await;
    let res = send_raw_with(
        &h.app,
        "GET",
        "/mcp",
        &[("authorization", &format!("Bearer {}", h.agent_token_a))],
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK, "must not 401 a valid token");
    let ct = res.headers()[header::CONTENT_TYPE].to_str().unwrap();
    assert!(
        ct.starts_with("text/event-stream"),
        "unexpected content-type: {ct}"
    );

    let res = send_raw_with(
        &h.app,
        "GET",
        "/bearer/mcp",
        &[("authorization", &format!("Bearer {}", h.token_a))],
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK);
    let ct = res.headers()[header::CONTENT_TYPE].to_str().unwrap();
    assert!(ct.starts_with("text/event-stream"), "{ct}");
}

/// MCP notifications have no id and must not get a JSON-RPC error. A
/// `method not found` on `notifications/initialized` is how a client
/// finishes OAuth, then drops the session before tools/list.
#[tokio::test]
async fn notifications_are_accepted_without_a_jsonrpc_error() {
    let h = harness().await;
    let (status, body) = send(
        &h.app,
        "POST",
        "/mcp",
        Some(json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        })),
        Some(&h.agent_token_a),
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED, "{body}");
}

/// The initialize probe is the one that matters: a client that sends an
/// unauthenticated initialize and gets a 200 reads "open server" and never
/// starts discovery -- a phantom connection with no tools and no popup. The
/// doors answer it like every other unauthenticated request: 401 with the
/// door's auth signal. With a credential, initialize is served as before.
#[tokio::test]
async fn an_unauthenticated_initialize_is_refused_at_both_doors() {
    let h = harness().await;
    let init = json!({
        "jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": {
            "protocolVersion": "2025-06-18", "capabilities": {},
            "clientInfo": { "name": "probe", "version": "0" }
        }
    });

    let (status, body) = send(&h.app, "POST", "/mcp", Some(init.clone()), None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");

    let (status, body) = send(&h.app, "POST", "/bearer/mcp", Some(init.clone()), None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");

    let (status, body) = send(&h.app, "POST", "/mcp", Some(init), Some(&h.agent_token_a)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body["result"]["protocolVersion"].is_string(), "{body}");

    let (status, body) = send(
        &h.app,
        "POST",
        "/bearer/mcp",
        Some(json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize" })),
        Some(&h.token_a),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body["result"]["protocolVersion"].is_string(), "{body}");
}

/// The pairing door serves the same tool surface: a pairing bearer lists,
/// reads, and decrypts — the credential Mistral-class clients hold.
#[tokio::test]
async fn the_pairing_door_serves_the_full_tool_surface() {
    let h = harness().await;
    let a = sealed_note("note_a", "work/plan-a", "PLAN A BODY", &CONTENT_KEY_A);
    let (status, body) = send(
        &h.app,
        "POST",
        "/api/v1/relay/push",
        Some(push_body(&[a], NOW)),
        Some(&h.token_a),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let (status, body) = send(
        &h.app,
        "POST",
        "/bearer/mcp",
        Some(json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" })),
        Some(&h.token_a),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body["result"]["tools"].as_array().unwrap().len() > 5);

    let (status, body) = mcp_call_at(
        &h.app,
        "/bearer/mcp",
        &h.token_a,
        "read_note",
        json!({ "note_id": "note_a" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(
        body.to_string().contains("PLAN A BODY"),
        "the pairing door decrypts: {body}"
    );
}

/// Revoking every active pairing cuts the OAuth agent off — revocation must
/// mean something on both doors — with the one message that fixes it.
#[tokio::test]
async fn an_agent_with_no_active_pairing_is_refused_with_directions() {
    let h = harness().await;
    let db = existing_tenant_db(&h, ACCOUNT_A).await;
    sqlx::query("UPDATE mcp_pairings SET revoked_at = ? WHERE account_id = ?")
        .bind(NOW)
        .bind(ACCOUNT_A)
        .execute(&db)
        .await
        .unwrap();

    let (status, body) = mcp_call(&h, &h.agent_token_a, "list_notes", json!({})).await;
    assert_eq!(status, StatusCode::OK, "the agent authenticated fine");
    let text = body.to_string();
    assert!(
        text.contains("no active relay pairing"),
        "the refusal must say what fixes it: {text}"
    );

    // The pairing door is equally dead.
    let (status, _) = send(
        &h.app,
        "POST",
        "/bearer/mcp",
        Some(json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" })),
        Some(&h.token_a),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

// ── fail closed ──────────────────────────────────────────────────────────────

/// A pairing row that exists in a tenant file but was never indexed in the
/// control plane authenticates nothing. Provisioning writes both; a row
/// missing its index is corrupted state, and the safe reading is refusal.
#[tokio::test]
async fn a_pairing_unknown_to_the_control_plane_is_refused() {
    let h = harness().await;
    // A row in A's file with no control-plane index entry.
    let db = existing_tenant_db(&h, ACCOUNT_A).await;
    let (token, hash) = generate_pairing_bearer("pair-orphan");
    pairings::insert(
        &db,
        &remstow_db::pairings::PairingRow {
            pairing_id: "pair-orphan".into(),
            account_id: ACCOUNT_A.into(),
            label: "unindexed".into(),
            wrapped_content_key: Some("w".into()),
            pairing_key: Some(b64(&[0x33u8; 32])),
            bearer_token_hash: Some(hash),
            created_at: NOW.into(),
            last_used_at: None,
            revoked_at: None,
            expires_at: None,
            rate_limit_per_minute: None,
            auto_accept_hourly_cap: None,
        },
    )
    .await
    .unwrap();

    let (status, _) = send(&h.app, "GET", "/api/v1/relay/status", None, Some(&token)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // Both agent doors refuse it: the OAuth door with a 401 pointing at the
    // resource metadata (a pairing bearer is not an OAuth token), the
    // pairing door with a bare 401.
    let (status, body) = send(
        &h.app,
        "POST",
        "/mcp",
        Some(json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" })),
        Some(&token),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
    let (status, _) = send(
        &h.app,
        "POST",
        "/bearer/mcp",
        Some(json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" })),
        Some(&token),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

/// A control-plane account with no tenant file gets no pool: the request is
/// refused and **no file is created**. The request path never provisions.
#[tokio::test]
async fn a_control_account_without_a_tenant_file_is_refused_and_creates_no_file() {
    let h = harness().await;
    let ghost = "ACRN-TENANT-GHOST-003";
    control::insert_account(h.map.control(), ghost, None, NOW)
        .await
        .unwrap();
    let (token, _) = generate_pairing_bearer("pair-ghost");
    control::index_pairing(h.map.control(), "pair-ghost", ghost, NOW)
        .await
        .unwrap();

    let (status, _) = send(&h.app, "GET", "/api/v1/relay/status", None, Some(&token)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let (status, _) = send(
        &h.app,
        "POST",
        "/mcp",
        Some(json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" })),
        Some(&token),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    assert!(
        !h.tenants_dir.join(format!("{ghost}.db")).exists(),
        "a refused request must not create the tenant file it asked about"
    );

    // The map itself: no pool, even if someone asks directly.
    assert!(h.map.handle_for(ghost).await.is_none());
}

/// A stray file on disk without a control row serves nobody — restoring a
/// tenant file onto the box is not enough to make it a tenant.
#[tokio::test]
async fn a_stray_tenant_file_without_a_control_row_serves_nobody() {
    let h = harness().await;
    let stray = "ACRN-TENANT-STRAY-04";
    let path = h.tenants_dir.join(format!("{stray}.db"));
    let db = connect(&format!("sqlite://{}", path.display()))
        .await
        .unwrap();
    run_migrations(&db).await.unwrap();
    assert!(path.exists(), "the stray file exists on disk");

    assert!(h.map.handle_for(stray).await.is_none());
}

// ── helpers ──────────────────────────────────────────────────────────────────

async fn mcp_call_at(
    app: &axum::Router,
    path: &str,
    token: &str,
    tool: &str,
    args: Value,
) -> (StatusCode, Value) {
    send(
        app,
        "POST",
        path,
        Some(json!({
            "jsonrpc": "2.0",
            "id": 7,
            "method": "tools/call",
            "params": { "name": tool, "arguments": args }
        })),
        Some(token),
    )
    .await
}

async fn mcp_call(h: &Harness, token: &str, tool: &str, args: Value) -> (StatusCode, Value) {
    mcp_call_at(&h.app, "/mcp", token, tool, args).await
}

/// A pending proposal in a tenant file, sealed under that tenant's shared
/// key, as an agent's propose call would leave it.
async fn seed_pending_proposal(h: &Harness, account: &str, proposal_id: &str, pairing_id: &str) {
    let content_key = if account == ACCOUNT_A {
        CONTENT_KEY_A
    } else {
        CONTENT_KEY_B
    };
    let shared = shared_key(&content_key);
    let ad = ad_for_proposal(proposal_id, pairing_id);
    let ciphertext = encrypt_envelope(b"an agent's work", &shared, &ad).unwrap();

    let db = existing_tenant_db(h, account).await;
    proposals::insert(
        &db,
        &remstow_db::proposals::ProposalRow {
            proposal_id: proposal_id.into(),
            account_id: account.into(),
            target_note_id: None,
            path: None,
            pairing_id: pairing_id.into(),
            body_ciphertext: ciphertext,
            nonce: String::new(),
            associated_data: b64(&ad),
            status: ProposalStatus::Pending,
            resolution_reason_ciphertext: None,
            created_at: NOW.into(),
            resolved_at: None,
            hints_json: None,
            auto_accepted: false,
            note_type: None,
            frontmatter_json: None,
            schema_status: None,
            issues_json: None,
            model: None,
            prompt_hint: None,
            summary: None,
            session_id: None,
            base_snapshot_id: None,
            sealed_under: remstow_db::proposals::SEALED_UNDER_SHARED.into(),
        },
    )
    .await
    .unwrap();
}

// ── provisioning ─────────────────────────────────────────────────────────────

struct ProvisionHarness {
    _dir: TempDir,
    app: axum::Router,
    map: TenantMap,
    tenants_dir: PathBuf,
    account: String,
    /// The provision credential, as the operator CLI prints it once.
    credential: String,
    content_key: [u8; 32],
    pairing_key: [u8; 32],
}

/// What `relay add-tenant` (and, later, checkout) does, for one tenant: the
/// control-plane account row, an empty tenant file with the account row its
/// foreign keys require, and a per-account provision credential.
async fn provision_harness() -> ProvisionHarness {
    let dir = tempfile::tempdir().unwrap();
    let control_url = format!("sqlite://{}/control.db", dir.path().display());
    let tenants_dir = dir.path().join("tenants");
    std::fs::create_dir_all(&tenants_dir).unwrap();

    let account = "ACRN-PROVISION-0001".to_string();
    let content_key = [0x51u8; 32];

    let map = TenantMap::open(&control_url, &tenants_dir, None)
        .await
        .unwrap();
    control::insert_account(map.control(), &account, None, NOW)
        .await
        .unwrap();
    let db = tenant_file_at(&tenants_dir, &account).await;
    accounts::insert(
        &db,
        &AccountRow {
            account_id: account.clone(),
            passphrase_hash: "relay-managed".into(),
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

    let (credential, secret_hash) = generate_pairing_bearer(&account);
    control::set_provision_credential(map.control(), &account, &secret_hash, None, NOW)
        .await
        .unwrap();

    let app = build_relay_router(RelayState {
        map: Arc::new(map.clone()),
        config: test_relay_config(),
        provision_limiter: Arc::new(IpRateLimiter::new(10_000, Duration::from_secs(60))),
        oauth_limiter: Arc::new(IpRateLimiter::new(10_000, Duration::from_secs(60))),
    });

    ProvisionHarness {
        _dir: dir,
        app,
        map,
        tenants_dir,
        account,
        credential,
        content_key,
        pairing_key: [0x61u8; 32],
    }
}

impl ProvisionHarness {
    fn shared_key(&self) -> [u8; 32] {
        shared_key(&self.content_key)
    }

    /// The desktop's half of the registration: wrap the derived shared key
    /// under the pairing key, with the shared-key wrap tag.
    fn wrapped_shared_key(&self) -> String {
        remstow_engine::push::wrap_shared_key_for_pairing(
            &self.shared_key(),
            &self.pairing_key,
            &self.account,
        )
        .unwrap()
    }

    fn request(&self, label: &str) -> Value {
        json!({
            "label": label,
            "pairing_key": b64(&self.pairing_key),
            "wrapped_shared_key": self.wrapped_shared_key(),
        })
    }

    async fn provision(&self, body: Value, credential: &str) -> (StatusCode, Value) {
        send(
            &self.app,
            "POST",
            "/api/v1/relay/provision",
            Some(body),
            Some(credential),
        )
        .await
    }

    async fn pairing_rows(&self) -> Vec<String> {
        let db = existing_tenant_db_for(&self.tenants_dir, &self.account).await;
        pairings::list_for_account(&db, &self.account)
            .await
            .unwrap()
            .into_iter()
            .map(|row| row.pairing_id)
            .collect()
    }
}

async fn existing_tenant_db_for(tenants_dir: &Path, account: &str) -> DbPool {
    let path = tenants_dir.join(format!("{account}.db"));
    assert!(
        path.exists(),
        "{account}.db must exist before this assertion"
    );
    connect(&format!("sqlite://{}", path.display()))
        .await
        .unwrap()
}

/// The full desktop story in one flow: present the provision credential,
/// receive a pairing bearer, push the shared set, and read it back over MCP.
#[tokio::test]
async fn a_provision_credential_registers_a_working_relay_pairing() {
    let h = provision_harness().await;
    let (status, body) = h.provision(h.request("desktop"), &h.credential).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["account_id"], h.account.as_str());
    assert!(body["pairing_id"].as_str().unwrap().starts_with("pair_"));
    let bearer = body["bearer_token"].as_str().unwrap().to_string();

    // The registered pairing reaches sync and MCP: push, then read back.
    let note = sealed_note("note_p", "work/plan", "PROVISIONED", &h.content_key);
    let (status, body) = send(
        &h.app,
        "POST",
        "/api/v1/relay/push",
        Some(push_body(&[note], NOW)),
        Some(&bearer),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let (status, body) =
        mcp_call_named(&h.app, &bearer, "read_note", json!({ "note_id": "note_p" })).await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        body.to_string().contains("PROVISIONED"),
        "the provisioned pairing must read what it pushed: {body}"
    );
}

/// A desktop-minted pairing wraps the shared key under the pairing key, and
/// the stored wrap opens under the shared-key tag — the content key's wrap
/// tag refuses. The relay ends up holding the derived key alone.
#[tokio::test]
async fn the_provisioned_pairing_stores_a_shared_key_wrap_under_its_own_tag() {
    let h = provision_harness().await;
    let (status, body) = h.provision(h.request("desktop"), &h.credential).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let pairing_id = body["pairing_id"].as_str().unwrap().to_string();

    let db = existing_tenant_db_for(&h.tenants_dir, &h.account).await;
    let row = pairings::get_by_id(&db, &pairing_id, &h.account)
        .await
        .unwrap()
        .unwrap();
    let stored = row.wrapped_content_key.unwrap();
    let stored_key = row.pairing_key.unwrap();

    // The stored columns are sealed under the server's at-rest key, bound
    // to (account, pairing) -- opening one under a foreign pairing refuses.
    let at_rest = test_relay_config().at_rest_key;
    let wrapped = remstow_server::at_rest::open_at_rest(&at_rest, &h.account, &pairing_id, &stored)
        .expect("the stored wrap is an at-rest envelope for this pairing");
    let pairing_key_b64 =
        remstow_server::at_rest::open_at_rest(&at_rest, &h.account, &pairing_id, &stored_key)
            .expect("the stored pairing key is sealed too");
    assert_ne!(
        stored, wrapped,
        "the wrap must not sit in the file in the clear"
    );

    // Inside the seal, the wrap opens as the shared key under the
    // shared-key tag...
    let opened = decrypt_envelope(
        &wrapped,
        &h.pairing_key,
        &ad_for_shared_key_wrap(&h.account),
    )
    .unwrap();
    assert_eq!(opened, h.shared_key());
    assert_eq!(pairing_key_b64, b64(&h.pairing_key));
    // ...and the content key's own wrap tag does not authenticate it.
    assert!(decrypt_envelope(
        &wrapped,
        &h.pairing_key,
        &ad_for_mcp_wrapped_key(&h.account)
    )
    .is_err());
}

/// Disabling from the desktop — `POST /revoke` with the pairing bearer —
/// revokes the pairing (its key material is NULLed), retires the index row
/// that makes it live, and deletes the account's copy: the pushed notes and
/// the proposals awaiting collection. A bearer that never belonged to the
/// pairing authenticates nothing, and a revoked pairing cannot revoke again.
#[tokio::test]
async fn revoke_deletes_the_pairing_and_the_copy() {
    let h = harness().await;
    let a = sealed_note("note_a", "work/plan-a", "PLAN A", &CONTENT_KEY_A);
    let (status, body) = send(
        &h.app,
        "POST",
        "/api/v1/relay/push",
        Some(push_body(&[a], NOW)),
        Some(&h.token_a),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    seed_pending_proposal(&h, ACCOUNT_A, "prop_a", PAIRING_A).await;
    assert_eq!(note_ids_in(&h, ACCOUNT_A).await, ["note_a"]);

    let (status, body) = send(
        &h.app,
        "POST",
        "/api/v1/relay/revoke",
        None,
        Some(&h.token_a),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["revoked"], true);

    // The copy is gone: notes (with their snapshots and ops) and proposals.
    assert!(note_ids_in(&h, ACCOUNT_A).await.is_empty());
    let db = existing_tenant_db(&h, ACCOUNT_A).await;
    let remaining: Vec<String> = sqlx::query_scalar("SELECT proposal_id FROM proposals")
        .fetch_all(&db)
        .await
        .unwrap();
    assert!(
        remaining.is_empty(),
        "proposals must be purged: {remaining:?}"
    );

    // The pairing row survives for audit, revoked, with its key material
    // NULLed per the revocation invariant.
    let row = pairings::get_by_id(&db, PAIRING_A, ACCOUNT_A)
        .await
        .unwrap()
        .unwrap();
    assert!(row.revoked_at.is_some());
    assert!(row.wrapped_content_key.is_none());
    assert!(row.pairing_key.is_none());

    // The index row is gone: the pairing resolves to no account any more.
    assert_eq!(h.map.pairing_account(PAIRING_A).await, None);

    // The door is dead: the same bearer authenticates nothing now.
    let (status, _) = send(
        &h.app,
        "POST",
        "/api/v1/relay/revoke",
        None,
        Some(&h.token_a),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

/// A bearer the relay does not know is refused before anything is touched.
#[tokio::test]
async fn revoke_refuses_an_unknown_bearer() {
    let h = harness().await;
    let (status, _) = send(
        &h.app,
        "POST",
        "/api/v1/relay/revoke",
        None,
        Some("pair-ghost.nosecret"),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

/// The classic provisioning mistake — wrapping the vault's content key the/// The classic provisioning mistake — wrapping the vault's content key the
/// way a loopback pairing is minted — is refused at registration, before it
/// can become a pairing that can never be read through.
#[tokio::test]
async fn a_wrap_under_the_content_key_tag_is_refused() {
    let h = provision_harness().await;
    let wrong_wrap = encrypt_envelope(
        &h.shared_key(),
        &h.pairing_key,
        &ad_for_mcp_wrapped_key(&h.account),
    )
    .unwrap();
    let mut body = h.request("desktop");
    body["wrapped_shared_key"] = json!(wrong_wrap);

    let (status, _) = h.provision(body, &h.credential).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(h.pairing_rows().await.is_empty(), "nothing was stored");
}

/// A wrong secret authenticates nothing, and stores nothing.
#[tokio::test]
async fn a_wrong_provision_secret_is_refused() {
    let h = provision_harness().await;
    let (token, _) = generate_pairing_bearer(&h.account); // right shape, wrong secret
    let (status, _) = h.provision(h.request("desktop"), &token).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert!(h.pairing_rows().await.is_empty());
}

/// An expired credential is refused even when the secret matches.
#[tokio::test]
async fn an_expired_provision_credential_is_refused() {
    let h = provision_harness().await;
    control::set_provision_credential(
        h.map.control(),
        &h.account,
        &credential_hash(&h.credential),
        Some("2026-01-01T00:00:00Z"),
        NOW,
    )
    .await
    .unwrap();

    let (status, _) = h.provision(h.request("desktop"), &h.credential).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

/// The no-god-token proof: a credential is keyed by account, so one
/// account's secret cannot provision another account, even claiming it.
#[tokio::test]
async fn one_accounts_credential_cannot_provision_another() {
    let h = provision_harness().await;
    // Account A's secret, claiming account B: the lookup is by the claimed
    // account, where this secret has never been registered.
    let other = "ACRN-PROVISION-0002";
    control::insert_account(h.map.control(), other, None, NOW)
        .await
        .unwrap();
    let db = connect(&format!("sqlite://{}/{other}.db", h.tenants_dir.display()))
        .await
        .unwrap();
    run_migrations(&db).await.unwrap();

    let claimed = format!("{other}.{}", h.credential.split_once('.').unwrap().1);
    let (status, _) = h.provision(h.request("desktop"), &claimed).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

/// A credential for an account whose tenant file was never created is
/// refused — the relay is not ready — and no file is created to satisfy it.
#[tokio::test]
async fn provision_without_a_tenant_file_refuses_and_creates_no_file() {
    let h = provision_harness().await;
    let ghost = "ACRN-PROVISION-0003";
    control::insert_account(h.map.control(), ghost, None, NOW)
        .await
        .unwrap();
    let (credential, secret_hash) = generate_pairing_bearer(ghost);
    control::set_provision_credential(h.map.control(), ghost, &secret_hash, None, NOW)
        .await
        .unwrap();

    let body = h.request("desktop");
    let (status, resp) = send(
        &h.app,
        "POST",
        "/api/v1/relay/provision",
        Some(body),
        Some(&credential),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{resp}");
    assert!(
        !h.tenants_dir.join(format!("{ghost}.db")).exists(),
        "provisioning must not create the tenant file it asked about"
    );
}

/// The operator and the request path agree on what an account id may be:
/// the same shape check, and a bad id never becomes a file name.
#[test]
fn the_operator_path_rejects_unsafe_account_ids() {
    assert!(is_safe_account_id("ACRN-A3F2-7B7C-4D6E-2F2C"));
    assert!(!is_safe_account_id("../escape"));
}

/// SHA-256 of the secret half, the way the credential's hash is stored.
fn credential_hash(credential: &str) -> String {
    use sha2::{Digest, Sha256};
    let secret = credential.split_once('.').unwrap().1;
    hex::encode(Sha256::digest(secret.as_bytes()))
}

async fn mcp_call_named(
    app: &axum::Router,
    token: &str,
    tool: &str,
    args: Value,
) -> (StatusCode, Value) {
    // The provisioned pairing authenticates at the pairing door.
    send(
        app,
        "POST",
        "/bearer/mcp",
        Some(json!({
            "jsonrpc": "2.0",
            "id": 9,
            "method": "tools/call",
            "params": { "name": tool, "arguments": args }
        })),
        Some(token),
    )
    .await
}

// ── OAuth discovery + registration ───────────────────────────────────────────

/// RFC 9728 protected-resource metadata, at the /mcp-scoped path only. The
/// root alias is deliberately absent: on the prior art it is what sent a
/// path-scoped client to the wrong conclusion and cost it its bearer.
#[tokio::test]
async fn the_mcp_resource_is_discoverable_and_the_root_alias_serves_nothing() {
    let h = harness().await;
    let (status, body) = send(
        &h.app,
        "GET",
        "/.well-known/oauth-protected-resource/mcp",
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["resource"], "https://relay.example/mcp");
    assert_eq!(body["authorization_servers"][0], "https://relay.example");
    assert_eq!(body["bearer_methods_supported"][0], "header");

    let (status, _) = send(
        &h.app,
        "GET",
        "/.well-known/oauth-protected-resource",
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "no root alias");
}

/// RFC 8414 metadata: the relay is its own authorization server, GitHub is
/// only ever upstream.
#[tokio::test]
async fn the_authorization_server_metadata_advertises_the_whole_flow() {
    let h = harness().await;
    let (status, body) = send(
        &h.app,
        "GET",
        "/.well-known/oauth-authorization-server",
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["issuer"], "https://relay.example");
    assert_eq!(
        body["registration_endpoint"],
        "https://relay.example/api/oauth/register"
    );
    assert_eq!(
        body["authorization_endpoint"],
        "https://relay.example/api/oauth/authorize"
    );
    assert_eq!(
        body["token_endpoint"],
        "https://relay.example/api/oauth/token"
    );
    assert_eq!(body["code_challenge_methods_supported"][0], "S256");
    assert_eq!(body["token_endpoint_auth_methods_supported"][0], "none");
    assert_eq!(body["response_types_supported"][0], "code");
}

/// Dynamic registration mints a public client whose exact redirect URIs are
/// stored. The metadata a client must not claim is refused, not normalized.
#[tokio::test]
async fn a_public_client_registers_and_confidential_claims_are_refused() {
    let h = harness().await;
    let (status, body) = send(
        &h.app,
        "POST",
        "/api/oauth/register",
        Some(json!({
            "client_name": "Claude",
            "redirect_uris": ["https://claude.example/oauth/callback"],
            "token_endpoint_auth_method": "none",
        })),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let client_id = body["client_id"].as_str().unwrap().to_string();
    assert!(client_id.starts_with("mcp_"));
    assert_eq!(body["token_endpoint_auth_method"], "none");
    assert_eq!(body["grant_types"][0], "authorization_code");

    // The registration round-trips through the control plane.
    let row = control::get_oauth_client(h.map.control(), &client_id)
        .await
        .unwrap()
        .expect("registered client is stored");
    assert!(row.redirect_uris.contains("claude.example"));

    // A confidential client claim is refused, not silently accepted.
    let (status, body) = send(
        &h.app,
        "POST",
        "/api/oauth/register",
        Some(json!({
            "redirect_uris": ["https://claude.example/oauth/callback"],
            "token_endpoint_auth_method": "client_secret_basic",
        })),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["error"], "invalid_client_metadata");

    // So is an empty redirect list, and a non-loopback http redirect.
    for bad in [
        json!({ "redirect_uris": [] }),
        json!({ "redirect_uris": ["http://evil.example/callback"] }),
    ] {
        let (status, _) = send(&h.app, "POST", "/api/oauth/register", Some(bad), None).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }

    // Loopback http and private-use schemes are legal for installed clients.
    for good in ["http://127.0.0.1:8765/callback", "claude://oauth/callback"] {
        let (status, _) = send(
            &h.app,
            "POST",
            "/api/oauth/register",
            Some(json!({ "redirect_uris": [good] })),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{good} must register");
    }
}

// ── the OAuth flow, against a stub GitHub ────────────────────────────────────

/// A stub GitHub standing in for the upstream identity provider: token
/// exchange and /user, with the subject id the test chooses.
/// Production GitHub is two origins: `github.com` does authorize + token
/// exchange; `api.github.com` does `/user`. A single stub hid the bug
/// where the relay posted the code to the API origin and GitHub 404'd.
async fn stub_github_multi(
    subjects: std::collections::HashMap<String, i64>,
) -> (
    String,
    String,
    tokio::task::JoinHandle<()>,
    tokio::task::JoinHandle<()>,
) {
    use axum::extract::{Form, State};
    use std::sync::Arc as StdArc;
    let subjects = StdArc::new(subjects);
    let web = axum::Router::new()
        .route(
            "/login/oauth/access_token",
            axum::routing::post(
                move |State(subjects): State<StdArc<std::collections::HashMap<String, i64>>>,
                      Form(form): Form<std::collections::HashMap<String, String>>| async move {
                    let subject = form
                        .get("code")
                        .and_then(|code| subjects.get(code))
                        .copied()
                        .unwrap_or(0);
                    axum::Json(serde_json::json!({
                        "access_token": format!("gho_{subject}"),
                        "token_type": "bearer",
                    }))
                },
            ),
        )
        .with_state(subjects);
    // The API origin 404s the token path the way api.github.com does, so a
    // relay that posts the code here cannot complete the flow.
    let api = axum::Router::new()
        .route(
            "/login/oauth/access_token",
            axum::routing::post(|| async {
                (
                    StatusCode::NOT_FOUND,
                    axum::Json(serde_json::json!({
                        "message": "Not Found",
                        "status": "404",
                    })),
                )
            }),
        )
        .route(
            "/user",
            axum::routing::get(|headers: axum::http::HeaderMap| async move {
                let bearer = headers
                    .get("authorization")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| v.strip_prefix("Bearer gho_"))
                    .and_then(|v| v.parse::<i64>().ok())
                    .unwrap_or(0);
                axum::Json(serde_json::json!({"id": bearer, "login": "tester"}))
            }),
        );
    let web_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let web_addr = web_listener.local_addr().unwrap();
    let api_addr = api_listener.local_addr().unwrap();
    let web_handle = tokio::spawn(async move {
        axum::serve(web_listener, web).await.unwrap();
    });
    let api_handle = tokio::spawn(async move {
        axum::serve(api_listener, api).await.unwrap();
    });
    (
        format!("http://{web_addr}"),
        format!("http://{api_addr}"),
        web_handle,
        api_handle,
    )
}

async fn stub_github(
    subject: i64,
) -> (
    String,
    String,
    tokio::task::JoinHandle<()>,
    tokio::task::JoinHandle<()>,
) {
    let web = axum::Router::new().route(
        "/login/oauth/access_token",
        axum::routing::post(|| async {
            axum::Json(
                serde_json::json!({"access_token": "gho_stub_token", "token_type": "bearer"}),
            )
        }),
    );
    let api = axum::Router::new()
        .route(
            "/login/oauth/access_token",
            axum::routing::post(|| async {
                (
                    StatusCode::NOT_FOUND,
                    axum::Json(serde_json::json!({
                        "message": "Not Found",
                        "status": "404",
                    })),
                )
            }),
        )
        .route(
            "/user",
            axum::routing::get(move || async move {
                axum::Json(serde_json::json!({"id": subject, "login": "tester"}))
            }),
        );
    let web_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let web_addr = web_listener.local_addr().unwrap();
    let api_addr = api_listener.local_addr().unwrap();
    let web_handle = tokio::spawn(async move {
        axum::serve(web_listener, web).await.unwrap();
    });
    let api_handle = tokio::spawn(async move {
        axum::serve(api_listener, api).await.unwrap();
    });
    (
        format!("http://{web_addr}"),
        format!("http://{api_addr}"),
        web_handle,
        api_handle,
    )
}

/// One tenant, allowlisted to a stub GitHub subject, with a registered
/// OAuth client and a PKCE pair ready.
#[allow(dead_code)] // `map` and `subject` pin the harness's shape for future assertions
struct OAuthHarness {
    _dir: TempDir,
    app: axum::Router,
    map: TenantMap,
    config: remstow_server::oauth::RelayConfig,
    client_id: String,
    redirect_uri: String,
    verifier: String,
    challenge: String,
    subject: String,
}

async fn oauth_harness(stub_subject: i64, allowlisted: Option<&str>) -> OAuthHarness {
    let dir = tempfile::tempdir().unwrap();
    let control_url = format!("sqlite://{}/control.db", dir.path().display());
    let tenants_dir = dir.path().join("tenants");
    std::fs::create_dir_all(&tenants_dir).unwrap();

    let map = TenantMap::open(&control_url, &tenants_dir, None)
        .await
        .unwrap();
    control::insert_account(map.control(), ACCOUNT_A, None, NOW)
        .await
        .unwrap();
    let db = tenant_file_at(&tenants_dir, ACCOUNT_A).await;
    accounts::insert(
        &db,
        &AccountRow {
            account_id: ACCOUNT_A.into(),
            passphrase_hash: "relay-managed".into(),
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
    // The relay pairing the bridge will select: the shared key, wrapped.
    let pairing_key: [u8; 32] = [0x71u8; 32];
    let wrapped = remstow_engine::push::wrap_shared_key_for_pairing(
        &shared_key(&CONTENT_KEY_A),
        &pairing_key,
        ACCOUNT_A,
    )
    .unwrap();
    let (token, hash) = generate_pairing_bearer(PAIRING_A);
    pairings::insert(
        &db,
        &remstow_db::pairings::PairingRow {
            pairing_id: PAIRING_A.into(),
            account_id: ACCOUNT_A.into(),
            label: "relay pairing".into(),
            wrapped_content_key: Some(wrapped),
            pairing_key: Some(b64(&pairing_key)),
            bearer_token_hash: Some(hash),
            created_at: NOW.into(),
            last_used_at: None,
            revoked_at: None,
            expires_at: None,
            rate_limit_per_minute: None,
            auto_accept_hourly_cap: None,
        },
    )
    .await
    .unwrap();
    let _ = token;

    let (github_base, github_api, _gh_web, _gh_api) = stub_github(stub_subject).await;
    let mut config = test_relay_config();
    config.github_base = github_base;
    config.github_api_base = github_api;

    // The allowlist binding is deliberate and independent of what GitHub
    // says: most tests bind the stub's subject; the refusal test binds
    // someone else entirely, so a perfectly good GitHub login is refused.
    let subject_str = stub_subject.to_string();
    match allowlisted {
        Some(bound) => {
            control::allowlist_bind(map.control(), bound, ACCOUNT_A, NOW)
                .await
                .unwrap();
        }
        None => {
            control::allowlist_bind(map.control(), &subject_str, ACCOUNT_A, NOW)
                .await
                .unwrap();
        }
    }

    let app = build_relay_router(RelayState {
        map: Arc::new(map.clone()),
        config: config.clone(),
        provision_limiter: Arc::new(IpRateLimiter::new(10_000, Duration::from_secs(60))),
        oauth_limiter: Arc::new(IpRateLimiter::new(10_000, Duration::from_secs(60))),
    });

    // Register a client the way Claude does.
    let (status, body) = send(
        &app,
        "POST",
        "/api/oauth/register",
        Some(json!({
            "client_name": "test client",
            "redirect_uris": ["https://claude.example/oauth/callback"],
            "token_endpoint_auth_method": "none",
        })),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let client_id = body["client_id"].as_str().unwrap().to_string();

    // RFC 7636: the verifier is 43+ chars; the challenge is its S256 hash.
    let verifier = "test-verifier-0123456789-0123456789-0123456789-0123456789";
    let challenge = {
        use base64::Engine as _;
        use sha2::{Digest, Sha256};
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
    };

    OAuthHarness {
        _dir: dir,
        app,
        map,
        config,
        client_id,
        redirect_uri: "https://claude.example/oauth/callback".into(),
        verifier: verifier.to_string(),
        challenge,
        subject: subject_str,
    }
}

async fn send_raw(app: &axum::Router, method: &str, uri: &str) -> axum::response::Response {
    let mut req = Request::builder()
        .method(method)
        .uri(uri)
        .body(Body::empty())
        .unwrap();
    req.extensions_mut().insert(ConnectInfo(SocketAddr::new(
        IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
        12345,
    )));
    app.clone().oneshot(req).await.unwrap()
}

fn location_of(res: &axum::response::Response) -> Option<String> {
    res.headers()
        .get(header::LOCATION)?
        .to_str()
        .ok()
        .map(str::to_string)
}

fn location_param(res: &axum::response::Response, key: &str) -> Option<String> {
    let u = url::Url::parse(&location_of(res)?).ok()?;
    u.query_pairs()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.to_string())
}

impl OAuthHarness {
    async fn authorize(&self, overrides: serde_json::Value) -> axum::response::Response {
        let mut params: Vec<(&str, String)> = vec![
            ("response_type", "code".to_string()),
            ("client_id", self.client_id.clone()),
            ("redirect_uri", self.redirect_uri.clone()),
            ("state", "client-state-123".to_string()),
            ("code_challenge", self.challenge.clone()),
            ("code_challenge_method", "S256".to_string()),
            ("resource", self.config.resource()),
        ];
        if let Some(map) = overrides.as_object() {
            for (k, v) in map {
                let idx = params.iter().position(|(name, _)| name == k);
                match (idx, v.as_str()) {
                    (Some(i), Some(val)) => params[i].1 = val.to_string(),
                    (Some(i), None) => {
                        params.remove(i);
                    }
                    (None, Some(val)) => params.push((k.as_str(), val.to_string())),
                    (None, None) => {}
                }
            }
        }
        let query: String = params
            .iter()
            .map(|(k, v)| format!("{k}={}", urlencoding_encode(v)))
            .collect::<Vec<_>>()
            .join("&");
        send_raw(&self.app, "GET", &format!("/api/oauth/authorize?{query}")).await
    }

    async fn complete_flow(&self) -> (StatusCode, Value) {
        let res = self.authorize(json!({})).await;
        if res.status() != StatusCode::FOUND {
            let status = res.status();
            let loc = location_of(&res);
            let bytes = res.into_body().collect().await.unwrap().to_bytes();
            panic!(
                "authorize did not redirect: {status} loc={loc:?} body={}",
                String::from_utf8_lossy(&bytes)
            );
        }
        let state = location_param(&res, "state").expect("GitHub hop carries the relay's state");

        let res = send_raw(
            &self.app,
            "GET",
            &format!("/api/oauth/callback?code=gh_test_code&state={state}"),
        )
        .await;
        assert_eq!(
            res.status(),
            StatusCode::FOUND,
            "callback redirects to the client"
        );
        let code = location_param(&res, "code").expect("client receives a code");

        send_form(
            &self.app,
            "/api/oauth/token",
            &format!(
                "grant_type=authorization_code&code={code}&code_verifier={}&redirect_uri={}&client_id={}",
                urlencoding_encode(&self.verifier),
                urlencoding_encode(&self.redirect_uri),
                urlencoding_encode(&self.client_id),
            ),
        )
        .await
    }
}

async fn send_form(app: &axum::Router, uri: &str, form: &str) -> (StatusCode, Value) {
    let mut req = Request::builder()
        .method("POST")
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
        .body(Body::from(form.to_string()))
        .unwrap();
    req.extensions_mut().insert(ConnectInfo(SocketAddr::new(
        IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
        12345,
    )));
    let res = app.clone().oneshot(req).await.unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    let json = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, json)
}

fn urlencoding_encode(value: &str) -> String {
    url::form_urlencoded::Serializer::new(String::new())
        .append_pair("v", value)
        .finish()
        .trim_start_matches("v=")
        .to_string()
}

/// The whole flow a spec-compliant client runs: register, authorize through
/// GitHub, redeem with PKCE — and the token names the allowlisted subject.
#[tokio::test]
async fn the_full_oauth_flow_issues_a_relay_token_for_the_allowlisted_subject() {
    let h = oauth_harness(111, None).await;
    let (status, body) = h.complete_flow().await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["token_type"], "Bearer");
    assert!(body["expires_in"].as_i64().unwrap() > 0);

    let token = body["access_token"].as_str().unwrap();
    assert_eq!(
        remstow_server::oauth::verify_agent_token(&h.config, token).as_deref(),
        Some("111"),
        "the token's subject is the immutable GitHub id"
    );
}

/// A subject the allowlist has never heard of completes GitHub fine and is
/// still refused — by redirecting the client with access_denied, the only
/// channel it can read.
#[tokio::test]
async fn an_unallowlisted_subject_is_refused_at_the_callback() {
    let h = oauth_harness(999, Some("111")).await;
    let res = h.authorize(json!({})).await;
    let state = location_param(&res, "state").unwrap();
    let res = send_raw(
        &h.app,
        "GET",
        &format!("/api/oauth/callback?code=gh_test_code&state={state}"),
    )
    .await;
    assert_eq!(res.status(), StatusCode::FOUND);
    assert_eq!(
        location_param(&res, "error").as_deref(),
        Some("access_denied")
    );
    assert_eq!(
        location_param(&res, "state").as_deref(),
        Some("client-state-123")
    );
}

/// The PKCE proof is not decorative: a code stolen off the redirect is
/// worthless without the verifier.
#[tokio::test]
async fn a_wrong_pkce_verifier_redeems_nothing() {
    let h = oauth_harness(111, None).await;
    let res = h.authorize(json!({})).await;
    let state = location_param(&res, "state").unwrap();
    let res = send_raw(
        &h.app,
        "GET",
        &format!("/api/oauth/callback?code=gh_test_code&state={state}"),
    )
    .await;
    let code = location_param(&res, "code").unwrap();

    let (status, body) = send_form(
        &h.app,
        "/api/oauth/token",
        &format!(
            "grant_type=authorization_code&code={code}&code_verifier=wrong-verifier-0123456789-0123456789-0123456789&redirect_uri={}&client_id={}",
            urlencoding_encode(&h.redirect_uri),
            urlencoding_encode(&h.client_id),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"], "invalid_grant");
}

/// A redeemed code is dead: replay gets the same refusal as an unknown one.
#[tokio::test]
async fn a_code_redeems_exactly_once() {
    let h = oauth_harness(111, None).await;
    let (status, first) = h.complete_flow().await;
    assert_eq!(status, StatusCode::OK, "{first}");
    let code = {
        // Re-run authorize+callback to get a second code is wrong — the
        // replay must use the SAME code. Re-derive it from a fresh flow.
        let res = h.authorize(json!({})).await;
        let state = location_param(&res, "state").unwrap();
        let res = send_raw(
            &h.app,
            "GET",
            &format!("/api/oauth/callback?code=gh_test_code&state={state}"),
        )
        .await;
        location_param(&res, "code").unwrap()
    };
    let form = |code: &str| {
        format!(
            "grant_type=authorization_code&code={code}&code_verifier={}&redirect_uri={}&client_id={}",
            urlencoding_encode(&h.verifier),
            urlencoding_encode(&h.redirect_uri),
            urlencoding_encode(&h.client_id),
        )
    };
    let (status, _) = send_form(&h.app, "/api/oauth/token", &form(&code)).await;
    assert_eq!(status, StatusCode::OK, "the fresh code redeems");
    let (status, body) = send_form(&h.app, "/api/oauth/token", &form(&code)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "the replay is refused");
    assert_eq!(body["error"], "invalid_grant");
}

/// The authorize endpoint validates the client and redirect **before**
/// redirecting anywhere: an unknown client or a redirect that does not
/// exact-match its registration is a plain error, never an open redirect.
#[tokio::test]
async fn authorize_refuses_unknown_clients_and_mismatched_redirects_without_redirecting() {
    let h = oauth_harness(111, None).await;
    let unknown_client = h.authorize(json!({ "client_id": "mcp_nonexistent" })).await;
    assert_eq!(unknown_client.status(), StatusCode::BAD_REQUEST);
    assert!(
        location_of(&unknown_client).is_none(),
        "no redirect for an unknown client"
    );

    let bad_redirect = h
        .authorize(json!({ "redirect_uri": "https://evil.example/callback" }))
        .await;
    assert_eq!(bad_redirect.status(), StatusCode::BAD_REQUEST);
    assert!(location_of(&bad_redirect).is_none());
}

/// A client asking for a resource other than this relay's /mcp gets
/// invalid_target — a token must never be minted for somewhere else.
#[tokio::test]
async fn a_foreign_resource_indicator_is_refused() {
    let h = oauth_harness(111, None).await;
    let res = h
        .authorize(json!({ "resource": "https://other.example/mcp" }))
        .await;
    assert_eq!(res.status(), StatusCode::FOUND);
    assert_eq!(
        location_param(&res, "error").as_deref(),
        Some("invalid_target")
    );
}

/// Relay-issued tokens are bound: a tampered signature, a wrong audience,
/// or an unconfigured verifier all fail closed.
#[tokio::test]
async fn agent_tokens_refuse_tampering_and_wrong_audiences() {
    let h = oauth_harness(111, None).await;
    let (status, body) = h.complete_flow().await;
    assert_eq!(status, StatusCode::OK);
    let token = body["access_token"].as_str().unwrap().to_string();

    // Flip a character in the signature.
    let mut tampered = token.clone();
    let last = tampered.pop().unwrap();
    tampered.push(if last == 'A' { 'B' } else { 'A' });
    assert!(remstow_server::oauth::verify_agent_token(&h.config, &tampered).is_none());

    // Same secret, wrong audience: minted for somewhere else, refused here.
    #[derive(serde::Serialize)]
    struct Claims<'a> {
        sub: &'a str,
        iss: &'a str,
        aud: &'a str,
        exp: i64,
    }
    let wrong_aud = jsonwebtoken::encode(
        &jsonwebtoken::Header::new(jsonwebtoken::Algorithm::HS256),
        &Claims {
            sub: "111",
            iss: "https://relay.example",
            aud: "https://other.example/mcp",
            exp: 4_102_444_800,
        },
        &jsonwebtoken::EncodingKey::from_secret(&h.config.jwt_secret),
    )
    .unwrap();
    assert!(remstow_server::oauth::verify_agent_token(&h.config, &wrong_aud).is_none());
}

async fn send_raw_with(
    app: &axum::Router,
    method: &str,
    uri: &str,
    extra: &[(&str, &str)],
) -> axum::response::Response {
    let mut builder = Request::builder().method(method).uri(uri);
    for (k, v) in extra {
        builder = builder.header(*k, *v);
    }
    let mut req = builder.body(Body::empty()).unwrap();
    req.extensions_mut().insert(ConnectInfo(SocketAddr::new(
        IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
        12345,
    )));
    app.clone().oneshot(req).await.unwrap()
}

/// Browser clients preflight DCR and token. A 405 here is why Claude.ai
/// and Grok never reach the GitHub popup even when the rest of the AS works.
#[tokio::test]
async fn oauth_endpoints_advertise_cors_for_browser_clients() {
    let h = harness().await;
    let origin = "https://claude.ai";
    let res = send_raw_with(
        &h.app,
        "OPTIONS",
        "/api/oauth/register",
        &[
            ("origin", origin),
            ("access-control-request-method", "POST"),
            ("access-control-request-headers", "content-type"),
        ],
    )
    .await;
    assert_eq!(res.status(), StatusCode::OK, "preflight must not 405");
    assert_eq!(
        res.headers()
            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .and_then(|v| v.to_str().ok()),
        Some("*")
    );

    let res = send_raw_with(
        &h.app,
        "POST",
        "/api/oauth/token",
        &[
            ("origin", origin),
            ("content-type", "application/x-www-form-urlencoded"),
        ],
    )
    .await;
    assert_eq!(
        res.headers()
            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .and_then(|v| v.to_str().ok()),
        Some("*"),
        "the token response itself must be readable from the browser"
    );
}

/// A client that cannot complete OAuth probes root discovery on whatever
/// host it was given. A 200 there makes it drop the pairing bearer. The
/// dedicated host 404s discovery and strips resource_metadata off the 401
/// so the bearer survives.
#[tokio::test]
async fn oauth_discovery_is_hidden_on_the_bearer_host() {
    let h = harness().await;
    let bearer = &[("host", "bearer.example")];

    let res = send_raw_with(
        &h.app,
        "GET",
        "/.well-known/oauth-authorization-server",
        bearer,
    )
    .await;
    assert_eq!(res.status(), StatusCode::NOT_FOUND);

    let res = send_raw_with(
        &h.app,
        "GET",
        "/.well-known/oauth-protected-resource/mcp",
        bearer,
    )
    .await;
    assert_eq!(res.status(), StatusCode::NOT_FOUND);

    let res = send_raw_with(&h.app, "POST", "/api/oauth/register", bearer).await;
    assert_eq!(res.status(), StatusCode::NOT_FOUND);

    // The public host is unchanged: OAuth clients still find the AS.
    let res = send_raw(&h.app, "GET", "/.well-known/oauth-authorization-server").await;
    assert_eq!(res.status(), StatusCode::OK);

    let res = send_raw_with(&h.app, "GET", "/mcp", bearer).await;
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(
        res.headers()[header::WWW_AUTHENTICATE].to_str().unwrap(),
        "Bearer",
        "bearer host 401s must not advertise resource_metadata"
    );
}
