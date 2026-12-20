//! Integration tests for the auth + sessions slice (6.5.C).
//!
//! Each test builds a fresh in-memory db + router and drives it via
//! `tower::ServiceExt::oneshot`. No TCP socket is opened.

mod common;

use axum::http::{header, Method, StatusCode};
use common::*;
use serde_json::{json, Value};
use superstow_crypto::session_id_for;
use superstow_db::{pool::DbPool, sessions, AccountStatus};
use superstow_server::build_router;
use time::{format_description::well_known::Rfc3339, Duration, OffsetDateTime};
use tower::ServiceExt;

const FAKE_HASH_ALT: &str = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

/* ─────────────────────── signup ─────────────────────── */

#[tokio::test]
async fn signup_happy_path() {
    let app = test_app().await;
    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/auth/signup",
        Auth::None,
        Some(signup_body(FAKE_HASH)),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let account_id = body["account"]["account_id"].as_str().unwrap();
    assert!(account_id.starts_with("ACRN-"));
    assert_eq!(body["account"]["status"], "active");
    assert_eq!(body["session"]["is_current"], true);
    assert!(body["bearer_token"].as_str().unwrap().starts_with("sess_"));
    // The session is named by the token's hash, never by the token itself.
    let token = body["bearer_token"].as_str().unwrap();
    assert_ne!(body["session"]["session_id"], token);
    assert_eq!(body["session"]["session_id"], session_id_for(token));
}

fn signup_body_with_invite(hash: &str, invite: Option<&str>) -> Value {
    let mut body = signup_body(hash);
    if let Some(code) = invite {
        body["invite_code"] = json!(code);
    }
    body
}

async fn invite_only_app(code: &str) -> axum::Router {
    let mut state = test_state().await;
    state.signup_invite_code = Some(code.into());
    build_router(state)
}

#[tokio::test]
async fn an_invite_only_server_refuses_a_signup_without_the_code() {
    let app = invite_only_app("let-me-in").await;
    for invite in [None, Some(""), Some("let-me-i"), Some("let-me-in-please")] {
        let (status, body) = send(
            &app,
            Method::POST,
            "/api/v1/auth/signup",
            Auth::None,
            Some(signup_body_with_invite(FAKE_HASH, invite)),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{invite:?}");
        assert_eq!(body["code"], "invite_required");
    }
}

#[tokio::test]
async fn an_invite_only_server_accepts_the_code() {
    let app = invite_only_app("let-me-in").await;
    let (status, _) = send(
        &app,
        Method::POST,
        "/api/v1/auth/signup",
        Auth::None,
        // Stray whitespace from a pasted code is forgiven.
        Some(signup_body_with_invite(FAKE_HASH, Some(" let-me-in "))),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn an_open_server_ignores_an_invite_code() {
    let app = test_app().await;
    let (status, _) = send(
        &app,
        Method::POST,
        "/api/v1/auth/signup",
        Auth::None,
        Some(signup_body_with_invite(FAKE_HASH, Some("anything"))),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
}

/// Sign up with `body` from `client`, answering the status and `Retry-After`.
async fn signup_from(app: &axum::Router, client: &str, body: Value) -> (StatusCode, Option<u64>) {
    let req = request(Method::POST, "/api/v1/auth/signup", Auth::None, Some(body));
    let res = app
        .clone()
        .oneshot(forwarded_for(req, client))
        .await
        .unwrap();
    let retry_after = res
        .headers()
        .get(header::RETRY_AFTER)
        .map(|v| v.to_str().unwrap().parse().unwrap());
    (res.status(), retry_after)
}

/// Each host has its own budget and an IPv6 /48 a looser one over its hosts:
/// without it one ordinary hosting allocation could make accounts without end.
/// A host over its budget spends none of its neighbours'.
#[tokio::test]
async fn signups_are_capped_per_host_and_per_network() {
    use superstow_server::rate_limit::IpRateLimiter;
    let hour = std::time::Duration::from_secs(3600);
    let mut state = test_state().await;
    state.signup_limiter = std::sync::Arc::new(IpRateLimiter::new(2, hour));
    state.signup_network_limiter = std::sync::Arc::new(IpRateLimiter::new(3, hour));
    let app = build_router(state);
    for (client, allowed, refused) in [
        ("203.0.113.7", 2, 1),
        // Past its own two, its attempts leave the /48's third to a neighbour.
        ("2001:db8:1:1::1", 2, 2),
        ("2001:db8:1:2::1", 1, 1),
        // The next /48 has its own.
        ("2001:db8:2::1", 2, 1),
    ] {
        for _ in 0..allowed {
            let (status, _) = signup_from(&app, client, signup_body(FAKE_HASH)).await;
            assert_eq!(status, StatusCode::OK, "{client}");
        }
        for _ in 0..refused {
            let (status, wait) = signup_from(&app, client, signup_body(FAKE_HASH)).await;
            assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{client}");
            assert!(matches!(wait, Some(1..=3600)), "{wait:?}");
        }
    }
}

/// The ceiling counts accounts made, so one network's refused attempts, of
/// any kind, cannot use it up for everyone else.
#[tokio::test]
async fn signups_stop_at_the_ceiling_and_refused_ones_do_not_count() {
    use superstow_server::rate_limit::{IpRateLimiter, RateLimiter};
    let hour = std::time::Duration::from_secs(3600);
    let mut state = test_state().await;
    state.signup_invite_code = Some("let-me-in".into());
    state.signup_limiter = std::sync::Arc::new(IpRateLimiter::new(2, hour));
    state.signup_ceiling = std::sync::Arc::new(RateLimiter::new(2, hour));
    let app = build_router(state);
    let good = || signup_body_with_invite(FAKE_HASH, Some("let-me-in"));

    for (body, refusal) in [
        (signup_body(FAKE_HASH), StatusCode::FORBIDDEN),
        (
            signup_body_with_invite("short", Some("let-me-in")),
            StatusCode::BAD_REQUEST,
        ),
        (good(), StatusCode::TOO_MANY_REQUESTS),
    ] {
        let (status, _) = signup_from(&app, "203.0.113.7", body).await;
        assert_eq!(status, refusal);
    }

    for client in ["198.51.100.1", "198.51.100.2"] {
        let (status, _) = signup_from(&app, client, good()).await;
        assert_eq!(status, StatusCode::OK, "{client}");
    }
    let (status, wait) = signup_from(&app, "198.51.100.3", good()).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert!(matches!(wait, Some(1..=3600)), "{wait:?}");
}

#[tokio::test]
async fn signup_rejects_short_hash() {
    let app = test_app().await;
    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/auth/signup",
        Auth::None,
        Some(signup_body("abc")),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["code"], "passphrase_too_weak");
}

#[tokio::test]
async fn signup_rejects_non_argon2id() {
    let app = test_app().await;
    let bad = json!({
        "passphrase_hash": FAKE_HASH,
        "kdf_params": {
            "algorithm": "scrypt",
            "v": 19, "t": 2, "m": 19456, "p": 1,
            "salt": "AAA="
        }
    });
    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/auth/signup",
        Auth::None,
        Some(bad),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["code"], "invalid_input");
}

/* ─────────────────────── login-params ─────────────────────── */

#[tokio::test]
async fn login_params_returns_kdf_for_known_account() {
    let app = test_app().await;
    let Signup {
        account: account_id,
        ..
    } = signup(&app).await;

    let (status, body) = send(
        &app,
        Method::GET,
        &format!("/api/v1/auth/login-params?account_id={account_id}"),
        Auth::None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["kdf_params"]["algorithm"], "argon2id");
    assert_eq!(body["kdf_params"]["v"], 19);
}

/// An account number with no account gets the same kind of answer as one
/// with an account, the same each time, so the answer does not say which
/// numbers exist. A malformed number still gets 404: that reveals nothing.
#[tokio::test]
async fn login_params_for_an_unknown_account_look_like_a_real_one() {
    let app = test_app().await;
    let Signup {
        account: account_id,
        ..
    } = signup(&app).await;
    let params = |id: String| {
        let app = app.clone();
        async move {
            let (status, body) = send(
                &app,
                Method::GET,
                &format!("/api/v1/auth/login-params?account_id={id}"),
                Auth::None,
                None,
            )
            .await;
            (status, body)
        }
    };

    let (status, real) = params(account_id).await;
    assert_eq!(status, StatusCode::OK);
    let (status, unknown) = params("ACRN-0000-0000-0000-0000".into()).await;
    assert_eq!(status, StatusCode::OK);
    let (_, again) = params("ACRN-0000-0000-0000-0000".into()).await;
    assert_eq!(unknown, again);
    for field in ["algorithm", "v", "t", "m", "p"] {
        assert_eq!(
            unknown["kdf_params"][field], real["kdf_params"][field],
            "{field}"
        );
    }
    let salt = unknown["kdf_params"]["salt"].as_str().unwrap();
    assert_eq!(
        salt.len(),
        real["kdf_params"]["salt"].as_str().unwrap().len()
    );

    let (status, body) = params("ACRN-NONE-NONE-NONE-NONE".into()).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["code"], "not_found");
}

/* ─────────────────────── login ─────────────────────── */

#[tokio::test]
async fn oversized_account_id_is_refused_and_not_stored() {
    let (app, db) = test_app_and_db().await;
    let (status, _) = sign_in(&app, &"A".repeat(100_000), FAKE_HASH).await;
    assert!(
        matches!(
            status,
            StatusCode::UNAUTHORIZED | StatusCode::PAYLOAD_TOO_LARGE
        ),
        "got {status}"
    );
    let stored: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM auth_failures")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(stored, 0);
}

/// The login route's own body limit, apart from the account-number check: a
/// well-formed login padded with an unknown field is refused for its size
/// alone, before it is parsed.
#[tokio::test]
async fn a_well_formed_login_over_the_body_limit_is_refused() {
    let (app, db) = test_app_and_db().await;
    let body = json!({
        "account_id": "ACRN-0000-0000-0000-0000",
        "passphrase_hash": FAKE_HASH,
        "padding": "x".repeat(5 * 1024),
    });
    let (status, _) = send(
        &app,
        Method::POST,
        "/api/v1/auth/login",
        Auth::None,
        Some(body),
    )
    .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    let stored: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM auth_failures")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(stored, 0);
}

#[tokio::test]
async fn login_with_correct_hash_mints_new_session() {
    let app = test_app().await;
    let Signup {
        account: account_id,
        session: signup_token,
    } = signup(&app).await;

    let (status, body) = sign_in(&app, &account_id, FAKE_HASH).await;
    assert_eq!(status, StatusCode::OK);
    let new_token = body["bearer_token"].as_str().unwrap();
    assert_ne!(new_token, signup_token, "login should mint a fresh session");
    assert_eq!(body["account"]["account_id"], account_id);
}

#[tokio::test]
async fn login_remember_false_yields_a_shorter_session() {
    let app = test_app().await;
    let Signup {
        account: account_id,
        ..
    } = signup(&app).await;

    let long_body =
        json!({"account_id": account_id, "passphrase_hash": FAKE_HASH, "remember": true});
    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/auth/login",
        Auth::None,
        Some(long_body),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let long = body["session"]["expires_at"].as_str().unwrap().to_string();

    let short_body =
        json!({"account_id": account_id, "passphrase_hash": FAKE_HASH, "remember": false});
    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/auth/login",
        Auth::None,
        Some(short_body),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let short = body["session"]["expires_at"].as_str().unwrap().to_string();

    // RFC3339 strings sort chronologically: the unremembered session expires first.
    assert!(
        short < long,
        "remember=false should expire before remember=true ({short} vs {long})"
    );
}

#[tokio::test]
async fn login_with_wrong_hash_returns_401() {
    let app = test_app().await;
    let Signup {
        account: account_id,
        ..
    } = signup(&app).await;

    let (status, body) = sign_in(&app, &account_id, FAKE_HASH_ALT).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body["code"], "not_authenticated");
}

#[tokio::test]
async fn login_with_unknown_account_returns_401() {
    let app = test_app().await;
    let (status, _) = sign_in(&app, "ACRN-NONE-NONE-NONE-NONE", FAKE_HASH).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn five_failed_logins_trigger_rate_limit() {
    let app = test_app().await;
    let Signup {
        account: account_id,
        ..
    } = signup(&app).await;

    // First 5 wrong attempts: 401 each.
    for _ in 0..5 {
        let (status, _) = sign_in(&app, &account_id, FAKE_HASH_ALT).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }
    // 6th attempt: 429 from the rate limiter.
    let (status, body) = sign_in(&app, &account_id, FAKE_HASH_ALT).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(body["code"], "rate_limited");
}

/// Unlocking a signed-in device logs in again with the session cookie. While
/// outsiders keep the account locked, that login still goes through: the
/// route hands the cookie's session to the engine, which gives it its own
/// guess budget.
#[tokio::test]
async fn a_signed_in_device_unlocks_while_the_account_is_locked() {
    let app = test_app().await;
    let Signup {
        account: account_id,
        session: token,
    } = signup(&app).await;
    let login = |hash: &str| json!({"account_id": account_id, "passphrase_hash": hash});
    for _ in 0..6 {
        sign_in(&app, &account_id, FAKE_HASH_ALT).await;
    }
    let (status, _) = sign_in(&app, &account_id, FAKE_HASH).await;
    assert_eq!(
        status,
        StatusCode::TOO_MANY_REQUESTS,
        "the account is locked"
    );

    let (status, _) = send(
        &app,
        Method::POST,
        "/api/v1/auth/login",
        Auth::SessionCookie(&token),
        Some(login(FAKE_HASH)),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
}

/// Spec 58: a device whose session has lapsed, or that signed out, still
/// signs in while someone who knows only the account number keeps the
/// account's budget spent. The device cookie it was given at signup (or any
/// right sign-in) gives its guesses their own budget. A device that never
/// signed in, or a made-up cookie, shares the account's budget.
#[tokio::test]
async fn a_device_that_signed_in_before_signs_in_while_the_account_is_locked() {
    let app = test_app().await;
    let signup = app
        .clone()
        .oneshot(request(
            Method::POST,
            "/api/v1/auth/signup",
            Auth::None,
            Some(signup_body(FAKE_HASH)),
        ))
        .await
        .unwrap();
    let device = device_cookie(&signup).expect("signup gives the device a cookie");
    let set = signup.headers().get_all(header::SET_COOKIE).iter().count();
    assert_eq!(set, 2, "the session cookie is still set too");
    let account_id = read_json(signup.into_body()).await["account"]["account_id"]
        .as_str()
        .unwrap()
        .to_string();
    let login = |hash: &str, cookie: Option<&str>| {
        let body = json!({"account_id": account_id, "passphrase_hash": hash});
        let mut req = request(Method::POST, "/api/v1/auth/login", Auth::None, Some(body));
        if let Some(cookie) = cookie {
            req = with_device_cookie(req, cookie);
        }
        req
    };

    for _ in 0..6 {
        sign_in(&app, &account_id, FAKE_HASH_ALT).await;
    }
    for cookie in [None, Some("dev_MADEUP0000000000000000000000")] {
        let (status, _) = call(&app, login(FAKE_HASH, cookie)).await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{cookie:?}");
    }

    let r = app
        .clone()
        .oneshot(login(FAKE_HASH, Some(&device)))
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    assert_eq!(
        device_cookie(&r),
        None,
        "the device keeps the cookie it has"
    );
}

/// A right sign-in from a device with no cookie gives it one, and a wrong one
/// gives nothing.
#[tokio::test]
async fn a_right_sign_in_gives_a_new_device_its_cookie() {
    let app = test_app().await;
    let Signup {
        account: account_id,
        ..
    } = signup(&app).await;
    let login = |hash: &str| {
        let body = json!({"account_id": account_id, "passphrase_hash": hash});
        request(Method::POST, "/api/v1/auth/login", Auth::None, Some(body))
    };
    let r = app.clone().oneshot(login(FAKE_HASH_ALT)).await.unwrap();
    assert_eq!(r.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(device_cookie(&r), None);
    let r = app.clone().oneshot(login(FAKE_HASH)).await.unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    let cookie = r
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .find(|v| v.starts_with("__Host-superstow_device="))
        .expect("a device cookie")
        .to_string();
    for attribute in [
        "HttpOnly",
        "Secure",
        "SameSite=Strict",
        "Path=/",
        "Max-Age=",
    ] {
        assert!(cookie.contains(attribute), "{cookie}");
    }
}

/// A right sign-in carrying a device cookie the server would not have made
/// gets a new one, never the value it sent.
#[tokio::test]
async fn a_right_sign_in_replaces_a_device_cookie_the_server_did_not_make() {
    let app = test_app().await;
    let Signup {
        account: account_id,
        ..
    } = signup(&app).await;
    for sent in ["dev_MADEUP0000000000000000000000", "hello,world"] {
        let body = json!({"account_id": account_id, "passphrase_hash": FAKE_HASH});
        let req = request(Method::POST, "/api/v1/auth/login", Auth::None, Some(body));
        let r = app
            .clone()
            .oneshot(with_device_cookie(req, sent))
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::OK);
        let given = device_cookie(&r).expect("a new device cookie");
        assert_ne!(given, sent);
        assert!(given.starts_with("dev_") && given.len() == 36, "{given}");
    }
}

/// The full `Set-Cookie` value a response gives the device cookie, if any.
fn device_set_cookie(response: &axum::response::Response) -> Option<String> {
    response
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .find(|v| v.starts_with("__Host-superstow_device="))
        .map(String::from)
}

/// A device that keeps signing in keeps its cookie: once its last renewal is
/// a day old, a right sign-in sets the same cookie again with the full
/// lifetime and the same flags, and the next sign-in that day sets nothing.
#[tokio::test]
async fn a_right_sign_in_renews_a_device_cookie_set_a_day_ago() {
    let (app, db) = test_app_and_db().await;
    let signup = app
        .clone()
        .oneshot(request(
            Method::POST,
            "/api/v1/auth/signup",
            Auth::None,
            Some(signup_body(FAKE_HASH)),
        ))
        .await
        .unwrap();
    let minted = device_set_cookie(&signup).expect("signup gives the device a cookie");
    let device = device_cookie(&signup).unwrap();
    let account_id = read_json(signup.into_body()).await["account"]["account_id"]
        .as_str()
        .unwrap()
        .to_string();
    let login = |hash: &str| {
        let body = json!({"account_id": account_id, "passphrase_hash": hash});
        let req = request(Method::POST, "/api/v1/auth/login", Auth::None, Some(body));
        with_device_cookie(req, &device)
    };
    let age_device = |days: i64| {
        let at = (OffsetDateTime::now_utc() - Duration::days(days))
            .format(&Rfc3339)
            .unwrap();
        let db = db.clone();
        async move {
            sqlx::query("UPDATE known_devices SET last_used_at = ?")
                .bind(at)
                .execute(&db)
                .await
                .unwrap();
        }
    };

    // Set within the day: nothing to renew.
    let r = app.clone().oneshot(login(FAKE_HASH)).await.unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    assert_eq!(device_set_cookie(&r), None, "renewed at most once a day");

    // A wrong passphrase renews nothing, however old the cookie.
    age_device(2).await;
    let r = app.clone().oneshot(login(FAKE_HASH_ALT)).await.unwrap();
    assert_eq!(r.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(device_set_cookie(&r), None);

    // A day old: the same cookie, the full lifetime and the same flags.
    let r = app.clone().oneshot(login(FAKE_HASH)).await.unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    let renewed = device_set_cookie(&r).expect("a day-old cookie is renewed");
    assert_eq!(renewed, minted);
    assert!(
        renewed.ends_with(&format!("; Max-Age={}", 400 * 24 * 60 * 60)),
        "{renewed}"
    );

    // Renewed: the next sign-in that day sets nothing again.
    let r = app.clone().oneshot(login(FAKE_HASH)).await.unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    assert_eq!(device_set_cookie(&r), None);
}

/// Behind the proxy every connection is from loopback, so the per-IP limits
/// must key on the address the proxy forwards, or one person's flood would
/// lock out everyone.
#[tokio::test]
async fn per_ip_limits_key_on_the_forwarded_client_behind_the_proxy() {
    let mut state = test_state().await;
    state.login_params_limiter = std::sync::Arc::new(
        superstow_server::rate_limit::IpRateLimiter::new(2, std::time::Duration::from_secs(60)),
    );
    let app = build_router(state);
    let from = |client: &str| {
        let req = request(
            Method::GET,
            "/api/v1/auth/login-params?account_id=ACRN-NONE-NONE-NONE-NONE",
            Auth::None,
            None,
        );
        forwarded_for(req, client)
    };

    for _ in 0..2 {
        let (status, _) = call(&app, from("203.0.113.7")).await;
        assert_ne!(status, StatusCode::TOO_MANY_REQUESTS);
    }
    let (status, _) = call(&app, from("203.0.113.7")).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);

    // Another client behind the same proxy has its own budget.
    let (status, _) = call(&app, from("198.51.100.4")).await;
    assert_ne!(status, StatusCode::TOO_MANY_REQUESTS);
}

/// Every login with a new account number writes a failure row, so the login
/// limit is what bounds that table. An IPv6 /48 is an ordinary hosting
/// allocation and holds 65,536 /64s: keyed per /64, one /48 could write as
/// fast as the database takes rows. Logins share a budget per /48.
#[tokio::test]
async fn logins_share_a_budget_across_an_ipv6_48() {
    let mut state = test_state().await;
    state.login_limiter = std::sync::Arc::new(superstow_server::rate_limit::IpRateLimiter::new(
        2,
        std::time::Duration::from_secs(60),
    ));
    let app = build_router(state);
    let from = |client: &str| {
        let body = json!({
            "account_id": "ACRN-NONE-NONE-NONE-NONE", "passphrase_hash": FAKE_HASH_ALT
        });
        let req = request(Method::POST, "/api/v1/auth/login", Auth::None, Some(body));
        forwarded_for(req, client)
    };

    for client in ["2001:db8:1:1::1", "2001:db8:1:2::1"] {
        let (status, _) = call(&app, from(client)).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{client}");
    }
    let (status, _) = call(&app, from("2001:db8:1:3::1")).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);

    // The next /48 has its own.
    let (status, _) = call(&app, from("2001:db8:2::1")).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

/// An app whose login limit is two a minute, as one /48 would see it.
async fn app_with_a_tight_login_limit() -> axum::Router {
    let mut state = test_state().await;
    state.login_limiter = std::sync::Arc::new(superstow_server::rate_limit::IpRateLimiter::new(
        2,
        std::time::Duration::from_secs(60),
    ));
    build_router(state)
}

/// Spend the /48's login budget from one host in it, the way a neighbour on
/// the same ISP or carrier block can.
async fn spend_the_48(app: &axum::Router, neighbour: &str) {
    let body = json!({"account_id": "ACRN-0000-0000-0000-0000", "passphrase_hash": FAKE_HASH_ALT});
    for _ in 0..3 {
        let req = request(
            Method::POST,
            "/api/v1/auth/login",
            Auth::None,
            Some(body.clone()),
        );
        call(app, forwarded_for(req, neighbour)).await;
    }
}

/// Change-passphrase and delete-account are signed in, have per-session guess
/// budgets and write no unbounded rows, so they key on the host: a neighbour
/// in the same /48 spending its login budget does not refuse the owner.
#[tokio::test]
async fn a_neighbour_spending_the_48_does_not_refuse_an_owners_account_changes() {
    let app = app_with_a_tight_login_limit().await;
    let Signup { session: token, .. } = signup(&app).await;
    spend_the_48(&app, "2001:db8:1:1::1").await;

    let change = json!({
        "current_passphrase_hash": FAKE_HASH_ALT,
        "new_passphrase_hash": FAKE_HASH_ALT,
        "new_kdf_params": kdf_params(),
        "new_wrapped_key": "AAAA",
    });
    let req = request(
        Method::POST,
        "/api/v1/account/passphrase",
        Auth::Session(&token),
        Some(change),
    );
    let (status, _) = call(&app, forwarded_for(req, "2001:db8:1:2::1")).await;
    assert_ne!(status, StatusCode::TOO_MANY_REQUESTS);

    let req = request(
        Method::DELETE,
        "/api/v1/account",
        Auth::Session(&token),
        Some(json!({"passphrase_hash": FAKE_HASH_ALT})),
    );
    let (status, _) = call(&app, forwarded_for(req, "2001:db8:1:2::1")).await;
    assert_ne!(status, StatusCode::TOO_MANY_REQUESTS);
}

/// A device that signed in to the account before still signs in while a
/// neighbour keeps the /48's budget spent: past that budget it has one of its
/// own. No cookie, or one the account never gave, is still refused.
#[tokio::test]
async fn a_known_device_signs_in_while_a_neighbour_spends_the_48() {
    let app = app_with_a_tight_login_limit().await;
    let signup = app
        .clone()
        .oneshot(request(
            Method::POST,
            "/api/v1/auth/signup",
            Auth::None,
            Some(signup_body(FAKE_HASH)),
        ))
        .await
        .unwrap();
    let device = device_cookie(&signup).unwrap();
    let account_id = read_json(signup.into_body()).await["account"]["account_id"]
        .as_str()
        .unwrap()
        .to_string();
    spend_the_48(&app, "2001:db8:1:1::1").await;

    let login = |cookie: Option<&str>| {
        let body = json!({"account_id": account_id, "passphrase_hash": FAKE_HASH});
        let mut req = request(Method::POST, "/api/v1/auth/login", Auth::None, Some(body));
        if let Some(cookie) = cookie {
            req = with_device_cookie(req, cookie);
        }
        forwarded_for(req, "2001:db8:1:2::1")
    };
    for cookie in [None, Some("dev_MADEUP0000000000000000000000")] {
        let (status, _) = call(&app, login(cookie)).await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{cookie:?}");
    }
    let (status, _) = call(&app, login(Some(&device))).await;
    assert_eq!(status, StatusCode::OK);
}

/* ─────────────────────── account (authed) ─────────────────────── */

#[tokio::test]
async fn get_account_with_bearer() {
    let app = test_app().await;
    let Signup {
        account: account_id,
        session: token,
    } = signup(&app).await;

    let (status, body) = send(
        &app,
        Method::GET,
        "/api/v1/account",
        Auth::Session(&token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["account_id"], account_id);
    assert_eq!(body["status"], "active");
    // Sensitive fields must NOT be on the wire.
    assert!(body.get("passphrase_hash").is_none());
    assert!(body.get("kdf_params").is_none());
}

#[tokio::test]
async fn get_account_without_token_returns_401() {
    let app = test_app().await;
    let (status, _) = send(&app, Method::GET, "/api/v1/account", Auth::None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn get_account_with_invalid_token_returns_401() {
    let app = test_app().await;
    let (status, _) = send(
        &app,
        Method::GET,
        "/api/v1/account",
        Auth::Session("sess_bogus"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn cookie_auth_works() {
    let app = test_app().await;
    let Signup { session: token, .. } = signup(&app).await;

    let (status, _) = send(
        &app,
        Method::GET,
        "/api/v1/account",
        Auth::SessionCookie(&token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
}

/* ─────────────────────── sign-out ─────────────────────── */

async fn account_status_with(app: &axum::Router, token: &str) -> StatusCode {
    send(
        app,
        Method::GET,
        "/api/v1/account",
        Auth::Session(token),
        None,
    )
    .await
    .0
}

/// Each tab keeps its own session, and the cookie carries the newest one, so
/// the session a tab's bearer names can differ from the cookie's. Signing out
/// ends both and clears the cookie, or the cookie's session would stay live
/// and anyone opening the app on that browser would reach the unlock screen.
#[tokio::test]
async fn sign_out_ends_the_bearers_and_the_cookies_session_and_clears_the_cookie() {
    let app = test_app().await;
    let Signup {
        account: account_id,
        session: this_tab,
    } = signup(&app).await;
    let in_cookie = sign_in_token(&app, &account_id).await;
    let elsewhere = sign_in_token(&app, &account_id).await;

    let mut req = request(
        Method::POST,
        "/api/v1/auth/sign-out",
        Auth::Session(&this_tab),
        None,
    );
    req.headers_mut().insert(
        header::COOKIE,
        format!("superstow_session={in_cookie}").parse().unwrap(),
    );
    let response = app.clone().oneshot(req).await.unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    let cleared = response
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .find(|v| v.starts_with("superstow_session="))
        .expect("the session cookie is cleared")
        .to_string();
    assert!(cleared.starts_with("superstow_session=;"), "{cleared}");
    assert!(cleared.contains("Max-Age=0"), "{cleared}");

    for token in [&this_tab, &in_cookie] {
        assert_eq!(
            account_status_with(&app, token).await,
            StatusCode::UNAUTHORIZED
        );
    }
    // A session neither carried is some other browser's, and stays.
    assert_eq!(account_status_with(&app, &elsewhere).await, StatusCode::OK);
}

/// A sign-out with nothing to end, or with a session that already ended,
/// still answers 204 and clears the cookie: the person is signed out.
#[tokio::test]
async fn sign_out_with_no_live_session_still_clears_the_cookie() {
    let app = test_app().await;
    for token in [None, Some("sess_not_a_session")] {
        let auth = token.map_or(Auth::None, Auth::SessionCookie);
        let req = request(Method::POST, "/api/v1/auth/sign-out", auth, None);
        let response = app.clone().oneshot(req).await.unwrap();
        assert_eq!(response.status(), StatusCode::NO_CONTENT, "{token:?}");
        assert!(response.headers().contains_key(header::SET_COOKIE));
    }
}

/* ─────────────────────── sessions ─────────────────────── */

#[tokio::test]
async fn list_sessions_marks_current() {
    let app = test_app().await;
    let Signup { session: token, .. } = signup(&app).await;

    let (status, body) = send(
        &app,
        Method::GET,
        "/api/v1/sessions",
        Auth::Session(&token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let arr = body.as_array().unwrap();
    assert_eq!(arr.len(), 1);
    // The list names sessions by hash, so it never hands out a token.
    assert_eq!(arr[0]["session_id"], session_id_for(&token));
    assert_eq!(arr[0]["is_current"], true);
}

#[tokio::test]
async fn delete_own_session_returns_204() {
    let app = test_app().await;
    let Signup { session: token, .. } = signup(&app).await;

    let (status, _) = send(
        &app,
        Method::DELETE,
        &format!("/api/v1/sessions/{}", session_id_for(&token)),
        Auth::Session(&token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn delete_other_accounts_session_returns_404() {
    let app = test_app().await;
    // Two separate signups.
    let (_, body) = send(
        &app,
        Method::POST,
        "/api/v1/auth/signup",
        Auth::None,
        Some(signup_body(FAKE_HASH)),
    )
    .await;
    let token_a = body["bearer_token"].as_str().unwrap().to_string();

    let (_, body) = send(
        &app,
        Method::POST,
        "/api/v1/auth/signup",
        Auth::None,
        Some(signup_body(FAKE_HASH_ALT)),
    )
    .await;
    let token_b = body["bearer_token"].as_str().unwrap().to_string();

    // A tries to delete B's session.
    let (status, _) = send(
        &app,
        Method::DELETE,
        &format!("/api/v1/sessions/{}", session_id_for(&token_b)),
        Auth::Session(&token_a),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

/// A signed-up session whose stored `last_seen_at` is `stamp`.
struct LastSeenSession {
    app: axum::Router,
    db: DbPool,
    token: String,
    stamp: String,
}

async fn session_with_stamp(stamp: String) -> LastSeenSession {
    let (app, db) = test_app_and_db().await;
    let Signup {
        account: account_id,
        session: token,
    } = signup(&app).await;
    sessions::touch_last_seen(&db, &session_id_for(&token), &account_id, &stamp)
        .await
        .unwrap();
    LastSeenSession {
        app,
        db,
        token,
        stamp,
    }
}

/// A signed-up session with its `last_seen_at` set `ago` in the past.
async fn session_last_seen(ago: Duration) -> LastSeenSession {
    session_with_stamp((OffsetDateTime::now_utc() - ago).format(&Rfc3339).unwrap()).await
}

/// Make one request with the session, then assert the use was recorded: the
/// stored stamp changed and is a real time no earlier than the request.
async fn assert_one_request_records_use(s: &LastSeenSession) {
    let before = OffsetDateTime::now_utc();

    assert_eq!(account_status_with(&s.app, &s.token).await, StatusCode::OK);

    let seen = stored_last_seen(&s.db, &s.token).await;
    assert_ne!(seen, s.stamp, "the use was recorded");
    let seen = OffsetDateTime::parse(&seen, &Rfc3339).unwrap();
    assert!(seen >= before.replace_nanosecond(0).unwrap(), "{seen}");
}

async fn stored_last_seen(db: &DbPool, token: &str) -> String {
    sessions::get_live(db, &session_id_for(token))
        .await
        .unwrap()
        .unwrap()
        .last_seen_at
}

/// A session used after the last-seen window has passed records the use, so
/// the session list shows when the device was last active, not when it signed in.
#[tokio::test]
async fn a_request_after_the_last_seen_window_moves_last_seen_at() {
    assert_one_request_records_use(&session_last_seen(Duration::minutes(11)).await).await;
}

/// A stored time that does not parse is replaced with a real one.
#[tokio::test]
async fn a_request_replaces_an_unparsable_last_seen_at() {
    assert_one_request_records_use(&session_with_stamp("garbage".into()).await).await;
}

/// A stored time later than now (the clock was set back) is replaced, rather
/// than freezing the Active time until the clock catches up.
#[tokio::test]
async fn a_request_replaces_a_last_seen_at_in_the_future() {
    let ahead = (OffsetDateTime::now_utc() + Duration::hours(1))
        .format(&Rfc3339)
        .unwrap();
    assert_one_request_records_use(&session_with_stamp(ahead).await).await;
}

/// Inside the window a request writes nothing, so a busy session is not one
/// database write per request.
#[tokio::test]
async fn a_request_inside_the_last_seen_window_does_not_write() {
    let s = session_last_seen(Duration::minutes(9)).await;

    assert_eq!(account_status_with(&s.app, &s.token).await, StatusCode::OK);

    assert_eq!(stored_last_seen(&s.db, &s.token).await, s.stamp);
}

#[tokio::test]
async fn login_with_malformed_hash_returns_401() {
    // Hash that isn't 64 hex chars: short / wrong charset. Both should
    // surface as a uniform 401, not 400, so the malformed-input path
    // doesn't leak as a distinct outcome.
    let app = test_app().await;
    let Signup {
        account: account_id,
        ..
    } = signup(&app).await;

    let (status, _) = sign_in(&app, &account_id, "abc").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let (status, _) = sign_in(&app, &account_id, &"Z".repeat(64)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn signup_rejects_out_of_range_kdf_params() {
    let app = test_app().await;
    let body = json!({
        "passphrase_hash": FAKE_HASH,
        "kdf_params": {
            "algorithm": "argon2id",
            "v": 19,
            "t": 0,
            "m": 19456,
            "p": 1,
            "salt": "AAAAAAAAAAAAAAAAAAAAAA=="
        }
    });
    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/auth/signup",
        Auth::None,
        Some(body),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["code"], "invalid_input");
}

#[tokio::test]
async fn signup_rejects_weak_memory() {
    let app = test_app().await;
    let body = json!({
        "passphrase_hash": FAKE_HASH,
        "kdf_params": {
            "algorithm": "argon2id",
            "v": 19, "t": 2, "m": 1024, "p": 1,
            "salt": "AAAAAAAAAAAAAAAAAAAAAA=="
        }
    });
    let (status, _) = send(
        &app,
        Method::POST,
        "/api/v1/auth/signup",
        Auth::None,
        Some(body),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn account_status_serialises_as_snake_case() {
    // Belt-and-braces check on the AccountStatus enum: a closed_pending
    // value (the longest snake_case discriminant) must round-trip the wire.
    let s = serde_json::to_string(&AccountStatus::ClosedPending).unwrap();
    assert_eq!(s, "\"closed_pending\"");
}
