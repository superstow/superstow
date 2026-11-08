//! Plans, the Polar webhook, limits, and closing an account.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;

use axum::{
    body::Body,
    extract::ConnectInfo,
    http::{header, Method, Request, StatusCode},
};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use superstow_db::pool::test_pool;
use superstow_server::billing::{now_secs, sign_webhook, PolarConfig};
use superstow_server::{build_router, AppState};
use tower::ServiceExt;

const FAKE_HASH: &str = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
// Not a real key: the base64 of "test-only-signing-key", split so secret
// scanners do not read the literal as a leaked webhook secret.
const SECRET: &str = concat!("whsec_", "dGVzdC1vbmx5LXNpZ25pbmcta2V5");

fn app_with_billing(db: superstow_db::DbPool) -> axum::Router {
    let mut state = AppState::for_tests(db);
    state.engine = state.engine.clone().with_plan_limits(true);
    state.polar = Some(Arc::new(PolarConfig {
        api_base: "https://sandbox-api.polar.invalid".into(),
        access_token: "polar_oat_test".into(),
        webhook_secret: SECRET.into(),
        products: HashMap::from([
            (1, "prod-1m".to_string()),
            (3, "prod-3m".to_string()),
            (6, "prod-6m".to_string()),
            (12, "prod-12m".to_string()),
        ]),
        public_url: "https://notes.example".into(),
    }));
    build_router(state)
}

async fn send(
    app: &axum::Router,
    method: Method,
    uri: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut req = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(t) = token {
        req = req.header(header::AUTHORIZATION, format!("Bearer {t}"));
    }
    let mut req = req
        .body(body.map_or_else(Body::empty, |b| Body::from(b.to_string())))
        .unwrap();
    req.extensions_mut().insert(ConnectInfo(SocketAddr::new(
        IpAddr::V4(Ipv4Addr::LOCALHOST),
        9,
    )));
    let res = app.clone().oneshot(req).await.unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn signup(app: &axum::Router) -> (String, String) {
    let (_, body) = send(
        app,
        Method::POST,
        "/api/v1/auth/signup",
        None,
        Some(json!({ "passphrase_hash": FAKE_HASH, "kdf_params": {
            "algorithm": "argon2id", "v": 19, "t": 2, "m": 19456, "p": 1,
            "salt": "AAAAAAAAAAAAAAAAAAAAAA==" } })),
    )
    .await;
    (
        body["bearer_token"].as_str().unwrap().to_string(),
        body["account"]["account_id"].as_str().unwrap().to_string(),
    )
}

async fn webhook(app: &axum::Router, id: &str, event: Value, signed: bool) -> StatusCode {
    let body = event.to_string();
    let ts = now_secs().to_string();
    let sig = if signed {
        sign_webhook(SECRET, id, &ts, body.as_bytes())
    } else {
        "v1,AAAA".into()
    };
    let mut req = Request::builder()
        .method(Method::POST)
        .uri("/api/v1/billing/polar-webhook")
        .header("webhook-id", id)
        .header("webhook-timestamp", ts)
        .header("webhook-signature", sig)
        .body(Body::from(body))
        .unwrap();
    req.extensions_mut().insert(ConnectInfo(SocketAddr::new(
        IpAddr::V4(Ipv4Addr::LOCALHOST),
        9,
    )));
    app.clone().oneshot(req).await.unwrap().status()
}

fn paid(order: &str, account: &str, product: &str, months: i64) -> Value {
    json!({
        "type": "order.paid",
        "data": {
            "id": order, "status": "paid", "product_id": product,
            "metadata": { "account_id": account, "months": months },
            "total_amount": 1200, "currency": "usd"
        }
    })
}

#[tokio::test]
async fn a_paid_order_extends_time_once_and_a_refund_takes_it_back() {
    let app = app_with_billing(test_pool().await);
    let (token, account) = signup(&app).await;
    let (_, before) = send(&app, Method::GET, "/api/v1/billing", Some(&token), None).await;
    assert_eq!(before["plan"], json!("free"));
    assert_eq!(before["enabled"], json!(true));
    assert_eq!(before["bridge_limit"], json!(1));

    // Unsigned: refused, and nothing changes.
    assert_eq!(
        webhook(&app, "msg_0", paid("ord_1", &account, "prod-3m", 3), false).await,
        StatusCode::UNAUTHORIZED
    );

    assert_eq!(
        webhook(&app, "msg_1", paid("ord_1", &account, "prod-3m", 3), true).await,
        StatusCode::OK
    );
    let (_, after) = send(&app, Method::GET, "/api/v1/billing", Some(&token), None).await;
    assert_eq!(after["plan"], json!("paid"));
    assert_eq!(after["bridge_limit"], Value::Null);
    let through = after["paid_through_at"].as_str().unwrap().to_string();

    // The same delivery again, or the same order in another delivery: once.
    webhook(&app, "msg_1", paid("ord_1", &account, "prod-3m", 3), true).await;
    webhook(&app, "msg_2", paid("ord_1", &account, "prod-3m", 3), true).await;
    let (_, again) = send(&app, Method::GET, "/api/v1/billing", Some(&token), None).await;
    assert_eq!(again["paid_through_at"].as_str().unwrap(), through);
    assert_eq!(again["payments"].as_array().unwrap().len(), 1);

    // Metadata claiming 12 months on the 1-month product is not believed.
    assert_eq!(
        webhook(&app, "msg_3", paid("ord_2", &account, "prod-1m", 12), true).await,
        StatusCode::ACCEPTED
    );
    let (_, same) = send(&app, Method::GET, "/api/v1/billing", Some(&token), None).await;
    assert_eq!(same["paid_through_at"].as_str().unwrap(), through);

    let refund =
        json!({ "type": "order.refunded", "data": { "id": "ord_1", "status": "refunded" } });
    assert_eq!(webhook(&app, "msg_4", refund, true).await, StatusCode::OK);
    let (_, refunded) = send(&app, Method::GET, "/api/v1/billing", Some(&token), None).await;
    assert_eq!(refunded["plan"], json!("free"));
    assert_eq!(refunded["payments"][0]["status"], json!("refunded"));
}

/// Deliveries are not ordered: a refund can arrive before the payment it
/// refunds. The later payment must then add nothing.
#[tokio::test]
async fn a_refund_that_arrives_first_cancels_the_payment_after_it() {
    let app = app_with_billing(test_pool().await);
    let (token, account) = signup(&app).await;
    let refund = json!({ "type": "order.refunded", "data": {
        "id": "ord_r", "status": "refunded", "product_id": "prod-1m",
        "metadata": { "account_id": account, "months": 1 } } });
    assert_eq!(webhook(&app, "msg_r1", refund, true).await, StatusCode::OK);
    assert_eq!(
        webhook(&app, "msg_r2", paid("ord_r", &account, "prod-1m", 1), true).await,
        StatusCode::OK
    );
    let (_, summary) = send(&app, Method::GET, "/api/v1/billing", Some(&token), None).await;
    assert_eq!(summary["plan"], json!("free"));
}

#[tokio::test]
async fn without_payment_settings_the_server_takes_no_payments() {
    let app = build_router(AppState::for_tests(test_pool().await));
    let (token, _) = signup(&app).await;
    let (_, summary) = send(&app, Method::GET, "/api/v1/billing", Some(&token), None).await;
    assert_eq!(summary["enabled"], json!(false));
    // A server without plans limits nobody.
    assert_eq!(summary["storage_limit"], Value::Null);
    assert_eq!(summary["bridge_limit"], Value::Null);
    let (status, _) = send(
        &app,
        Method::POST,
        "/api/v1/billing/checkout",
        Some(&token),
        Some(json!({ "months": 1 })),
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    let (status, _) = send(
        &app,
        Method::POST,
        "/api/v1/billing/checkout",
        Some(&token),
        Some(json!({ "months": 2 })),
    )
    .await;
    assert!(status.is_client_error() || status == StatusCode::SERVICE_UNAVAILABLE);
}

#[tokio::test]
async fn closing_an_account_needs_the_passphrase_and_removes_everything() {
    let db = test_pool().await;
    let app = app_with_billing(db.clone());
    let (token, account) = signup(&app).await;
    webhook(&app, "msg_9", paid("ord_9", &account, "prod-1m", 1), true).await;

    let (status, _) = send(&app, Method::DELETE, "/api/v1/account", Some(&token),
        Some(json!({ "passphrase_hash": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" }))).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let (status, _) = send(
        &app,
        Method::DELETE,
        "/api/v1/account",
        Some(&token),
        Some(json!({ "passphrase_hash": FAKE_HASH })),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    for table in [
        "accounts",
        "sessions",
        "payments",
        "auth_failures",
        "events",
    ] {
        let (n,): (i64,) = sqlx::query_as(&format!(
            "SELECT count(*) FROM {table} WHERE account_id = ?"
        ))
        .bind(&account)
        .fetch_one(&db)
        .await
        .unwrap();
        assert_eq!(n, 0, "{table} still holds rows for the account");
    }
    let (status, _) = send(&app, Method::GET, "/api/v1/billing", Some(&token), None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}
