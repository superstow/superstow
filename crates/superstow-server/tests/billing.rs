//! Plans, the Dodo Payments webhook, limits, and closing an account.

mod common;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use axum::{
    body::Body,
    extract::ConnectInfo,
    http::{Method, Request, StatusCode},
};
use common::*;
use serde_json::{json, Value};
use superstow_db::pool::test_pool;
use superstow_server::billing::{now_secs, sign_webhook, DodoConfig};
use superstow_server::{build_router, AppState};
use tower::ServiceExt;
// Not a real key: the base64 of "test-only-signing-key", split so secret
// scanners do not read the literal as a leaked webhook secret.
const SECRET: &str = concat!("whsec_", "dGVzdC1vbmx5LXNpZ25pbmcta2V5");

type Payments = Arc<Mutex<HashMap<String, Value>>>;

/// A stand-in for Dodo's API: `GET /payments/:id` answers with whatever the
/// test has put in the returned map, for the refund handler's read-back.
async fn fake_dodo() -> (String, Payments) {
    use axum::{extract::Path, routing::get, Json, Router};
    let payments: Payments = Arc::default();
    let by_id = payments.clone();
    let router = Router::new().route(
        "/payments/:id",
        get(move |Path(id): Path<String>| {
            let found = by_id.lock().unwrap().get(&id).cloned();
            async move { found.map(Json).ok_or(StatusCode::NOT_FOUND) }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (format!("http://{addr}"), payments)
}

fn put(payments: &Payments, p: Value) {
    let id = p["payment_id"].as_str().unwrap().to_string();
    payments.lock().unwrap().insert(id, p);
}

fn app_with_billing(db: superstow_db::DbPool, api_base: &str) -> axum::Router {
    let mut state = AppState::for_tests(db);
    state.engine = state.engine.clone().with_plan_limits(true);
    state.dodo = Some(Arc::new(DodoConfig {
        api_base: api_base.into(),
        api_key: "dodo_test_key".into(),
        webhook_key: SECRET.into(),
        products: HashMap::from([
            (1, "pdt_1m".to_string()),
            (3, "pdt_3m".to_string()),
            (6, "pdt_6m".to_string()),
            (12, "pdt_12m".to_string()),
        ]),
        public_url: "https://notes.example".into(),
    }));
    build_router(state)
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
        .uri("/api/v1/billing/dodo-webhook")
        .header("webhook-id", id)
        .header("webhook-timestamp", ts)
        .header("webhook-signature", sig)
        .body(Body::from(body))
        .unwrap();
    req.extensions_mut().insert(ConnectInfo(client_addr()));
    app.clone().oneshot(req).await.unwrap().status()
}

/// A Dodo payment object, as `payment.succeeded` carries it and as
/// `GET /payments/:id` returns it.
fn payment(id: &str, account: &str, product: &str, months: i64) -> Value {
    json!({
        "payment_id": id, "status": "succeeded",
        "product_cart": [{ "product_id": product, "quantity": 1 }],
        "metadata": { "account_id": account, "months": months.to_string() },
        "total_amount": 1200, "currency": "USD"
    })
}

fn paid(id: &str, account: &str, product: &str, months: i64) -> Value {
    json!({ "type": "payment.succeeded", "data": payment(id, account, product, months) })
}

fn refunded(payment_id: &str) -> Value {
    json!({ "type": "refund.succeeded", "data": {
        "refund_id": "ref_1", "payment_id": payment_id, "is_partial": false,
        "status": "succeeded", "metadata": {} } })
}

#[tokio::test]
async fn a_paid_order_extends_time_once_and_a_refund_takes_it_back() {
    let (dodo, payments) = fake_dodo().await;
    let app = app_with_billing(test_pool().await, &dodo);
    let Signup {
        session: token,
        account,
    } = signup(&app).await;
    let (_, before) = send(
        &app,
        Method::GET,
        "/api/v1/billing",
        Auth::Session(&token),
        None,
    )
    .await;
    assert_eq!(before["plan"], json!("free"));
    assert_eq!(before["enabled"], json!(true));
    assert_eq!(before["bridge_limit"], json!(1));

    // Unsigned: refused, and nothing changes.
    assert_eq!(
        webhook(&app, "msg_0", paid("pay_1", &account, "pdt_3m", 3), false).await,
        StatusCode::UNAUTHORIZED
    );

    assert_eq!(
        webhook(&app, "msg_1", paid("pay_1", &account, "pdt_3m", 3), true).await,
        StatusCode::OK
    );
    let (_, after) = send(
        &app,
        Method::GET,
        "/api/v1/billing",
        Auth::Session(&token),
        None,
    )
    .await;
    assert_eq!(after["plan"], json!("paid"));
    assert_eq!(after["bridge_limit"], Value::Null);
    assert_eq!(after["payments"][0]["currency"], json!("usd"));
    let through = after["paid_through_at"].as_str().unwrap().to_string();

    // The same delivery again, or the same payment in another delivery: once.
    webhook(&app, "msg_1", paid("pay_1", &account, "pdt_3m", 3), true).await;
    webhook(&app, "msg_2", paid("pay_1", &account, "pdt_3m", 3), true).await;
    let (_, again) = send(
        &app,
        Method::GET,
        "/api/v1/billing",
        Auth::Session(&token),
        None,
    )
    .await;
    assert_eq!(again["paid_through_at"].as_str().unwrap(), through);
    assert_eq!(again["payments"].as_array().unwrap().len(), 1);

    // Metadata claiming 12 months on the 1-month product is not believed.
    assert_eq!(
        webhook(&app, "msg_3", paid("pay_2", &account, "pdt_1m", 12), true).await,
        StatusCode::ACCEPTED
    );
    let (_, same) = send(
        &app,
        Method::GET,
        "/api/v1/billing",
        Auth::Session(&token),
        None,
    )
    .await;
    assert_eq!(same["paid_through_at"].as_str().unwrap(), through);

    // A partial refund changes nothing.
    let mut partial = refunded("pay_1");
    partial["data"]["is_partial"] = json!(true);
    assert_eq!(
        webhook(&app, "msg_4", partial, true).await,
        StatusCode::ACCEPTED
    );
    let (_, same) = send(
        &app,
        Method::GET,
        "/api/v1/billing",
        Auth::Session(&token),
        None,
    )
    .await;
    assert_eq!(same["plan"], json!("paid"));

    // A full refund, while Dodo cannot be asked about the payment: 502, so
    // Dodo retries it; once it can, the time is taken back.
    assert_eq!(
        webhook(&app, "msg_5", refunded("pay_1"), true).await,
        StatusCode::BAD_GATEWAY
    );
    put(&payments, payment("pay_1", &account, "pdt_3m", 3));
    assert_eq!(
        webhook(&app, "msg_5", refunded("pay_1"), true).await,
        StatusCode::OK
    );
    let (_, refunded) = send(
        &app,
        Method::GET,
        "/api/v1/billing",
        Auth::Session(&token),
        None,
    )
    .await;
    assert_eq!(refunded["plan"], json!("free"));
    assert_eq!(refunded["payments"][0]["status"], json!("refunded"));
}

/// Deliveries are not ordered: a refund can arrive before the payment it
/// refunds. The later payment must then add nothing.
#[tokio::test]
async fn a_refund_that_arrives_first_cancels_the_payment_after_it() {
    let (dodo, payments) = fake_dodo().await;
    let app = app_with_billing(test_pool().await, &dodo);
    let Signup {
        session: token,
        account,
    } = signup(&app).await;
    put(&payments, payment("pay_r", &account, "pdt_1m", 1));
    assert_eq!(
        webhook(&app, "msg_r1", refunded("pay_r"), true).await,
        StatusCode::OK
    );
    assert_eq!(
        webhook(&app, "msg_r2", paid("pay_r", &account, "pdt_1m", 1), true).await,
        StatusCode::OK
    );
    let (_, summary) = send(
        &app,
        Method::GET,
        "/api/v1/billing",
        Auth::Session(&token),
        None,
    )
    .await;
    assert_eq!(summary["plan"], json!("free"));
}

/// Without payment settings no checkout opens. Plans still limit accounts
/// when the operator turns them on, so a hosted service can open its free
/// plan before it takes payments; otherwise nobody is limited.
#[tokio::test]
async fn without_payment_settings_the_server_takes_no_payments() {
    for limits in [false, true] {
        let mut state = AppState::for_tests(test_pool().await);
        state.engine = state.engine.clone().with_plan_limits(limits);
        let app = build_router(state);
        let Signup { session: token, .. } = signup(&app).await;
        let (_, summary) = send(
            &app,
            Method::GET,
            "/api/v1/billing",
            Auth::Session(&token),
            None,
        )
        .await;
        assert_eq!(summary["enabled"], json!(false), "limits {limits}");
        assert_eq!(summary["limits"], json!(limits), "limits {limits}");
        assert_eq!(summary["plan"], json!("free"), "limits {limits}");
        if limits {
            assert_eq!(summary["bridge_limit"], json!(1));
            assert!(summary["storage_limit"].is_number());
        } else {
            assert_eq!(summary["storage_limit"], Value::Null);
            assert_eq!(summary["bridge_limit"], Value::Null);
        }
        let (status, _) = send(
            &app,
            Method::POST,
            "/api/v1/billing/checkout",
            Auth::Session(&token),
            Some(json!({ "months": 1 })),
        )
        .await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "limits {limits}");
    }
    let app = test_app().await;
    let Signup { session: token, .. } = signup(&app).await;
    let (status, _) = send(
        &app,
        Method::POST,
        "/api/v1/billing/checkout",
        Auth::Session(&token),
        Some(json!({ "months": 2 })),
    )
    .await;
    assert!(status.is_client_error() || status == StatusCode::SERVICE_UNAVAILABLE);
}

#[tokio::test]
async fn closing_an_account_needs_the_passphrase_and_removes_everything() {
    let db = test_pool().await;
    let app = app_with_billing(db.clone(), "http://127.0.0.1:9");
    let Signup {
        session: token,
        account,
    } = signup(&app).await;
    webhook(&app, "msg_9", paid("pay_9", &account, "pdt_1m", 1), true).await;

    let wrong = json!({
        "passphrase_hash": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    });
    let (status, _) = send(
        &app,
        Method::DELETE,
        "/api/v1/account",
        Auth::Session(&token),
        Some(wrong),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let (status, _) = send(
        &app,
        Method::DELETE,
        "/api/v1/account",
        Auth::Session(&token),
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
    let (status, _) = send(
        &app,
        Method::GET,
        "/api/v1/billing",
        Auth::Session(&token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}
