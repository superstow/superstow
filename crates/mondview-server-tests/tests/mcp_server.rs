//! Integration tests for the MCP JSON-RPC server (slice 6.5.G).
//!
//! Tests drive `POST /mcp` through the full router via `tower::oneshot`.
//! Auth uses the pairing bearer format: `<pairing_id>.<secret>`.

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;

use axum::{
    body::Body,
    extract::ConnectInfo,
    http::{header, Method, Request, StatusCode},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use http_body_util::BodyExt;
use mondview_db::{
    notes::NoteRow,
    pool::test_pool,
    snapshots::SnapshotRow,
    types::{NoteType, ProposalStatus},
    DbPool,
};
use mondview_server::{build_router, AppState};
use serde_json::{json, Value};
use tower::ServiceExt;

// ─── helpers ──────────────────────────────────────────────────────────────────

const FAKE_HASH: &str = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";

fn fake_addr() -> SocketAddr {
    SocketAddr::new(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)), 12345)
}

async fn read_json(body: Body) -> Value {
    let bytes = body.collect().await.unwrap().to_bytes();
    serde_json::from_slice(&bytes).unwrap()
}

struct TestCtx {
    pool: DbPool,
    router: axum::Router,
}

impl TestCtx {
    async fn new() -> Self {
        let pool = test_pool().await;
        let state = AppState::for_tests(pool.clone());
        let mcp_state = mondview_mcp::McpState::new(pool.clone(), Arc::new(|_, _| {}), None);
        let router = build_router(state).merge(mondview_mcp::build_mcp_router(mcp_state));
        TestCtx { pool, router }
    }

    /// The desktop loopback's wiring: the MCP adapter adopts the app's engine
    /// and serves PLAINTEXT payloads, because the vault is files on disk and
    /// sealing happens only on the way to the relay.
    async fn new_local_with_root(root: std::path::PathBuf) -> Self {
        let pool = test_pool().await;
        let state = AppState::for_tests(pool.clone());
        let sink = Arc::new(mondview_engine::FnEventSink(|_, _| {}));
        let engine = mondview_engine::Engine::new(
            pool.clone(),
            sink,
            mondview_engine::AuthPolicy::default(),
        );
        let mcp_state = mondview_mcp::McpState::from_engine_local(engine, Some(root), None);
        let router = build_router(state).merge(mondview_mcp::build_mcp_router(mcp_state));
        TestCtx { pool, router }
    }

    fn req_json(method: Method, uri: &str, body: Value, bearer: Option<&str>) -> Request<Body> {
        let mut builder = Request::builder()
            .method(method)
            .uri(uri)
            .header(header::CONTENT_TYPE, "application/json");
        if let Some(b) = bearer {
            builder = builder.header(header::AUTHORIZATION, format!("Bearer {b}"));
        }
        let mut req = builder.body(Body::from(body.to_string())).unwrap();
        req.extensions_mut().insert(ConnectInfo(fake_addr()));
        req
    }

    async fn send_mcp(&self, body: Value, bearer: Option<&str>) -> (StatusCode, Value) {
        let req = Self::req_json(Method::POST, "/mcp", body, bearer);
        let res = self.router.clone().oneshot(req).await.unwrap();
        let status = res.status();
        let json = read_json(res.into_body()).await;
        (status, json)
    }

    /// Drive an authed (session-bearer) HTTP endpoint.
    async fn send_http(
        &self,
        method: Method,
        uri: &str,
        body: Value,
        bearer: &str,
    ) -> (StatusCode, Value) {
        let req = Self::req_json(method, uri, body, Some(bearer));
        let res = self.router.clone().oneshot(req).await.unwrap();
        let status = res.status();
        let json = if status == StatusCode::NO_CONTENT {
            Value::Null
        } else {
            read_json(res.into_body()).await
        };
        (status, json)
    }

    /// Sign up via HTTP and return account_id + session bearer token.
    async fn signup(&self) -> (String, String) {
        let req = Self::req_json(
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
            None,
        );
        let res = self.router.clone().oneshot(req).await.unwrap();
        let body = read_json(res.into_body()).await;
        let account_id = body["account"]["account_id"].as_str().unwrap().to_string();
        let token = body["bearer_token"].as_str().unwrap().to_string();
        (account_id, token)
    }

    /// Create a pairing with a known content_key and return the MCP bearer token.
    async fn create_pairing(
        &self,
        account_id: &str,
        session_token: &str,
        content_key: &[u8; 32],
    ) -> String {
        // Generate a random pairing key; use it to wrap the content key.
        let pairing_key: [u8; 32] = {
            use std::collections::hash_map::DefaultHasher;
            use std::hash::{Hash, Hasher};
            let mut h = DefaultHasher::new();
            content_key.hash(&mut h);
            let seed = h.finish();
            let mut k = [0u8; 32];
            k[..8].copy_from_slice(&seed.to_le_bytes());
            k[8..16].copy_from_slice(&seed.wrapping_add(1).to_le_bytes());
            k[16..24].copy_from_slice(&seed.wrapping_add(2).to_le_bytes());
            k[24..32].copy_from_slice(&seed.wrapping_add(3).to_le_bytes());
            k
        };

        let ad = mondview_core::ad_for_mcp_wrapped_key(account_id);
        let wrapped = mondview_core::encrypt_envelope(content_key, &pairing_key, &ad).unwrap();

        let req = Self::req_json(
            Method::POST,
            "/api/v1/mcp/pairings",
            json!({
                "label": "Test pairing",
                "wrapped_content_key": wrapped,
                "pairing_key": STANDARD.encode(pairing_key)
            }),
            Some(session_token),
        );
        let res = self.router.clone().oneshot(req).await.unwrap();
        let body = read_json(res.into_body()).await;
        body["bearer_token"].as_str().unwrap().to_string()
    }

    /// Insert a note + snapshot directly into the DB with properly encrypted content.
    async fn insert_encrypted_note(
        &self,
        account_id: &str,
        content_key: &[u8; 32],
        body_text: &str,
    ) -> (String, String) {
        let note_id = mondview_core::new_note_id();
        let snapshot_id = mondview_core::new_snapshot_id();
        let now = "2026-01-01T00:00:00Z";

        let note = NoteRow {
            note_id: note_id.clone(),
            account_id: account_id.to_string(),
            note_type: NoteType::capture(),
            // Filed, and the folder is shared below. An unfiled note sits in no
            // folder, so no folder can have shared it and an agent can never
            // read one. These tests are about what the tools do, not about the
            // boundary; the boundary has its own tests, in the engine and at the
            // bottom of this file.
            path: Some(format!("vault/{note_id}")),
            frontmatter: "{}".to_string(),
            structure: None,
            created_at: now.to_string(),
            updated_at: now.to_string(),
            deleted_at: None,
            origin_pairing_id: None,
            origin_model: None,
            origin_prompt_hint: None,
            origin_session_id: None,
        };
        mondview_db::notes::insert(&self.pool, &note).await.unwrap();
        share_folder(&self.pool, account_id, "vault").await;

        let ad = mondview_core::ad_for_snapshot(&note_id, &snapshot_id);
        let ciphertext =
            mondview_core::encrypt_envelope(body_text.as_bytes(), content_key, &ad).unwrap();

        let snap = SnapshotRow {
            snapshot_id: snapshot_id.clone(),
            note_id: note_id.clone(),
            // The server world seals; the test seed seals with it.
            payload: ciphertext,
            nonce: String::new(),
            associated_data: String::new(),
            op_count: 0,
            created_at: now.to_string(),
        };
        mondview_db::snapshots::insert(&self.pool, &snap)
            .await
            .unwrap();

        (note_id, snapshot_id)
    }

    /// Insert a note by its routing-visible metadata only (no snapshot). The
    /// search/backlinks/related read tools work off these plaintext columns, so
    /// this is enough to exercise them. Returns the minted note id.
    async fn insert_meta_note(
        &self,
        account_id: &str,
        note_type: &str,
        path: Option<&str>,
        frontmatter: &str,
    ) -> String {
        let note_id = mondview_core::new_note_id();
        let note = NoteRow {
            note_id: note_id.clone(),
            account_id: account_id.to_string(),
            note_type: NoteType(note_type.to_string()),
            path: path.map(str::to_string),
            frontmatter: frontmatter.to_string(),
            structure: None,
            created_at: "2026-01-01T00:00:00Z".to_string(),
            updated_at: "2026-01-01T00:00:00Z".to_string(),
            deleted_at: None,
            origin_pairing_id: None,
            origin_model: None,
            origin_prompt_hint: None,
            origin_session_id: None,
        };
        mondview_db::notes::insert(&self.pool, &note).await.unwrap();
        note_id
    }
}

fn jrpc(id: u64, method: &str, params: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})
}

// ─── initialize (no auth) ────────────────────────────────────────────────────

#[tokio::test]
async fn initialize_returns_protocol_version() {
    let ctx = TestCtx::new().await;
    let (status, body) = ctx
        .send_mcp(
            jrpc(1, "initialize", json!({"protocolVersion": "2025-11-25"})),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["result"]["protocolVersion"], "2025-11-25");
    assert_eq!(body["result"]["serverInfo"]["name"], "mondview-mcp");
    assert!(body["error"].is_null());
}

#[tokio::test]
async fn ping_returns_empty_result() {
    let ctx = TestCtx::new().await;
    let (status, body) = ctx.send_mcp(jrpc(2, "ping", json!({})), None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(body["error"].is_null());
}

#[tokio::test]
async fn unknown_method_returns_32601() {
    let ctx = TestCtx::new().await;
    let (status, body) = ctx.send_mcp(jrpc(3, "bogus/method", json!({})), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["error"]["code"], -32601);
}

// ─── tools/list ──────────────────────────────────────────────────────────────

#[tokio::test]
async fn tools_list_requires_auth() {
    let ctx = TestCtx::new().await;
    let (status, body) = ctx.send_mcp(jrpc(4, "tools/list", json!({})), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["error"]["code"], -32001);
}

#[tokio::test]
async fn tools_list_advertises_the_catalogue() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let content_key = [0x42u8; 32];
    let mcp_bearer = ctx
        .create_pairing(&account_id, &session, &content_key)
        .await;

    let (status, body) = ctx
        .send_mcp(jrpc(5, "tools/list", json!({})), Some(&mcp_bearer))
        .await;
    assert_eq!(status, StatusCode::OK);
    let tools = body["result"]["tools"].as_array().unwrap();
    let names: Vec<&str> = tools.iter().map(|t| t["name"].as_str().unwrap()).collect();
    // The original core loop.
    assert!(names.contains(&"list_notes"));
    assert!(names.contains(&"read_note"));
    assert!(names.contains(&"propose_note"));
    // Read tools added in the catalogue build-out.
    assert!(names.contains(&"account_status"));
    assert!(names.contains(&"vault_info"));
    assert!(names.contains(&"vault_get_types"));
    // The explicit write split.
    assert!(names.contains(&"propose_note_create"));
    assert!(names.contains(&"propose_note_edit"));
    assert!(names.contains(&"propose_note_append"));
}

/// Call a no-argument read tool and return its parsed JSON content payload.
async fn call_simple_tool(ctx: &TestCtx, bearer: &str, tool: &str) -> serde_json::Value {
    let (status, body) = ctx
        .send_mcp(
            jrpc(7, "tools/call", json!({"name": tool, "arguments": {}})),
            Some(bearer),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{tool} should return 200");
    let text = body["result"]["content"][0]["text"].as_str().unwrap();
    serde_json::from_str(text).unwrap()
}

#[tokio::test]
async fn account_status_reports_active_and_can_propose() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let key = [0x11u8; 32];
    let bearer = ctx.create_pairing(&account_id, &session, &key).await;
    // `can_read` was hardcoded true. It now answers the real question, so a
    // fresh vault with nothing shared reports that there is nothing to read.
    let out = call_simple_tool(&ctx, &bearer, "account_status").await;
    assert_eq!(out["status"], "active");
    assert_eq!(out["can_read"], false, "nothing is shared by default");
    assert_eq!(out["can_propose"], true);

    share_folder(&ctx.pool, &account_id, "work").await;
    let out = call_simple_tool(&ctx, &bearer, "account_status").await;
    assert_eq!(out["can_read"], true);
    assert_eq!(out["readable_folders"], json!(["work"]));
    assert_eq!(out["excluded_folder_count"], 0);
}

#[tokio::test]
async fn vault_info_reports_zero_for_a_fresh_account() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let key = [0x12u8; 32];
    let bearer = ctx.create_pairing(&account_id, &session, &key).await;
    let out = call_simple_tool(&ctx, &bearer, "vault_info").await;
    assert_eq!(out["total_notes"], 0);
    assert_eq!(out["total_proposals_pending"], 0);
    assert!(out["vault_created_at"].is_string());
}

/// `embedding_status` had no assertion anywhere, so any change to how it is
/// derived would have passed the suite silently. It is the one field of
/// `vault_info` computed from a rule rather than read straight out of a row.
///
/// (`embedding_jobs::count_indexed` sounds like it counts jobs but issues the
/// same `SELECT COUNT(*) FROM embeddings` as `embeddings::count`, so the two
/// are interchangeable here. This test cannot tell them apart, and does not
/// try to.)
#[tokio::test]
async fn vault_info_reports_embedding_freshness() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let key = [0x14u8; 32];
    let bearer = ctx.create_pairing(&account_id, &session, &key).await;

    // No embeddings, no jobs.
    let out = call_simple_tool(&ctx, &bearer, "vault_info").await;
    assert_eq!(out["embedding_status"], "unavailable");

    // An embedding exists but no job was ever queued. Reading "indexed" from
    // the jobs table would keep this at "unavailable".
    let note_id = ctx
        .insert_meta_note(&account_id, "capture", Some("captures/x"), "{}")
        .await;
    mondview_db::embeddings::upsert(
        &ctx.pool,
        &mondview_db::embeddings::EmbeddingRow {
            note_id: note_id.clone(),
            account_id: account_id.clone(),
            model_version: "test-v1".to_string(),
            vector_ciphertext: "c".to_string(),
            associated_data: String::new(),
            created_at: "2026-01-01T00:00:00Z".to_string(),
            updated_at: "2026-01-01T00:00:00Z".to_string(),
        },
    )
    .await
    .unwrap();

    let out = call_simple_tool(&ctx, &bearer, "vault_info").await;
    assert_eq!(
        out["embedding_status"], "current",
        "an indexed vector with nothing queued is current"
    );

    // A queued job outranks it: the vault is still catching up.
    mondview_db::embedding_jobs::insert(
        &ctx.pool,
        &account_id,
        &note_id,
        "job-1",
        "2026-01-01T00:00:00Z",
    )
    .await
    .unwrap();
    let out = call_simple_tool(&ctx, &bearer, "vault_info").await;
    assert_eq!(out["embedding_status"], "catching_up");
}

#[tokio::test]
async fn vault_get_types_lists_the_builtins() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let key = [0x13u8; 32];
    let bearer = ctx.create_pairing(&account_id, &session, &key).await;
    let out = call_simple_tool(&ctx, &bearer, "vault_get_types").await;
    let types = out["types"].as_array().unwrap();
    let ids: Vec<&str> = types
        .iter()
        .map(|t| t["type_id"].as_str().unwrap())
        .collect();
    for builtin in ["capture", "decision", "project", "reference"] {
        assert!(ids.contains(&builtin), "missing builtin {builtin}");
    }
    // Built-ins are flagged, and each carries its field shape.
    let decision = types.iter().find(|t| t["type_id"] == "decision").unwrap();
    assert_eq!(decision["is_builtin"], true);
    assert!(!decision["fields"].as_array().unwrap().is_empty());
}

/// Call a tool with arguments and return its raw result block ({content, isError}).
async fn call_tool(
    ctx: &TestCtx,
    bearer: &str,
    tool: &str,
    args: serde_json::Value,
) -> serde_json::Value {
    let (status, body) = ctx
        .send_mcp(
            jrpc(8, "tools/call", json!({"name": tool, "arguments": args})),
            Some(bearer),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{tool} should return 200");
    body["result"].clone()
}

/// Parse a successful tool result's JSON content payload.
fn tool_json(result: &serde_json::Value) -> serde_json::Value {
    serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap()
}

#[tokio::test]
async fn vault_search_finds_by_path_and_errors_on_empty() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let key = [0x21u8; 32];
    let bearer = ctx.create_pairing(&account_id, &session, &key).await;
    ctx.insert_meta_note(&account_id, "capture", Some("specs/auth-design"), "{}")
        .await;
    share_folder(&ctx.pool, &account_id, "specs").await;

    let out = tool_json(&call_tool(&ctx, &bearer, "vault_search", json!({"query": "auth"})).await);
    assert_eq!(out["total_matched"], 1);
    assert_eq!(out["search_mode_used"], "literal");
    assert_eq!(out["results"][0]["title"], "auth-design");

    // Empty query is a clean, named tool-level error (not a crash, not a protocol error).
    let err = call_tool(&ctx, &bearer, "vault_search", json!({"query": "  "})).await;
    assert_eq!(err["isError"], true);
    assert_eq!(tool_json(&err)["error_code"], "search_query_empty");
}

/// The type filter has to constrain the query, not the page it returns. Filtering
/// afterwards means `limit` counts rows of *every* type, so an agent asking for
/// 10 decisions gets however many of the top 10 matches happened to be decisions.
///
/// The fixture makes every note's indexed text identical, so rank ties break by
/// insert order and the interleaving is what decides the outcome — no dependence
/// on how bm25 scores.
#[tokio::test]
async fn vault_search_applies_the_type_filter_before_the_limit() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let key = [0x2fu8; 32];
    let bearer = ctx.create_pairing(&account_id, &session, &key).await;

    // 12 of each, alternating, all matching "alpha" identically. Filed under a
    // shared folder because an unfiled note is in no folder and so can never be
    // shared; this test is about the limit, not about the boundary.
    for i in 0..12 {
        ctx.insert_meta_note(
            &account_id,
            "capture",
            Some(&format!("alpha/c{i}")),
            r#"{"topic":"alpha"}"#,
        )
        .await;
        ctx.insert_meta_note(
            &account_id,
            "decision",
            Some(&format!("alpha/d{i}")),
            r#"{"topic":"alpha"}"#,
        )
        .await;
    }
    share_folder(&ctx.pool, &account_id, "alpha").await;

    let out = tool_json(
        &call_tool(
            &ctx,
            &bearer,
            "vault_search",
            json!({"query": "alpha", "type": "decision", "limit": 10}),
        )
        .await,
    );

    // 12 decisions match, so a limit of 10 must be filled with 10 decisions.
    assert_eq!(
        out["total_matched"], 10,
        "the limit must apply to the filtered set, not to all types"
    );
    let results = out["results"].as_array().unwrap();
    assert_eq!(results.len(), 10);
}

#[tokio::test]
async fn note_backlinks_finds_referencing_notes() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let key = [0x22u8; 32];
    let bearer = ctx.create_pairing(&account_id, &session, &key).await;
    let project = ctx
        .insert_meta_note(&account_id, "project", Some("work/work"), "{}")
        .await;
    let member = ctx
        .insert_meta_note(
            &account_id,
            "capture",
            Some("work/a"),
            &format!(r#"{{"project":"{project}"}}"#),
        )
        .await;

    share_folder(&ctx.pool, &account_id, "work").await;

    let out =
        tool_json(&call_tool(&ctx, &bearer, "note_backlinks", json!({"note_id": project})).await);
    let ids: Vec<&str> = out["backlinks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|b| b["note_id"].as_str().unwrap())
        .collect();
    assert!(ids.contains(&member.as_str()));
}

#[tokio::test]
async fn note_related_includes_links_and_backlinks() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let key = [0x23u8; 32];
    let bearer = ctx.create_pairing(&account_id, &session, &key).await;
    // b exists first so target can link out to it; a links in to target.
    let b = ctx
        .insert_meta_note(&account_id, "reference", Some("r/b"), "{}")
        .await;
    let target = ctx
        .insert_meta_note(
            &account_id,
            "reference",
            Some("r/target"),
            &format!(r#"{{"related":["{b}"]}}"#),
        )
        .await;
    let a = ctx
        .insert_meta_note(
            &account_id,
            "capture",
            Some("r/a"),
            &format!(r#"{{"related":["{target}"]}}"#),
        )
        .await;

    share_folder(&ctx.pool, &account_id, "r").await;

    let out =
        tool_json(&call_tool(&ctx, &bearer, "note_related", json!({"note_id": target})).await);
    let related = out["related"].as_array().unwrap();
    let has = |id: &str, rel: &str| {
        related
            .iter()
            .any(|r| r["note_id"] == id && r["relation"] == rel)
    };
    assert!(has(&b, "links"), "target should link out to b");
    assert!(has(&a, "backlinks"), "a should be a backlink of target");
}

#[tokio::test]
async fn note_backlinks_requires_note_id() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let key = [0x24u8; 32];
    let bearer = ctx.create_pairing(&account_id, &session, &key).await;
    let (status, body) = ctx
        .send_mcp(
            jrpc(
                9,
                "tools/call",
                json!({"name": "note_backlinks", "arguments": {}}),
            ),
            Some(&bearer),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["error"]["code"], -32602);
}

#[tokio::test]
async fn list_notes_composed_filter_narrows_by_type_status_tags() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let key = [0x25u8; 32];
    let bearer = ctx.create_pairing(&account_id, &session, &key).await;
    let d1 = ctx
        .insert_meta_note(
            &account_id,
            "decision",
            Some("d/1"),
            r#"{"status":"accepted","tags":["mcp"]}"#,
        )
        .await;
    ctx.insert_meta_note(
        &account_id,
        "decision",
        Some("d/2"),
        r#"{"status":"proposed"}"#,
    )
    .await;
    ctx.insert_meta_note(&account_id, "capture", Some("c/1"), r#"{"tags":["mcp"]}"#)
        .await;
    share_folder(&ctx.pool, &account_id, "d").await;
    share_folder(&ctx.pool, &account_id, "c").await;

    // type AND status → only the accepted decision.
    let narrow = tool_json(
        &call_tool(
            &ctx,
            &bearer,
            "list_notes",
            json!({"type": "decision", "status": "accepted"}),
        )
        .await,
    );
    let narrow = narrow["notes"].as_array().unwrap();
    assert_eq!(narrow.len(), 1);
    assert_eq!(narrow[0]["note_id"], d1);

    // tag any-of → the decision and the capture both carry "mcp".
    let tagged = tool_json(&call_tool(&ctx, &bearer, "list_notes", json!({"tags": ["mcp"]})).await);
    assert_eq!(tagged["notes"].as_array().unwrap().len(), 2);
}

// ─── tools/call → list_notes ─────────────────────────────────────────────────

#[tokio::test]
async fn list_notes_empty_account() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let content_key = [0x01u8; 32];
    let mcp_bearer = ctx
        .create_pairing(&account_id, &session, &content_key)
        .await;

    let (status, body) = ctx
        .send_mcp(
            jrpc(
                6,
                "tools/call",
                json!({"name": "list_notes", "arguments": {}}),
            ),
            Some(&mcp_bearer),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(body["error"].is_null());
    assert_eq!(body["result"]["isError"], false);
    // Content is a JSON object serialized as text: the notes plus the count of
    // what the sharing rules held back.
    let text = body["result"]["content"][0]["text"].as_str().unwrap();
    let payload: Value = serde_json::from_str(text).unwrap();
    assert!(payload["notes"].as_array().unwrap().is_empty());
    assert_eq!(payload["withheld_unshared"], 0);
}

#[tokio::test]
async fn list_notes_returns_inserted_note() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let content_key = [0x02u8; 32];
    let mcp_bearer = ctx
        .create_pairing(&account_id, &session, &content_key)
        .await;
    let (note_id, _) = ctx
        .insert_encrypted_note(&account_id, &content_key, "# Hello\nworld")
        .await;

    let (_, body) = ctx
        .send_mcp(
            jrpc(
                7,
                "tools/call",
                json!({"name": "list_notes", "arguments": {}}),
            ),
            Some(&mcp_bearer),
        )
        .await;
    let text = body["result"]["content"][0]["text"].as_str().unwrap();
    let payload: Value = serde_json::from_str(text).unwrap();
    let arr = payload["notes"].as_array().unwrap();
    assert_eq!(arr.len(), 1);
    assert_eq!(arr[0]["note_id"], note_id);
}

// ─── tools/call → read_note ──────────────────────────────────────────────────

#[tokio::test]
async fn read_note_missing_note_id_returns_invalid_params() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let content_key = [0x03u8; 32];
    let mcp_bearer = ctx
        .create_pairing(&account_id, &session, &content_key)
        .await;

    let (status, body) = ctx
        .send_mcp(
            jrpc(
                8,
                "tools/call",
                json!({"name": "read_note", "arguments": {}}),
            ),
            Some(&mcp_bearer),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    // Missing required arg returns JSON-RPC -32602, not an isError content block.
    assert_eq!(body["error"]["code"], -32602);
}

#[tokio::test]
async fn read_note_decrypts_content() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let content_key = [0xAAu8; 32];
    let mcp_bearer = ctx
        .create_pairing(&account_id, &session, &content_key)
        .await;

    let expected = "# My Note\nSome content here.";
    let (note_id, _snapshot_id) = ctx
        .insert_encrypted_note(&account_id, &content_key, expected)
        .await;

    let (status, body) = ctx
        .send_mcp(
            jrpc(
                9,
                "tools/call",
                json!({"name": "read_note", "arguments": {"note_id": note_id}}),
            ),
            Some(&mcp_bearer),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(body["error"].is_null());
    assert_eq!(body["result"]["isError"], false);
    let text = body["result"]["content"][0]["text"].as_str().unwrap();
    assert_eq!(text, expected);
    assert_eq!(body["result"]["note_id"], note_id);
}

#[tokio::test]
async fn read_note_wrong_account_returns_not_found_error() {
    let ctx = TestCtx::new().await;
    let (account_a, session_a) = ctx.signup().await;
    let (account_b, session_b) = ctx.signup().await;

    let ck_a = [0x10u8; 32];
    let ck_b = [0x20u8; 32];
    let bearer_b = ctx.create_pairing(&account_b, &session_b, &ck_b).await;
    let (note_id, _) = ctx.insert_encrypted_note(&account_a, &ck_a, "secret").await;
    let _ = session_a;

    let (_, body) = ctx
        .send_mcp(
            jrpc(
                10,
                "tools/call",
                json!({"name": "read_note", "arguments": {"note_id": note_id}}),
            ),
            Some(&bearer_b),
        )
        .await;
    // Ownership check: the note resolves to "not found" for account B, surfaced as
    // a named tool error (isError content), not a leak that it exists elsewhere.
    assert_eq!(body["result"]["isError"], true);
    let payload: serde_json::Value =
        serde_json::from_str(body["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(payload["error_code"], "note_not_found");
}

// ─── tools/call → propose_note ───────────────────────────────────────────────

#[tokio::test]
async fn propose_note_creates_row() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let content_key = [0x0Bu8; 32];
    let mcp_bearer = ctx
        .create_pairing(&account_id, &session, &content_key)
        .await;

    let (status, body) = ctx
        .send_mcp(
            jrpc(
                11,
                "tools/call",
                json!({
                    "name": "propose_note",
                    "arguments": {
                        "body": "a proposed note body"
                    }
                }),
            ),
            Some(&mcp_bearer),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(body["error"].is_null());
    assert_eq!(body["result"]["isError"], false);

    let proposal_id = body["result"]["proposal_id"].as_str().unwrap();
    assert!(proposal_id.starts_with("prop_"));

    // Verify the proposal exists, is pending (untrusted folder), and that the
    // server sealed the PLAINTEXT we sent under the proposal AD — i.e. the
    // stored body_ciphertext decrypts back to the original under the content
    // key, which is what the review UI relies on.
    let row = mondview_db::proposals::get_by_id(&ctx.pool, proposal_id, &account_id)
        .await
        .unwrap()
        .expect("proposal should exist");
    assert_eq!(row.status, ProposalStatus::Pending);
    assert!(!row.auto_accepted);
    let ad = mondview_core::ad_for_proposal(proposal_id, &row.pairing_id);
    let plaintext = mondview_core::decrypt_envelope(&row.body_ciphertext, &content_key, &ad)
        .expect("stored proposal body should decrypt under the proposal AD");
    assert_eq!(plaintext, b"a proposed note body");
}

#[tokio::test]
async fn propose_note_stores_provenance() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let content_key = [0x0Cu8; 32];
    let mcp_bearer = ctx
        .create_pairing(&account_id, &session, &content_key)
        .await;

    let (status, body) = ctx
        .send_mcp(
            jrpc(
                12,
                "tools/call",
                json!({
                    "name": "propose_note",
                    "arguments": {
                        "body": "x",
                        "summary": "add a capture",
                        "provenance": {
                            "model": "claude-opus-4-8",
                            "prompt_hint": "user asked to log it",
                            "session_id": "run-7f3a"
                        }
                    }
                }),
            ),
            Some(&mcp_bearer),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let proposal_id = body["result"]["proposal_id"].as_str().unwrap();
    let row = mondview_db::proposals::get_by_id(&ctx.pool, proposal_id, &account_id)
        .await
        .unwrap()
        .expect("proposal should exist");
    assert_eq!(row.model.as_deref(), Some("claude-opus-4-8"));
    assert_eq!(row.prompt_hint.as_deref(), Some("user asked to log it"));
    assert_eq!(row.summary.as_deref(), Some("add a capture"));
    assert_eq!(row.session_id.as_deref(), Some("run-7f3a"));
}

/// A proposal carrying no `session_id` behaves exactly as before: the column is
/// NULL rather than an empty string or a server-synthesised id.
#[tokio::test]
async fn propose_note_without_session_id_leaves_it_null() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let content_key = [0x0Du8; 32];
    let mcp_bearer = ctx
        .create_pairing(&account_id, &session, &content_key)
        .await;

    let (status, body) = ctx
        .send_mcp(
            jrpc(
                13,
                "tools/call",
                json!({
                    "name": "propose_note",
                    "arguments": {
                        "body": "x",
                        "provenance": {"model": "claude-opus-4-8"}
                    }
                }),
            ),
            Some(&mcp_bearer),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let proposal_id = body["result"]["proposal_id"].as_str().unwrap();
    let row = mondview_db::proposals::get_by_id(&ctx.pool, proposal_id, &account_id)
        .await
        .unwrap()
        .expect("proposal should exist");
    assert_eq!(row.model.as_deref(), Some("claude-opus-4-8"));
    assert!(row.session_id.is_none());
}

/// `session_id` is bounded server-side. Truncation is deterministic, so two
/// calls in one run still land on the same id and continue to group together.
#[tokio::test]
async fn propose_note_bounds_an_oversized_session_id() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let content_key = [0x0Eu8; 32];
    let mcp_bearer = ctx
        .create_pairing(&account_id, &session, &content_key)
        .await;

    let long_id = "s".repeat(400);
    let mut stored = Vec::new();
    for id in [14, 15] {
        let (status, body) = ctx
            .send_mcp(
                jrpc(
                    id,
                    "tools/call",
                    json!({
                        "name": "propose_note",
                        "arguments": {
                            "body": "x",
                            "provenance": {"session_id": long_id}
                        }
                    }),
                ),
                Some(&mcp_bearer),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        let proposal_id = body["result"]["proposal_id"].as_str().unwrap();
        let row = mondview_db::proposals::get_by_id(&ctx.pool, proposal_id, &account_id)
            .await
            .unwrap()
            .expect("proposal should exist");
        stored.push(row.session_id.expect("session_id should be stored"));
    }

    assert_eq!(stored[0].chars().count(), 128);
    // Same input truncates to the same value, so grouping by session survives.
    assert_eq!(stored[0], stored[1]);
}

/// The propose-* tools advertise `session_id` so agents can discover it. The
/// base `propose_note` advertises the whole provenance object too.
#[tokio::test]
async fn propose_tools_advertise_session_id_provenance() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let content_key = [0x0Fu8; 32];
    let mcp_bearer = ctx
        .create_pairing(&account_id, &session, &content_key)
        .await;

    let (status, body) = ctx
        .send_mcp(jrpc(16, "tools/list", json!({})), Some(&mcp_bearer))
        .await;
    assert_eq!(status, StatusCode::OK);
    let tools = body["result"]["tools"].as_array().unwrap();

    for name in [
        "propose_note",
        "propose_note_create",
        "propose_note_edit",
        "propose_note_append",
    ] {
        let tool = tools
            .iter()
            .find(|t| t["name"] == name)
            .unwrap_or_else(|| panic!("{name} should be advertised"));
        let provenance = &tool["inputSchema"]["properties"]["provenance"];
        assert!(
            provenance["properties"]["session_id"].is_object(),
            "{name} should advertise provenance.session_id"
        );
    }
}

#[tokio::test]
async fn propose_note_create_makes_a_new_note_proposal() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let key = [0x31u8; 32];
    let bearer = ctx.create_pairing(&account_id, &session, &key).await;
    let out = call_tool(
        &ctx,
        &bearer,
        "propose_note_create",
        json!({"body": "new note", "type": "capture"}),
    )
    .await;
    let proposal_id = out["proposal_id"].as_str().unwrap();
    let row = mondview_db::proposals::get_by_id(&ctx.pool, proposal_id, &account_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(row.target_note_id, None); // a create has no target
    assert_eq!(row.note_type.as_deref(), Some("capture"));
}

#[tokio::test]
async fn propose_note_edit_targets_the_note() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let key = [0x32u8; 32];
    let bearer = ctx.create_pairing(&account_id, &session, &key).await;
    let (note_id, _) = ctx.insert_encrypted_note(&account_id, &key, "old").await;

    let out = call_tool(
        &ctx,
        &bearer,
        "propose_note_edit",
        json!({"note_id": note_id, "body": "new body"}),
    )
    .await;
    let proposal_id = out["proposal_id"].as_str().unwrap();
    let row = mondview_db::proposals::get_by_id(&ctx.pool, proposal_id, &account_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(row.target_note_id.as_deref(), Some(note_id.as_str()));
}

#[tokio::test]
async fn propose_note_append_concatenates_onto_the_body() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let key = [0x33u8; 32];
    let bearer = ctx.create_pairing(&account_id, &session, &key).await;
    let (note_id, _) = ctx
        .insert_encrypted_note(&account_id, &key, "first line")
        .await;
    // Put it in a trusted folder so the append auto-accepts and we can read it back.
    mondview_db::notes::force_update_metadata(
        &ctx.pool,
        &note_id,
        &account_id,
        "2026-01-02T00:00:00Z",
        &mondview_db::notes::MetadataPatch {
            path: Some(Some("work/notes")),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    trust_folder(&ctx.pool, &account_id, "work/notes").await;

    let out = call_tool(
        &ctx,
        &bearer,
        "propose_note_append",
        json!({"note_id": note_id, "content": "second line"}),
    )
    .await;
    assert_eq!(out["auto_accepted"], true);

    // Read it back: the body is the original plus the appended content.
    let read = call_tool(&ctx, &bearer, "read_note", json!({"note_id": note_id})).await;
    assert_eq!(read["content"][0]["text"], "first line\n\nsecond line");
}

#[tokio::test]
async fn propose_note_edit_detects_head_op_mismatch() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let key = [0x34u8; 32];
    let bearer = ctx.create_pairing(&account_id, &session, &key).await;
    let (note_id, _) = ctx.insert_encrypted_note(&account_id, &key, "v1").await;

    // read_note advertises a head_op_id the agent should echo back.
    let read = call_tool(&ctx, &bearer, "read_note", json!({"note_id": note_id})).await;
    let head = read["head_op_id"].as_str().unwrap().to_string();
    assert!(!head.is_empty());

    // A matching head_op_id proposes cleanly.
    let ok = call_tool(
        &ctx,
        &bearer,
        "propose_note_edit",
        json!({"note_id": note_id, "body": "v2", "head_op_id": head}),
    )
    .await;
    assert!(ok["proposal_id"].is_string());

    // A stale head_op_id is refused with head_op_mismatch, and no proposal is made.
    let before = mondview_db::proposals::list_for_account(&ctx.pool, &account_id, None)
        .await
        .unwrap()
        .len();
    let mismatch = call_tool(
        &ctx,
        &bearer,
        "propose_note_edit",
        json!({"note_id": note_id, "body": "v3", "head_op_id": "stale-op-id"}),
    )
    .await;
    assert_eq!(mismatch["isError"], true);
    assert_eq!(tool_json(&mismatch)["error_code"], "head_op_mismatch");
    let after = mondview_db::proposals::list_for_account(&ctx.pool, &account_id, None)
        .await
        .unwrap()
        .len();
    assert_eq!(before, after, "a mismatch must not create a proposal");
}

#[tokio::test]
async fn pairing_rate_limit_is_configurable_and_enforced() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let key = [0x35u8; 32];
    let bearer = ctx.create_pairing(&account_id, &session, &key).await;
    // The bearer is `<pairing_id>.<secret>`; the id is the part before the dot.
    let pairing_id = bearer.split('.').next().unwrap();

    // Tighten the per-minute ceiling to 2 via the PATCH route (session-authed).
    let (status, updated) = ctx
        .send_http(
            Method::PATCH,
            &format!("/api/v1/mcp/pairings/{pairing_id}"),
            json!({"rate_limit_per_minute": 2, "auto_accept_hourly_cap": 5}),
            &session,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(updated["rate_limit_per_minute"], 2);

    // Two tool calls pass; the third trips the limit (JSON-RPC -32002).
    for _ in 0..2 {
        let out = call_simple_tool(&ctx, &bearer, "account_status").await;
        assert_eq!(out["status"], "active");
    }
    let (_, body) = ctx
        .send_mcp(
            jrpc(
                99,
                "tools/call",
                json!({"name": "account_status", "arguments": {}}),
            ),
            Some(&bearer),
        )
        .await;
    assert_eq!(body["error"]["code"], -32002);
    // The error carries a structured retry hint so the agent can back off.
    assert_eq!(body["error"]["data"]["scope"], "minute");
    assert_eq!(body["error"]["data"]["retry_after_seconds"], 60);
}

#[tokio::test]
async fn pairing_rate_limit_rejects_out_of_bounds() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let key = [0x36u8; 32];
    let bearer = ctx.create_pairing(&account_id, &session, &key).await;
    let pairing_id = bearer.split('.').next().unwrap();
    let (status, _) = ctx
        .send_http(
            Method::PATCH,
            &format!("/api/v1/mcp/pairings/{pairing_id}"),
            json!({"rate_limit_per_minute": 9999, "auto_accept_hourly_cap": 5}),
            &session,
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn propose_refuses_on_a_lapsed_account() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let key = [0x37u8; 32];
    let bearer = ctx.create_pairing(&account_id, &session, &key).await;
    mondview_db::accounts::set_status(&ctx.pool, &account_id, mondview_db::AccountStatus::Lapsed)
        .await
        .unwrap();

    let out = call_tool(&ctx, &bearer, "propose_note", json!({"body": "x"})).await;
    assert_eq!(out["isError"], true);
    assert_eq!(tool_json(&out)["error_code"], "account_lapsed");
}

#[tokio::test]
async fn propose_rejects_an_oversized_body() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let key = [0x38u8; 32];
    let bearer = ctx.create_pairing(&account_id, &session, &key).await;
    let big = "a".repeat(1_048_577); // 1 MiB + 1
    let out = call_tool(&ctx, &bearer, "propose_note", json!({"body": big})).await;
    assert_eq!(out["isError"], true);
    assert_eq!(tool_json(&out)["error_code"], "body_too_large");
}

#[tokio::test]
async fn append_rejects_oversized_content_before_decrypt() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let key = [0x3au8; 32];
    let bearer = ctx.create_pairing(&account_id, &session, &key).await;
    let (note_id, _) = ctx.insert_encrypted_note(&account_id, &key, "seed").await;
    let big = "a".repeat(1_048_577); // 1 MiB + 1
    let out = call_tool(
        &ctx,
        &bearer,
        "propose_note_append",
        json!({"note_id": note_id, "content": big}),
    )
    .await;
    assert_eq!(out["isError"], true);
    assert_eq!(tool_json(&out)["error_code"], "body_too_large");
}

#[tokio::test]
async fn list_notes_orders_and_limits() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let key = [0x39u8; 32];
    let bearer = ctx.create_pairing(&account_id, &session, &key).await;
    // Three notes with distinct updated_at so ordering is deterministic.
    for (i, ts) in [
        ("a", "2026-01-01T00:00:00Z"),
        ("b", "2026-02-01T00:00:00Z"),
        ("c", "2026-03-01T00:00:00Z"),
    ]
    .into_iter()
    .enumerate()
    {
        let note = NoteRow {
            note_id: format!("n-{i}"),
            account_id: account_id.clone(),
            note_type: NoteType::capture(),
            path: Some(ts.0.to_string()),
            frontmatter: "{}".into(),
            structure: None,
            created_at: ts.1.to_string(),
            updated_at: ts.1.to_string(),
            deleted_at: None,
            origin_pairing_id: None,
            origin_model: None,
            origin_prompt_hint: None,
            origin_session_id: None,
        };
        mondview_db::notes::insert(&ctx.pool, &note).await.unwrap();
        share_folder(&ctx.pool, &account_id, ts.0).await;
    }

    // updated_at asc, limit 2 → the two oldest, oldest first.
    let out = call_tool(
        &ctx,
        &bearer,
        "list_notes",
        json!({"order_by": "updated_at", "order_direction": "asc", "limit": 2}),
    )
    .await;
    let payload: Value = serde_json::from_str(out["content"][0]["text"].as_str().unwrap()).unwrap();
    let rows = payload["notes"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["note_id"], "n-0");
    assert_eq!(rows[1]["note_id"], "n-1");
}

#[tokio::test]
async fn propose_note_with_target_creates_linked_row() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let content_key = [0x0Cu8; 32];
    let mcp_bearer = ctx
        .create_pairing(&account_id, &session, &content_key)
        .await;
    let (note_id, _) = ctx
        .insert_encrypted_note(&account_id, &content_key, "target note")
        .await;

    let (_, body) = ctx
        .send_mcp(
            jrpc(
                12,
                "tools/call",
                json!({
                    "name": "propose_note",
                    "arguments": {
                        "target_note_id": note_id,
                        "body": "an edit for the target"
                    }
                }),
            ),
            Some(&mcp_bearer),
        )
        .await;
    let proposal_id = body["result"]["proposal_id"].as_str().unwrap();
    let row = mondview_db::proposals::get_by_id(&ctx.pool, proposal_id, &account_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(row.target_note_id.as_deref(), Some(note_id.as_str()));
    assert_eq!(row.status, ProposalStatus::Pending);
}

#[tokio::test]
async fn propose_note_invalid_target_returns_error() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let content_key = [0x0Du8; 32];
    let mcp_bearer = ctx
        .create_pairing(&account_id, &session, &content_key)
        .await;

    let (status, body) = ctx
        .send_mcp(
            jrpc(
                13,
                "tools/call",
                json!({
                    "name": "propose_note",
                    "arguments": {
                        "target_note_id": "note_nonexistent",
                        "body": "body"
                    }
                }),
            ),
            Some(&mcp_bearer),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["error"]["code"], -32602);
}

// ─── trusted-folder auto-accept ────────────────────────────────────────────────

/// Mark a folder trusted by inserting a folder_settings row directly (the
/// HTTP route is covered separately); auto-accept is decided server-side in
/// propose_note.
///
/// Shares the folder with agents at the same time. The two settings are
/// independent in the schema, but an agent can only propose where it can see,
/// so a folder that is trusted and unshared cannot receive a proposal at all
/// and could never auto-accept one.
async fn trust_folder(pool: &DbPool, account_id: &str, folder: &str) {
    mondview_db::folder_settings::upsert(pool, account_id, folder, true, "2026-06-13T00:00:00Z")
        .await
        .unwrap();
    share_folder(pool, account_id, folder).await;
}

/// Share a folder with agents. Tests that expect an agent to read or write
/// anything have to say so: the default is that it sees nothing.
async fn share_folder(pool: &DbPool, account_id: &str, folder: &str) {
    mondview_db::folder_settings::set_agent_readable(
        pool,
        account_id,
        folder,
        Some(true),
        "2026-06-13T00:00:00Z",
    )
    .await
    .unwrap();
}

#[tokio::test]
async fn propose_new_note_in_trusted_folder_auto_accepts() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let content_key = [0x21u8; 32];
    let mcp_bearer = ctx
        .create_pairing(&account_id, &session, &content_key)
        .await;
    trust_folder(&ctx.pool, &account_id, "captures").await;

    let (status, body) = ctx
        .send_mcp(
            jrpc(
                30,
                "tools/call",
                json!({
                    "name": "propose_note",
                    "arguments": {
                        "body": "streamed capture body",
                        "path": "captures/2026-06",
                        "type": "capture",
                        // capture requires `date`; a schema-clean proposal is a
                        // prerequisite for auto-accept (a hard issue falls back
                        // to pending — see the schema-validation gate).
                        "frontmatter": { "date": "2026-06-16" },
                        "provenance": { "model": "claude-opus-4.8", "prompt_hint": "log the sync", "session_id": "run-7f3a" }
                    }
                }),
            ),
            Some(&mcp_bearer),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["result"]["isError"], false);
    assert_eq!(body["result"]["auto_accepted"], true);

    // The proposal is recorded as accepted + auto_accepted (audit trail).
    let proposal_id = body["result"]["proposal_id"].as_str().unwrap();
    let row = mondview_db::proposals::get_by_id(&ctx.pool, proposal_id, &account_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(row.status, ProposalStatus::Accepted);
    assert!(row.auto_accepted);
    assert!(row.resolved_at.is_some());

    // A real note + snapshot was committed at the trusted path, and its body
    // decrypts under the snapshot AD (proves the server re-sealed correctly).
    let notes = mondview_db::notes::list_for_account(&ctx.pool, &account_id, false)
        .await
        .unwrap();
    assert_eq!(notes.len(), 1);
    let note = &notes[0];
    assert_eq!(note.path.as_deref(), Some("captures/2026-06"));
    // The note carries its agent origin as immutable provenance (new notes have
    // no op to hold it). The pairing_id is the prefix of the MCP bearer token.
    let pairing_id = mcp_bearer.split('.').next().unwrap();
    assert_eq!(note.origin_pairing_id.as_deref(), Some(pairing_id));
    assert_eq!(note.origin_model.as_deref(), Some("claude-opus-4.8"));
    assert_eq!(note.origin_prompt_hint.as_deref(), Some("log the sync"));
    assert_eq!(note.origin_session_id.as_deref(), Some("run-7f3a"));
    let snap = mondview_db::snapshots::get_latest_for_note(&ctx.pool, &note.note_id, &account_id)
        .await
        .unwrap()
        .unwrap();
    let ad = mondview_core::ad_for_snapshot(&note.note_id, &snap.snapshot_id);
    let plaintext = mondview_core::decrypt_envelope(&snap.payload, &content_key, &ad).unwrap();
    assert_eq!(plaintext, b"streamed capture body");
}

#[tokio::test]
async fn propose_edit_in_trusted_folder_auto_accepts() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let content_key = [0x22u8; 32];
    let mcp_bearer = ctx
        .create_pairing(&account_id, &session, &content_key)
        .await;

    // Seed a note that lives in a trusted folder.
    let (note_id, _) = ctx
        .insert_encrypted_note(&account_id, &content_key, "original")
        .await;
    mondview_db::notes::force_update_metadata(
        &ctx.pool,
        &note_id,
        &account_id,
        "2026-01-02T00:00:00Z",
        &mondview_db::notes::MetadataPatch {
            path: Some(Some("work/notes")),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    trust_folder(&ctx.pool, &account_id, "work/notes").await;

    let (status, body) = ctx
        .send_mcp(
            jrpc(
                31,
                "tools/call",
                json!({
                    "name": "propose_note",
                    "arguments": {
                        "target_note_id": note_id,
                        "body": "revised body"
                    }
                }),
            ),
            Some(&mcp_bearer),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["result"]["auto_accepted"], true);

    let proposal_id = body["result"]["proposal_id"].as_str().unwrap();
    let row = mondview_db::proposals::get_by_id(&ctx.pool, proposal_id, &account_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(row.status, ProposalStatus::Accepted);
    assert!(row.auto_accepted);

    // A replace_body op was appended whose payload decrypts under the
    // op-under-proposal AD.
    let ops = mondview_db::ops::list_since(&ctx.pool, &note_id, &account_id, "")
        .await
        .unwrap();
    assert_eq!(ops.len(), 1);
    assert_eq!(ops[0].kind, "replace_body");
    let ad = mondview_core::ad_for_op_under_proposal(proposal_id);
    let plaintext =
        mondview_core::decrypt_envelope(&ops[0].payload_ciphertext, &content_key, &ad).unwrap();
    assert_eq!(plaintext, b"revised body");
}

/// Regression: an auto-accepted edit must be visible on the next read. The
/// accept appends a `replace_body` op AND materialises a fresh snapshot, so
/// read_note (which decrypts the latest snapshot) returns the new body — not
/// the stale pre-edit one.
#[tokio::test]
async fn auto_accepted_edit_is_visible_on_read() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let content_key = [0x2au8; 32];
    let mcp_bearer = ctx
        .create_pairing(&account_id, &session, &content_key)
        .await;

    let (note_id, _) = ctx
        .insert_encrypted_note(&account_id, &content_key, "original")
        .await;
    mondview_db::notes::force_update_metadata(
        &ctx.pool,
        &note_id,
        &account_id,
        "2026-01-02T00:00:00Z",
        &mondview_db::notes::MetadataPatch {
            path: Some(Some("work/notes")),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    trust_folder(&ctx.pool, &account_id, "work/notes").await;

    let (status, body) = ctx
        .send_mcp(
            jrpc(
                40,
                "tools/call",
                json!({
                    "name": "propose_note",
                    "arguments": {
                        "target_note_id": note_id,
                        "body": "revised body",
                        "provenance": {"model": "claude-opus-4.8", "prompt_hint": "tighten the intro", "session_id": "run-7f3a"}
                    }
                }),
            ),
            Some(&mcp_bearer),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["result"]["auto_accepted"], true);

    // The accepting op carries the agent provenance as immutable history.
    let ops = mondview_db::ops::list_since(&ctx.pool, &note_id, &account_id, "")
        .await
        .unwrap();
    let op = ops.last().expect("an op was written for the edit");
    let pairing_id = mcp_bearer.split('.').next().unwrap();
    assert_eq!(op.pairing_id.as_deref(), Some(pairing_id));
    assert_eq!(op.model.as_deref(), Some("claude-opus-4.8"));
    assert_eq!(op.prompt_hint.as_deref(), Some("tighten the intro"));
    assert_eq!(op.session_id.as_deref(), Some("run-7f3a"));

    // Read it back: the agent must see its own accepted edit.
    let (status, body) = ctx
        .send_mcp(
            jrpc(
                41,
                "tools/call",
                json!({"name": "read_note", "arguments": {"note_id": note_id}}),
            ),
            Some(&mcp_bearer),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["result"]["content"][0]["text"], "revised body");
}

#[tokio::test]
async fn propose_in_untrusted_folder_stays_pending() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let content_key = [0x23u8; 32];
    let mcp_bearer = ctx
        .create_pairing(&account_id, &session, &content_key)
        .await;
    trust_folder(&ctx.pool, &account_id, "captures").await;
    // Shared but NOT trusted: the combination this test is about. An agent may
    // propose here, and what it proposes lands in the queue rather than being
    // committed.
    share_folder(&ctx.pool, &account_id, "archive").await;

    // Proposed into a DIFFERENT folder → not trusted → pending.
    let (_, body) = ctx
        .send_mcp(
            jrpc(
                32,
                "tools/call",
                json!({
                    "name": "propose_note",
                    "arguments": {
                        "body": "body",
                        "path": "archive/2026"
                    }
                }),
            ),
            Some(&mcp_bearer),
        )
        .await;
    assert!(body["result"]["auto_accepted"].is_null());
    let proposal_id = body["result"]["proposal_id"].as_str().unwrap();
    let row = mondview_db::proposals::get_by_id(&ctx.pool, proposal_id, &account_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(row.status, ProposalStatus::Pending);
    assert!(!row.auto_accepted);
    // No note was committed.
    assert!(
        mondview_db::notes::list_for_account(&ctx.pool, &account_id, false)
            .await
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn unfiled_new_note_is_never_auto_accepted() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let content_key = [0x24u8; 32];
    let mcp_bearer = ctx
        .create_pairing(&account_id, &session, &content_key)
        .await;
    trust_folder(&ctx.pool, &account_id, "captures").await;

    // No path supplied → unfiled → never trusted, even with a trusted folder.
    let (_, body) = ctx
        .send_mcp(
            jrpc(
                33,
                "tools/call",
                json!({
                    "name": "propose_note",
                    "arguments": { "body": "no path" }
                }),
            ),
            Some(&mcp_bearer),
        )
        .await;
    let proposal_id = body["result"]["proposal_id"].as_str().unwrap();
    let row = mondview_db::proposals::get_by_id(&ctx.pool, proposal_id, &account_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(row.status, ProposalStatus::Pending);
}

/* ───────────────── the per-pairing auto-accept budget ─────────────────
 *
 * Characterisation tests, written before the auto-accept gate moves onto
 * `Engine::auto_accept_decision`. The trusted/untrusted/unfiled cases above
 * already cover *whether* the gate opens; nothing covered the **budget** — the
 * hourly cap that bounds how much an agent can commit unreviewed. That is the
 * half the migration actually touches, so it gets pinned down first.
 *
 * The engine's own unit tests cover the decision in isolation (including a
 * foreign pairing, which cannot arise over MCP: `authenticate` derives the
 * account id and the pairing id from the same verified row, so they are
 * consistent by construction). These assert the behaviour end-to-end through
 * the JSON-RPC transport, which is what the swap must not change.
 */

/// Set the pairing's hourly auto-accept cap. Goes through `update_limits`, not
/// `insert` — `insert` does not carry the limit columns from the row it is
/// handed, so a fixture that sets them at insert time silently gets the SQL
/// default instead.
async fn set_auto_accept_cap(pool: &DbPool, pairing_id: &str, account_id: &str, cap: i64) {
    let updated = mondview_db::pairings::update_limits(pool, pairing_id, account_id, 60, cap)
        .await
        .unwrap();
    assert!(updated, "pairing should exist");
}

/// Propose a schema-clean capture into `captures/`, returning the proposal row.
async fn propose_into_trusted(
    ctx: &TestCtx,
    account_id: &str,
    bearer: &str,
    id: u64,
    body_text: &str,
) -> mondview_db::proposals::ProposalRow {
    let (_, body) = ctx
        .send_mcp(
            jrpc(
                id,
                "tools/call",
                json!({
                    "name": "propose_note",
                    "arguments": {
                        "body": body_text,
                        "path": "captures/2026-06",
                        "type": "capture",
                        "frontmatter": { "date": "2026-06-16" }
                    }
                }),
            ),
            Some(bearer),
        )
        .await;
    let proposal_id = body["result"]["proposal_id"].as_str().unwrap();
    mondview_db::proposals::get_by_id(&ctx.pool, proposal_id, account_id)
        .await
        .unwrap()
        .unwrap()
}

#[tokio::test]
async fn a_zero_cap_never_auto_accepts_over_mcp() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let content_key = [0x26u8; 32];
    let mcp_bearer = ctx
        .create_pairing(&account_id, &session, &content_key)
        .await;
    let pairing_id = mcp_bearer.split('.').next().unwrap();
    trust_folder(&ctx.pool, &account_id, "captures").await;

    // Zero is a deliberate setting, not "unset": the folder is trusted and the
    // proposal is schema-clean, and it must still queue for review.
    set_auto_accept_cap(&ctx.pool, pairing_id, &account_id, 0).await;

    let row = propose_into_trusted(&ctx, &account_id, &mcp_bearer, 40, "capped out").await;
    assert_eq!(row.status, ProposalStatus::Pending);
    assert!(!row.auto_accepted);
    assert!(
        mondview_db::notes::list_for_account(&ctx.pool, &account_id, false)
            .await
            .unwrap()
            .is_empty(),
        "nothing may be committed unreviewed under a zero cap"
    );
}

#[tokio::test]
async fn auto_accept_stops_once_the_hourly_cap_is_reached() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let content_key = [0x27u8; 32];
    let mcp_bearer = ctx
        .create_pairing(&account_id, &session, &content_key)
        .await;
    let pairing_id = mcp_bearer.split('.').next().unwrap();
    trust_folder(&ctx.pool, &account_id, "captures").await;
    set_auto_accept_cap(&ctx.pool, pairing_id, &account_id, 1).await;

    // First proposal spends the whole budget.
    let first = propose_into_trusted(&ctx, &account_id, &mcp_bearer, 41, "within budget").await;
    assert_eq!(first.status, ProposalStatus::Accepted);
    assert!(first.auto_accepted);

    // Second is identical in every respect the gate looks at — same pairing,
    // same trusted folder, same clean schema — and falls back to the review
    // queue purely because the budget is spent.
    let second = propose_into_trusted(&ctx, &account_id, &mcp_bearer, 42, "over budget").await;
    assert_eq!(second.status, ProposalStatus::Pending);
    assert!(!second.auto_accepted);

    // Exactly one note reached the vault.
    assert_eq!(
        mondview_db::notes::list_for_account(&ctx.pool, &account_id, false)
            .await
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
async fn undo_auto_accepted_edit_reverses_op_without_window() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let content_key = [0x25u8; 32];
    let mcp_bearer = ctx
        .create_pairing(&account_id, &session, &content_key)
        .await;
    let (note_id, _) = ctx
        .insert_encrypted_note(&account_id, &content_key, "original")
        .await;
    mondview_db::notes::force_update_metadata(
        &ctx.pool,
        &note_id,
        &account_id,
        "2026-01-02T00:00:00Z",
        &mondview_db::notes::MetadataPatch {
            path: Some(Some("work")),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    trust_folder(&ctx.pool, &account_id, "work").await;

    let (_, body) = ctx
        .send_mcp(
            jrpc(
                34,
                "tools/call",
                json!({
                    "name": "propose_note",
                    "arguments": { "target_note_id": note_id, "body": "edited" }
                }),
            ),
            Some(&mcp_bearer),
        )
        .await;
    let proposal_id = body["result"]["proposal_id"].as_str().unwrap().to_string();
    assert_eq!(
        mondview_db::ops::list_since(&ctx.pool, &note_id, &account_id, "")
            .await
            .unwrap()
            .len(),
        1
    );

    // Undo via the HTTP endpoint succeeds despite no live undo window (the
    // auto-accept had no human present, so the ten-second window is waived).
    let (status, undone) = ctx
        .send_http(
            Method::POST,
            &format!("/api/v1/proposals/{proposal_id}/undo"),
            json!({}),
            &session,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(undone["status"], "pending");
    // The replace_body op was reversed.
    assert!(
        mondview_db::ops::list_since(&ctx.pool, &note_id, &account_id, "")
            .await
            .unwrap()
            .is_empty()
    );
    // ...and the materialised snapshot was removed too, so a read reverts to the
    // pre-edit body (not the now-undone "edited").
    let (status, read) = ctx
        .send_mcp(
            jrpc(
                35,
                "tools/call",
                json!({"name": "read_note", "arguments": {"note_id": note_id}}),
            ),
            Some(&mcp_bearer),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(read["result"]["content"][0]["text"], "original");
}

// ─── folder-settings HTTP route ────────────────────────────────────────────────

#[tokio::test]
async fn folder_settings_crud_roundtrip() {
    let ctx = TestCtx::new().await;
    let (_account_id, session) = ctx.signup().await;

    // Empty initially.
    let (status, list) = ctx
        .send_http(Method::GET, "/api/v1/folders/settings", json!({}), &session)
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list.as_array().unwrap().len(), 0);

    // Trusting an unshared folder is refused: auto-accept applies to
    // proposals, and an agent cannot propose into a folder it cannot see.
    let (status, _) = ctx
        .send_http(
            Method::PUT,
            "/api/v1/folders/settings",
            json!({ "folder_path": "captures/inbox", "auto_accept": true }),
            &session,
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Share it, then trust it.
    let (status, shared) = ctx
        .send_http(
            Method::PUT,
            "/api/v1/folders/settings/sharing",
            json!({ "folder_path": "captures/inbox", "agent_readable": true }),
            &session,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(shared["agent_readable"], true);
    assert_eq!(shared["auto_accept"], false, "sharing must not trust");

    let (status, created) = ctx
        .send_http(
            Method::PUT,
            "/api/v1/folders/settings",
            json!({ "folder_path": "captures/inbox", "auto_accept": true }),
            &session,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(created["folder_path"], "captures/inbox");
    assert_eq!(created["auto_accept"], true);
    assert_eq!(
        created["agent_readable"], true,
        "the response reports the row, not just what was sent"
    );

    // Clearing the opinion is not the same as withholding it.
    let (_, cleared) = ctx
        .send_http(
            Method::PUT,
            "/api/v1/folders/settings/sharing",
            json!({ "folder_path": "captures/inbox", "agent_readable": null }),
            &session,
        )
        .await;
    assert!(cleared["agent_readable"].is_null());
    assert_eq!(
        cleared["auto_accept"], true,
        "un-sharing leaves trust alone rather than silently clearing it"
    );

    let (_, list) = ctx
        .send_http(Method::GET, "/api/v1/folders/settings", json!({}), &session)
        .await;
    assert_eq!(list.as_array().unwrap().len(), 1);

    // Invalid path is rejected.
    let (status, _) = ctx
        .send_http(
            Method::PUT,
            "/api/v1/folders/settings",
            json!({ "folder_path": "/leading-slash", "auto_accept": true }),
            &session,
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Delete (the path contains a slash → exercises the wildcard route).
    let (status, _) = ctx
        .send_http(
            Method::DELETE,
            "/api/v1/folders/settings/captures/inbox",
            json!({}),
            &session,
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, list) = ctx
        .send_http(Method::GET, "/api/v1/folders/settings", json!({}), &session)
        .await;
    assert_eq!(list.as_array().unwrap().len(), 0);
}

// ─── auth failure paths ───────────────────────────────────────────────────────

#[tokio::test]
async fn missing_auth_header_returns_32001() {
    let ctx = TestCtx::new().await;
    let (_, body) = ctx.send_mcp(jrpc(14, "tools/list", json!({})), None).await;
    assert_eq!(body["error"]["code"], -32001);
}

#[tokio::test]
async fn bad_bearer_format_returns_32001() {
    let ctx = TestCtx::new().await;
    let (_, body) = ctx
        .send_mcp(
            jrpc(15, "tools/list", json!({})),
            Some("not-a-valid-bearer"),
        )
        .await;
    assert_eq!(body["error"]["code"], -32001);
}

#[tokio::test]
async fn revoked_pairing_returns_32001() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let content_key = [0x0Eu8; 32];
    let mcp_bearer = ctx
        .create_pairing(&account_id, &session, &content_key)
        .await;

    // Revoke the pairing via the REST API.
    let pairing_id = mcp_bearer.split('.').next().unwrap();
    let req = {
        let mut req = Request::builder()
            .method(Method::DELETE)
            .uri(format!("/api/v1/mcp/pairings/{pairing_id}"))
            .header(header::AUTHORIZATION, format!("Bearer {session}"))
            .body(Body::empty())
            .unwrap();
        req.extensions_mut().insert(ConnectInfo(fake_addr()));
        req
    };
    ctx.router.clone().oneshot(req).await.unwrap();

    // MCP call should now fail with 32001.
    let (_, body) = ctx
        .send_mcp(jrpc(16, "tools/list", json!({})), Some(&mcp_bearer))
        .await;
    assert_eq!(body["error"]["code"], -32001);
}

// ─── rate limiting ────────────────────────────────────────────────────────────

#[tokio::test]
async fn rate_limit_enforced_after_60_calls() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let content_key = [0x0Fu8; 32];
    let mcp_bearer = ctx
        .create_pairing(&account_id, &session, &content_key)
        .await;

    // 60 calls within the window should all succeed.
    for i in 0..60 {
        let (_, body) = ctx
            .send_mcp(jrpc(i, "tools/list", json!({})), Some(&mcp_bearer))
            .await;
        assert!(
            body["error"].is_null(),
            "call {i} should succeed, got: {body}"
        );
    }

    // The 61st call should be rate-limited.
    let (_, body) = ctx
        .send_mcp(jrpc(61, "tools/list", json!({})), Some(&mcp_bearer))
        .await;
    assert_eq!(body["error"]["code"], -32002, "expected rate limit error");
}

// ─── agent-readable folders, over the real MCP surface ───────────────────────
//
// The engine has its own tests for the rule itself. These assert the wiring:
// that every tool an agent can actually call goes through the scoped view, and
// that a tool added later cannot quietly bypass it.

/// Withhold a folder from agents, even inside a shared parent.
async fn withhold_folder(pool: &DbPool, account_id: &str, folder: &str) {
    mondview_db::folder_settings::set_agent_readable(
        pool,
        account_id,
        folder,
        Some(false),
        "2026-06-13T00:00:00Z",
    )
    .await
    .unwrap();
}

/// Refusal and absence are different answers, and the difference survives the
/// trip through JSON-RPC. An explicit id proves the caller already knew the note
/// existed, so "no such note" would be a lie about a note that is merely
/// withheld.
#[tokio::test]
async fn reading_a_withheld_note_is_refused_rather_than_reported_missing() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let content_key = [0x71u8; 32];
    let bearer = ctx
        .create_pairing(&account_id, &session, &content_key)
        .await;
    let (note_id, _) = ctx
        .insert_encrypted_note(&account_id, &content_key, "# Secret\nsalaries")
        .await;

    // Readable while its folder is shared, so the refusal below is the rule
    // biting rather than the note being unreadable for some other reason.
    let out = call_tool(&ctx, &bearer, "read_note", json!({"note_id": note_id})).await;
    assert_eq!(out["isError"], false);

    withhold_folder(&ctx.pool, &account_id, "vault").await;

    let out = call_tool(&ctx, &bearer, "read_note", json!({"note_id": note_id})).await;
    assert_eq!(out["isError"], true);
    assert_eq!(
        tool_json(&out)["error_code"],
        "note_not_permitted",
        "a withheld note must not be reported as missing"
    );

    // A note that genuinely does not exist still reads as absent.
    let out = call_tool(
        &ctx,
        &bearer,
        "read_note",
        json!({"note_id": "note_0000000000000"}),
    )
    .await;
    assert_eq!(tool_json(&out)["error_code"], "note_not_found");
}

/// An agent told nothing about what it cannot see will report that the vault has
/// nothing on a subject. The count is the smallest honest answer: it discloses
/// only that an unshared area exists, which the user already knows.
#[tokio::test]
async fn a_listing_says_how_much_it_withheld() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let key = [0x72u8; 32];
    let bearer = ctx.create_pairing(&account_id, &session, &key).await;
    ctx.insert_meta_note(&account_id, "capture", Some("work/open"), "{}")
        .await;
    ctx.insert_meta_note(&account_id, "capture", Some("work/salaries/pay"), "{}")
        .await;
    ctx.insert_meta_note(&account_id, "capture", Some("personal/diary"), "{}")
        .await;
    share_folder(&ctx.pool, &account_id, "work").await;
    withhold_folder(&ctx.pool, &account_id, "work/salaries").await;

    let out = tool_json(&call_tool(&ctx, &bearer, "list_notes", json!({})).await);
    let rows = out["notes"].as_array().unwrap();
    assert_eq!(rows.len(), 1, "only the shared note");
    assert_eq!(rows[0]["path"], "work/open");
    assert_eq!(out["withheld_unshared"], 2);

    // Nothing names the withheld paths.
    let text = serde_json::to_string(&out).unwrap();
    assert!(
        !text.contains("salaries"),
        "a withheld path must not appear"
    );
    assert!(
        !text.contains("personal"),
        "a withheld path must not appear"
    );
}

/// Search must not become the way around the rule.
#[tokio::test]
async fn search_does_not_surface_a_withheld_folder() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let key = [0x73u8; 32];
    let bearer = ctx.create_pairing(&account_id, &session, &key).await;
    ctx.insert_meta_note(&account_id, "capture", Some("work/salaries/bands"), "{}")
        .await;
    share_folder(&ctx.pool, &account_id, "work").await;
    withhold_folder(&ctx.pool, &account_id, "work/salaries").await;

    let out = tool_json(&call_tool(&ctx, &bearer, "vault_search", json!({"query": "bands"})).await);
    assert_eq!(out["total_matched"], 0);
    assert!(!serde_json::to_string(&out).unwrap().contains("salaries"));
}

/// Backlinks must refuse a withheld subject, like related does. Filtering the
/// referrers is not enough: answering confirms the note exists and enumerates
/// which readable notes point at it.
#[tokio::test]
async fn backlinks_refuse_a_withheld_subject() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let key = [0x78u8; 32];
    let bearer = ctx.create_pairing(&account_id, &session, &key).await;

    let hidden = ctx
        .insert_meta_note(&account_id, "project", Some("work/salaries/plan"), "{}")
        .await;
    ctx.insert_meta_note(
        &account_id,
        "capture",
        Some("work/open"),
        &format!(r#"{{"project":"{hidden}"}}"#),
    )
    .await;
    share_folder(&ctx.pool, &account_id, "work").await;
    withhold_folder(&ctx.pool, &account_id, "work/salaries").await;

    let out = call_tool(&ctx, &bearer, "note_backlinks", json!({"note_id": hidden})).await;
    assert_eq!(out["isError"], true);
    assert_eq!(tool_json(&out)["error_code"], "note_not_permitted");

    // The sibling tool has always refused; the two must agree.
    let out = call_tool(&ctx, &bearer, "note_related", json!({"note_id": hidden})).await;
    assert_eq!(out["isError"], true);
}

/// Moving a note across the boundary changes its visibility, in both
/// directions. The rule follows the note, not the note's history.
#[tokio::test]
async fn moving_a_note_across_the_boundary_changes_its_visibility_both_ways() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let content_key = [0x79u8; 32];
    let bearer = ctx
        .create_pairing(&account_id, &session, &content_key)
        .await;

    // `insert_encrypted_note` files under `vault/` and shares it.
    let (note_id, _) = ctx
        .insert_encrypted_note(&account_id, &content_key, "# Moves\naround")
        .await;
    let readable = |body: &Value| body["isError"] == false;

    assert!(
        readable(&call_tool(&ctx, &bearer, "read_note", json!({"note_id": note_id})).await),
        "readable where it starts"
    );

    // Out of the shared folder: unreadable, without touching any rule.
    sqlx::query("UPDATE notes SET path = ? WHERE note_id = ?")
        .bind("personal/moved")
        .bind(&note_id)
        .execute(&ctx.pool)
        .await
        .unwrap();
    let out = call_tool(&ctx, &bearer, "read_note", json!({"note_id": note_id})).await;
    assert_eq!(out["isError"], true);
    assert_eq!(tool_json(&out)["error_code"], "note_not_permitted");

    // And back in again: readable, still without touching any rule.
    sqlx::query("UPDATE notes SET path = ? WHERE note_id = ?")
        .bind("vault/moved-back")
        .bind(&note_id)
        .execute(&ctx.pool)
        .await
        .unwrap();
    assert!(
        readable(&call_tool(&ctx, &bearer, "read_note", json!({"note_id": note_id})).await),
        "readable again once it is back inside"
    );
}

/// Proposing into a folder an agent cannot see would create a note it could
/// never read back, and would write into an area deliberately withheld.
#[tokio::test]
async fn proposing_into_an_unshared_folder_is_refused() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let key = [0x74u8; 32];
    let bearer = ctx.create_pairing(&account_id, &session, &key).await;
    share_folder(&ctx.pool, &account_id, "work").await;

    let out = call_tool(
        &ctx,
        &bearer,
        "propose_note",
        json!({"body": "b", "path": "personal/diary"}),
    )
    .await;
    assert_eq!(out["isError"], true);
    assert_eq!(tool_json(&out)["error_code"], "propose_not_permitted");

    // Into the shared folder it succeeds, so the refusal is the rule and not a
    // broken propose path.
    let out = call_tool(
        &ctx,
        &bearer,
        "propose_note",
        json!({"body": "b", "path": "work/notes"}),
    )
    .await;
    assert_eq!(out["isError"], false);
}

/// A path is checked for shape before it is matched against the sharing rules,
/// so a traversal segment cannot borrow a shared ancestor's permission on its
/// way somewhere else.
#[tokio::test]
async fn a_traversal_segment_cannot_reach_an_unshared_folder() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let key = [0x75u8; 32];
    let bearer = ctx.create_pairing(&account_id, &session, &key).await;
    share_folder(&ctx.pool, &account_id, "work").await;

    let out = call_tool(
        &ctx,
        &bearer,
        "propose_note",
        json!({"body": "b", "path": "work/../personal/diary"}),
    )
    .await;
    assert_eq!(out["isError"], true);
    assert_eq!(
        tool_json(&out)["error_code"],
        "invalid_path",
        "a traversal must be rejected on shape, before any prefix match"
    );
}

/// An unfiled proposal stays possible with nothing shared at all. It is the
/// headline flow — capture a thought from a phone, find it in the queue — and it
/// discloses nothing, because a proposal is not a read.
#[tokio::test]
async fn an_agent_can_still_capture_into_the_queue_with_nothing_shared() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let key = [0x76u8; 32];
    let bearer = ctx.create_pairing(&account_id, &session, &key).await;

    let out = call_tool(&ctx, &bearer, "propose_note", json!({"body": "a thought"})).await;
    assert_eq!(out["isError"], false);
    assert!(out["proposal_id"].is_string());
}

/// The oracle. Unscoped, ref validation reports whether a guessed note id exists,
/// which is a read of the unshared set by another name.
#[tokio::test]
async fn ref_validation_does_not_reveal_notes_the_agent_cannot_see() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let key = [0x77u8; 32];
    let bearer = ctx.create_pairing(&account_id, &session, &key).await;
    let hidden = ctx
        .insert_meta_note(
            &account_id,
            "project",
            Some("personal/secret-project"),
            "{}",
        )
        .await;
    share_folder(&ctx.pool, &account_id, "work").await;

    let out = tool_json(
        &call_tool(
            &ctx,
            &bearer,
            "propose_note",
            json!({
                "type": "decision",
                "body": "b",
                "path": "work/d",
                "frontmatter": {
                    "status": "accepted",
                    "date": "2026-01-01",
                    "project": hidden,
                },
            }),
        )
        .await,
    );
    // The same verdict a wholly invented id would get: the agent learns nothing
    // about whether the note exists.
    assert_eq!(out["schema_status"], "hard");
    assert!(out["issues"]
        .as_array()
        .unwrap()
        .iter()
        .any(|i| i["key"] == "project" && i["kind"] == "unknown_ref"));
}

// ─── pairing expiry and rotation ─────────────────────────────────────────────
//
// A pairing bearer lives in an agent client's config file in plaintext, because
// that is how those clients are configured. While the endpoint was loopback
// only, a leak was bounded by the machine. A relay removes that bound, so the
// credential needs a way to stop working and a way to be replaced.

/// The bearer is refused once its expiry has passed, and the refusal says so.
///
/// Naming the reason is deliberate. Only a caller holding the correct secret
/// reaches that branch, so it discloses nothing, and an agent that can report
/// "this credential expired" sends its user to the one action that fixes it.
#[tokio::test]
async fn an_expired_pairing_is_refused_and_says_why() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let key = [0x81u8; 32];
    let bearer = ctx.create_pairing(&account_id, &session, &key).await;

    // Works before it expires.
    let (_, ok) = ctx
        .send_mcp(jrpc(60, "tools/list", json!({})), Some(&bearer))
        .await;
    assert!(ok["error"].is_null());

    let pairing_id = bearer.split('.').next().unwrap().to_string();
    sqlx::query("UPDATE mcp_pairings SET expires_at = ? WHERE pairing_id = ?")
        .bind("2020-01-01T00:00:00Z")
        .bind(&pairing_id)
        .execute(&ctx.pool)
        .await
        .unwrap();

    let (_, body) = ctx
        .send_mcp(jrpc(61, "tools/list", json!({})), Some(&bearer))
        .await;
    assert_eq!(body["error"]["code"], -32001);
    assert!(
        body["error"]["message"]
            .as_str()
            .unwrap_or_default()
            .contains("expired"),
        "an agent has to be able to tell its user what to do: {}",
        body["error"]["message"]
    );
}

/// An unparseable expiry counts as expired. The column is written only by the
/// engine, so a value that cannot be read is a corrupted row, and the safe
/// reading of "I cannot tell when this stops working" is that it already has.
#[tokio::test]
async fn an_unreadable_expiry_is_treated_as_expired() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let key = [0x82u8; 32];
    let bearer = ctx.create_pairing(&account_id, &session, &key).await;
    let pairing_id = bearer.split('.').next().unwrap().to_string();

    sqlx::query("UPDATE mcp_pairings SET expires_at = ? WHERE pairing_id = ?")
        .bind("not a timestamp")
        .bind(&pairing_id)
        .execute(&ctx.pool)
        .await
        .unwrap();

    let (_, body) = ctx
        .send_mcp(jrpc(62, "tools/list", json!({})), Some(&bearer))
        .await;
    assert_eq!(body["error"]["code"], -32001);
}

/// Rotation, end to end: the old bearer stops working the instant the new one
/// exists, and the pairing itself survives so the agent needs one field changed.
#[tokio::test]
async fn re_minting_replaces_the_bearer_without_disturbing_the_pairing() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let key = [0x83u8; 32];
    let old = ctx.create_pairing(&account_id, &session, &key).await;
    let pairing_id = old.split('.').next().unwrap().to_string();

    let (status, body) = ctx
        .send_http(
            Method::POST,
            &format!("/api/v1/mcp/pairings/{pairing_id}/remint"),
            json!({ "ttl_days": 90 }),
            &session,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let new = body["bearer_token"].as_str().unwrap().to_string();
    assert_ne!(new, old);
    assert_eq!(body["pairing"]["pairing_id"], pairing_id);
    assert!(body["pairing"]["expires_at"].is_string());

    // The old one is dead.
    let (_, refused) = ctx
        .send_mcp(jrpc(63, "tools/list", json!({})), Some(&old))
        .await;
    assert_eq!(refused["error"]["code"], -32001);

    // The new one works, and reaches the same vault: the wrapped key material
    // was not disturbed, so the content key still unwraps.
    let (_, accepted) = ctx
        .send_mcp(jrpc(64, "tools/list", json!({})), Some(&new))
        .await;
    assert!(accepted["error"].is_null(), "{accepted}");
}

/// Re-minting a revoked pairing would resurrect access the user ended.
#[tokio::test]
async fn a_revoked_pairing_cannot_be_re_minted_over_http() {
    let ctx = TestCtx::new().await;
    let (account_id, session) = ctx.signup().await;
    let key = [0x84u8; 32];
    let bearer = ctx.create_pairing(&account_id, &session, &key).await;
    let pairing_id = bearer.split('.').next().unwrap().to_string();

    let (status, _) = ctx
        .send_http(
            Method::DELETE,
            &format!("/api/v1/mcp/pairings/{pairing_id}"),
            json!({}),
            &session,
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    let (status, _) = ctx
        .send_http(
            Method::POST,
            &format!("/api/v1/mcp/pairings/{pairing_id}/remint"),
            json!({}),
            &session,
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

// ─── the desktop loopback: plaintext payloads ─────────────────────────────────
//
// The desktop vault is files on disk; its snapshots hold plaintext bodies and
// sealing happens only on the way to the relay. The SAME MCP router serves that
// world in a different payload mode, and these pin its two halves: reads skip
// the unwrap, and auto-accepted writes persist plaintext rather than sealing
// bytes the desktop would then treat as a body.

async fn seed_plaintext_note(pool: &DbPool, account_id: &str, path: &str, body: &str) -> String {
    let note_id = mondview_core::new_note_id();
    let row = mondview_db::notes::NoteRow {
        note_id: note_id.clone(),
        account_id: account_id.to_string(),
        note_type: NoteType("capture".into()),
        path: Some(path.to_string()),
        frontmatter: "{}".to_string(),
        structure: None,
        created_at: "2026-06-16T00:00:00Z".to_string(),
        updated_at: "2026-06-16T00:00:00Z".to_string(),
        deleted_at: None,
        origin_pairing_id: None,
        origin_model: None,
        origin_prompt_hint: None,
        origin_session_id: None,
    };
    mondview_db::notes::insert(pool, &row).await.unwrap();
    mondview_db::snapshots::insert(
        pool,
        &mondview_db::snapshots::SnapshotRow {
            snapshot_id: mondview_core::new_snapshot_id(),
            note_id: note_id.clone(),
            // Plaintext: the desktop world.
            payload: body.to_string(),
            nonce: String::new(),
            associated_data: String::new(),
            op_count: 0,
            created_at: "2026-06-16T00:00:00Z".to_string(),
        },
    )
    .await
    .unwrap();
    note_id
}

#[tokio::test]
async fn loopback_read_note_serves_a_plaintext_body_without_decrypting() {
    let temp_root_for_loopback = tempfile::tempdir().unwrap();
    let ctx = TestCtx::new_local_with_root(temp_root_for_loopback.path().to_path_buf()).await;
    let (account_id, session) = ctx.signup().await;
    let content_key = [0x21u8; 32];
    let mcp_bearer = ctx
        .create_pairing(&account_id, &session, &content_key)
        .await;
    share_folder(&ctx.pool, &account_id, "captures").await;
    let note_id = seed_plaintext_note(
        &ctx.pool,
        &account_id,
        "captures/plain",
        "a plain desktop body",
    )
    .await;

    let (status, body) = ctx
        .send_mcp(
            jrpc(
                40,
                "tools/call",
                json!({
                    "name": "read_note",
                    "arguments": { "note_id": note_id }
                }),
            ),
            Some(&mcp_bearer),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["result"]["isError"], false);
    let text = body["result"]["content"][0]["text"].as_str().unwrap();
    assert!(
        text.contains("a plain desktop body"),
        "the loopback read must return the plaintext body, got {text}"
    );
}

#[tokio::test]
async fn loopback_auto_accept_persists_plaintext_not_sealed_bytes() {
    let temp_root_for_loopback = tempfile::tempdir().unwrap();
    let ctx = TestCtx::new_local_with_root(temp_root_for_loopback.path().to_path_buf()).await;
    let (account_id, session) = ctx.signup().await;
    let content_key = [0x21u8; 32];
    let mcp_bearer = ctx
        .create_pairing(&account_id, &session, &content_key)
        .await;
    trust_folder(&ctx.pool, &account_id, "captures").await;

    let (status, body) = ctx
        .send_mcp(
            jrpc(
                41,
                "tools/call",
                json!({
                    "name": "propose_note",
                    "arguments": {
                        "body": "a plain desktop capture",
                        "path": "captures/plain-write",
                        "type": "capture",
                        "frontmatter": { "date": "2026-06-16" }
                    }
                }),
            ),
            Some(&mcp_bearer),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["result"]["auto_accepted"], true, "{body}");

    let notes = mondview_db::notes::list_for_account(&ctx.pool, &account_id, false)
        .await
        .unwrap();
    assert_eq!(notes.len(), 1);
    let snap =
        mondview_db::snapshots::get_latest_for_note(&ctx.pool, &notes[0].note_id, &account_id)
            .await
            .unwrap()
            .expect("snapshot committed");
    // The payload IS the body — the desktop reads it as one, writes files from
    // it, and seals it only if a relay ever asks.
    assert_eq!(snap.payload, "a plain desktop capture");

    // And the file exists: an index row with no file is a note the next rescan
    // would tombstone, so a loopback auto-accept writes both.
    let note_path = notes[0].path.as_deref().expect("a filed note");
    let dir = temp_root_for_loopback.path();
    let on_disk = std::fs::read_to_string(dir.join(format!("{note_path}.md"))).unwrap();
    assert!(on_disk.contains("a plain desktop capture"), "{on_disk}");
    assert!(
        on_disk.starts_with("---"),
        "frontmatter with the stamped id: {on_disk}"
    );
    assert!(on_disk.contains(&format!("mondview-id: {}", notes[0].note_id)));
}
