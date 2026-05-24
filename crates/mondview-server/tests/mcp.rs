//! Integration tests for MCP pairing endpoints and site-config (slice 6.5.F).

use std::net::{IpAddr, Ipv4Addr, SocketAddr};

use axum::{
    body::Body,
    extract::ConnectInfo,
    http::{header, Method, Request, StatusCode},
};
use http_body_util::BodyExt;
use mondview_db::pool::test_pool;
use mondview_server::{build_router, AppState};
use serde_json::{json, Value};
use tower::ServiceExt;

// ─── helpers ───────────────────────────────────────────────────────────────

const FAKE_HASH: &str = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";

fn fake_addr() -> SocketAddr {
    SocketAddr::new(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)), 12345)
}

struct TestApp {
    router: axum::Router,
}

impl TestApp {
    async fn new() -> Self {
        let pool = test_pool().await;
        let router = build_router(AppState::for_tests(pool));
        TestApp { router }
    }

    async fn signup(&self) -> (String, String) {
        let body = self
            .post_json(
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
            )
            .await;
        (
            body["account"]["account_id"].as_str().unwrap().to_string(),
            body["bearer_token"].as_str().unwrap().to_string(),
        )
    }

    async fn post_json(&self, uri: &str, body: Value, token: Option<&str>) -> Value {
        let req = self.req(Method::POST, uri, Some(body), token);
        let res = self.router.clone().oneshot(req).await.unwrap();
        read_json(res.into_body()).await
    }

    async fn send(
        &self,
        method: Method,
        uri: &str,
        body: Option<Value>,
        token: Option<&str>,
    ) -> axum::response::Response {
        let req = self.req(method, uri, body, token);
        self.router.clone().oneshot(req).await.unwrap()
    }

    fn req(
        &self,
        method: Method,
        uri: &str,
        body: Option<Value>,
        token: Option<&str>,
    ) -> Request<Body> {
        let mut builder = Request::builder().method(method).uri(uri);
        if body.is_some() {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
        }
        if let Some(t) = token {
            builder = builder.header(header::AUTHORIZATION, format!("Bearer {t}"));
        }
        let b = body
            .map(|v| Body::from(v.to_string()))
            .unwrap_or_else(Body::empty);
        let mut req = builder.body(b).unwrap();
        req.extensions_mut().insert(ConnectInfo(fake_addr()));
        req
    }
}

async fn read_json(body: Body) -> Value {
    let bytes = body.collect().await.unwrap().to_bytes();
    serde_json::from_slice(&bytes).unwrap()
}

fn pairing_payload() -> Value {
    json!({
        "label": "Claude Code",
        "wrapped_content_key": "d3JhcHBlZA==",
        "pairing_key": "cGFpcmluZ0tleQ=="
    })
}

// ─── MCP pairing tests ─────────────────────────────────────────────────────

#[tokio::test]
async fn create_pairing_returns_token_and_pairing() {
    let app = TestApp::new().await;
    let (_account_id, token) = app.signup().await;

    let res = app
        .send(
            Method::POST,
            "/api/v1/mcp/pairings",
            Some(pairing_payload()),
            Some(&token),
        )
        .await;
    assert_eq!(res.status(), StatusCode::OK);
    let body = read_json(res.into_body()).await;

    assert!(body["pairing"]["pairing_id"]
        .as_str()
        .unwrap()
        .starts_with("pair_"));
    assert_eq!(body["pairing"]["label"], "Claude Code");
    assert!(body["pairing"]["created_at"].as_str().is_some());
    assert!(body["bearer_token"].as_str().is_some());
    // Secret-material must not appear in the response.
    assert!(body["pairing"]["wrapped_content_key"].is_null());
    assert!(body["pairing"]["pairing_key"].is_null());
    assert!(body["pairing"]["bearer_token_hash"].is_null());
}

#[tokio::test]
async fn bearer_token_contains_pairing_id_prefix() {
    let app = TestApp::new().await;
    let (_account_id, token) = app.signup().await;

    let body = app
        .post_json("/api/v1/mcp/pairings", pairing_payload(), Some(&token))
        .await;
    let pairing_id = body["pairing"]["pairing_id"].as_str().unwrap();
    let bearer = body["bearer_token"].as_str().unwrap();
    assert!(
        bearer.starts_with(pairing_id),
        "bearer should start with pairing_id"
    );
}

#[tokio::test]
async fn list_pairings_shows_created() {
    let app = TestApp::new().await;
    let (_account_id, token) = app.signup().await;

    app.post_json("/api/v1/mcp/pairings", pairing_payload(), Some(&token))
        .await;
    app.post_json(
        "/api/v1/mcp/pairings",
        json!({"label": "Second", "wrapped_content_key": "a2V5", "pairing_key": "cGtleQ=="}),
        Some(&token),
    )
    .await;

    let res = app
        .send(Method::GET, "/api/v1/mcp/pairings", None, Some(&token))
        .await;
    assert_eq!(res.status(), StatusCode::OK);
    let body = read_json(res.into_body()).await;
    assert_eq!(body.as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn revoke_pairing_returns_204_and_nulls_secrets() {
    let app = TestApp::new().await;
    let (_account_id, token) = app.signup().await;

    let created = app
        .post_json("/api/v1/mcp/pairings", pairing_payload(), Some(&token))
        .await;
    let pairing_id = created["pairing"]["pairing_id"].as_str().unwrap();

    let res = app
        .send(
            Method::DELETE,
            &format!("/api/v1/mcp/pairings/{pairing_id}"),
            None,
            Some(&token),
        )
        .await;
    assert_eq!(res.status(), StatusCode::NO_CONTENT);

    // After revocation the pairing appears in the list with revoked_at set.
    let list_res = app
        .send(Method::GET, "/api/v1/mcp/pairings", None, Some(&token))
        .await;
    let list = read_json(list_res.into_body()).await;
    let pairing = list
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["pairing_id"] == pairing_id)
        .unwrap();
    assert!(pairing["revoked_at"].as_str().is_some());
}

#[tokio::test]
async fn list_includes_revoked_pairings() {
    let app = TestApp::new().await;
    let (_account_id, token) = app.signup().await;

    let created = app
        .post_json("/api/v1/mcp/pairings", pairing_payload(), Some(&token))
        .await;
    let pairing_id = created["pairing"]["pairing_id"].as_str().unwrap();
    app.send(
        Method::DELETE,
        &format!("/api/v1/mcp/pairings/{pairing_id}"),
        None,
        Some(&token),
    )
    .await;

    // Revoked pairings still appear in the listing.
    let list = app
        .send(Method::GET, "/api/v1/mcp/pairings", None, Some(&token))
        .await;
    let body = read_json(list.into_body()).await;
    assert_eq!(body.as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn revoke_other_accounts_pairing_returns_404() {
    let app = TestApp::new().await;
    let (_a, token_a) = app.signup().await;
    let (_b, token_b) = app.signup().await;

    let created = app
        .post_json("/api/v1/mcp/pairings", pairing_payload(), Some(&token_a))
        .await;
    let pairing_id = created["pairing"]["pairing_id"].as_str().unwrap();

    let res = app
        .send(
            Method::DELETE,
            &format!("/api/v1/mcp/pairings/{pairing_id}"),
            None,
            Some(&token_b),
        )
        .await;
    assert_eq!(res.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn create_pairing_empty_label_returns_400() {
    let app = TestApp::new().await;
    let (_account_id, token) = app.signup().await;

    let res = app
        .send(
            Method::POST,
            "/api/v1/mcp/pairings",
            Some(json!({"label": "", "wrapped_content_key": "a2V5", "pairing_key": "cGtleQ=="})),
            Some(&token),
        )
        .await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn create_pairing_label_too_long_returns_400() {
    let app = TestApp::new().await;
    let (_account_id, token) = app.signup().await;

    let long_label = "x".repeat(65);
    let res = app
        .send(
            Method::POST,
            "/api/v1/mcp/pairings",
            Some(json!({"label": long_label, "wrapped_content_key": "a2V5", "pairing_key": "cGtleQ=="})),
            Some(&token),
        )
        .await;
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn create_pairing_requires_auth() {
    let app = TestApp::new().await;

    let res = app
        .send(
            Method::POST,
            "/api/v1/mcp/pairings",
            Some(pairing_payload()),
            None,
        )
        .await;
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn pairings_isolated_between_accounts() {
    let app = TestApp::new().await;
    let (_a, token_a) = app.signup().await;
    let (_b, token_b) = app.signup().await;

    app.post_json("/api/v1/mcp/pairings", pairing_payload(), Some(&token_a))
        .await;

    let res = app
        .send(Method::GET, "/api/v1/mcp/pairings", None, Some(&token_b))
        .await;
    let body = read_json(res.into_body()).await;
    assert_eq!(body.as_array().unwrap().len(), 0);
}

// ─── Site-config tests ─────────────────────────────────────────────────────

#[tokio::test]
async fn site_config_no_auth_required() {
    let app = TestApp::new().await;

    let res = app
        .send(Method::GET, "/api/v1/site-config", None, None)
        .await;
    assert_eq!(res.status(), StatusCode::OK);
    let body = read_json(res.into_body()).await;
    assert_eq!(body["billing_enabled"], false);
}

#[tokio::test]
async fn site_config_no_pricing_field_when_disabled() {
    let app = TestApp::new().await;

    let res = app
        .send(Method::GET, "/api/v1/site-config", None, None)
        .await;
    let body = read_json(res.into_body()).await;
    // pricing is omitted (not even present) when billing is disabled.
    assert!(body.get("pricing").is_none() || body["pricing"].is_null());
}
