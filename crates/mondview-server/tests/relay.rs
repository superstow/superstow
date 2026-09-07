//! Relay tenancy, at the HTTP surface.
//!
//! Two tenant files, one control plane, and proof that a credential for one
//! account cannot reach the other's — not by pushing, not by pulling, not by
//! naming the other account in a request, not over MCP. This is the code
//! where a mistake is a vault disclosure rather than a bug, so the refusal is
//! pinned from the first commit, and every guard here must fail if removed.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use base64::Engine as _;
use http_body_util::BodyExt;
use mondview_core::{
    ad_for_proposal, derive_shared_key, encrypt_envelope, generate_pairing_bearer, snapshot_id_for,
};
use mondview_db::accounts::AccountRow;
use mondview_db::{
    accounts, connect, control, notes, pairings, proposals, run_migrations, AccountStatus, DbPool,
    ProposalStatus,
};
use mondview_engine::push::{seal_for_relay, wrap_shared_key_for_pairing, PushNote, PushSet};
use mondview_engine::{shared_set_digest, SealedNote};
use mondview_server::{build_relay_router, RelayState, TenantMap};
use serde_json::{json, Value};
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

struct Harness {
    _dir: TempDir,
    app: axum::Router,
    map: TenantMap,
    tenants_dir: PathBuf,
    token_a: String,
    token_b: String,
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
        pairings::insert(
            &db,
            &mondview_db::pairings::PairingRow {
                pairing_id: pairing_id.into(),
                account_id: account.into(),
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

    let app = build_relay_router(RelayState {
        map: Arc::new(map.clone()),
    });

    Harness {
        _dir: dir,
        app,
        map,
        tenants_dir,
        token_a,
        token_b,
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
    let req = builder
        .body(
            body.map(|v| Body::from(v.to_string()))
                .unwrap_or_else(|| Body::from(Vec::new())),
        )
        .unwrap();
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
        "digest": shared_set_digest(notes),
        "as_of": as_of,
        "notes": notes.iter().map(mondview_sync::WireNote::from).collect::<Vec<_>>(),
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
    let snap = mondview_db::snapshots::get_latest_for_note(&db, "note_b", ACCOUNT_B)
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

/// Over MCP, A's bearer lists and reads only A's notes. Reading B's note id
/// is answered from A's file — where it does not exist — and B's body never
/// appears anywhere in the response.
#[tokio::test]
async fn a_pairing_bearer_cannot_mcp_read_the_other_tenant() {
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

    // A can read its own note, decrypted through its own shared key.
    let (status, body) =
        mcp_call(&h, &h.token_a, "read_note", json!({ "note_id": "note_a" })).await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        body.to_string().contains("PLAN A BODY"),
        "A must read its own note: {body}"
    );

    // A cannot read B's note, and cannot even be told it exists.
    let (status, body) =
        mcp_call(&h, &h.token_a, "read_note", json!({ "note_id": "note_b" })).await;
    assert_eq!(status, StatusCode::OK);
    let text = body.to_string();
    assert!(
        text.contains("note_not_found") || text.contains("note_not_permitted"),
        "B's note must be absent or refused for A: {text}"
    );
    assert!(
        !text.contains("B ONLY SECRET"),
        "the response leaked the other tenant's body"
    );

    // The listing is A's listing.
    let (status, body) = mcp_call(&h, &h.token_a, "list_notes", json!({})).await;
    assert_eq!(status, StatusCode::OK);
    let text = body.to_string();
    assert!(
        text.contains("note_a"),
        "A's own note must be listed: {text}"
    );
    assert!(
        !text.contains("note_b") && !text.contains("B ONLY SECRET"),
        "the listing leaked the other tenant: {text}"
    );
}

/// The MCP identity edge answers initialize without a credential (generic
/// clients discover the server before authenticating) and refuses tool
/// methods without one.
#[tokio::test]
async fn mcp_initialize_needs_no_credential_and_tools_need_one() {
    let h = harness().await;
    let (status, body) = send(
        &h.app,
        "POST",
        "/mcp",
        Some(json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize" })),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["result"]["serverInfo"]["name"], "mondview-mcp");

    let (status, body) = send(
        &h.app,
        "POST",
        "/mcp",
        Some(json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" })),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["error"]["code"], -32001);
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
        &mondview_db::pairings::PairingRow {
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

    let (status, body) = send(
        &h.app,
        "POST",
        "/mcp",
        Some(json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" })),
        Some(&token),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["error"]["code"], -32001);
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

    let (status, body) = send(
        &h.app,
        "POST",
        "/mcp",
        Some(json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" })),
        Some(&token),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["error"]["code"], -32001);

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

async fn mcp_call(h: &Harness, token: &str, tool: &str, args: Value) -> (StatusCode, Value) {
    send(
        &h.app,
        "POST",
        "/mcp",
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
        &mondview_db::proposals::ProposalRow {
            proposal_id: proposal_id.into(),
            account_id: account.into(),
            target_note_id: None,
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
            sealed_under: mondview_db::proposals::SEALED_UNDER_SHARED.into(),
        },
    )
    .await
    .unwrap();
}
