//! Payments through Dodo Payments, the merchant of record.
//!
//! - **Checkout.** The browser asks for N months; the server creates a Dodo
//!   checkout session for that product with the account id in its metadata
//!   and hands back Dodo's URL. Nothing about the buyer is sent: Dodo asks for
//!   what it needs (an email for the receipt) on its own page.
//! - **Webhook.** Dodo reports `payment.succeeded` and `refund.succeeded`,
//!   signed with Standard Webhooks HMAC. A delivery is verified and applied
//!   once per payment.
//! - **Refund.** A refund names only its payment, so the server reads that
//!   payment back from Dodo to learn the account and duration (needed when
//!   the refund is delivered before the payment it refunds).
//!
//! Every value Dodo needs comes from the environment, so a self-hosted copy
//! without them simply has no billing: every account keeps the free plan.
//!
//! Dodo has no Rust SDK, so the API calls and the signature check are written
//! here against its HTTP API and the Standard Webhooks spec.

use std::collections::HashMap;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::Sha256;

/// How far a webhook's timestamp may be from now, either way.
const WEBHOOK_TOLERANCE_SECS: i64 = 300;
pub const TEST_API_BASE: &str = "https://test.dodopayments.com";
pub const LIVE_API_BASE: &str = "https://live.dodopayments.com";

#[derive(Debug, Clone)]
pub struct DodoConfig {
    /// [`TEST_API_BASE`] or [`LIVE_API_BASE`], from `DODO_PAYMENTS_ENVIRONMENT`.
    pub api_base: String,
    pub api_key: String,
    pub webhook_key: String,
    /// Product id per number of months.
    pub products: HashMap<i64, String>,
    /// Where the web app lives, for the return address after paying.
    pub public_url: String,
}

/// Why billing is off, for the line the server prints at start.
#[derive(Debug, PartialEq, Eq)]
pub enum BillingOff {
    /// No Dodo variable is set: a copy that takes no payments.
    NotSetUp,
    /// Some are set and these are missing or blank: a half-configured deploy.
    Missing(Vec<String>),
    /// The API key is for the other mode than `DODO_PAYMENTS_ENVIRONMENT`.
    WrongMode,
}

/// The line the server prints at start: whether billing is on (and in which
/// mode), and when a deploy set some variables but not all, which are
/// missing. It names variables, never their values.
pub fn billing_status_line(setup: &Result<DodoConfig, BillingOff>) -> String {
    match setup {
        Ok(c) if c.api_base == LIVE_API_BASE => "billing: on (live)".into(),
        Ok(_) => "billing: on (test mode)".into(),
        Err(BillingOff::NotSetUp) => "billing: off (no DODO_ variables set)".into(),
        Err(BillingOff::Missing(names)) => {
            format!(
                "billing: OFF, these are missing or blank: {}",
                names.join(", ")
            )
        }
        Err(BillingOff::WrongMode) => "billing: OFF, DODO_PAYMENTS_API_KEY is for the other \
                                       mode than DODO_PAYMENTS_ENVIRONMENT"
            .into(),
    }
}

impl DodoConfig {
    /// Read the configuration from the environment (see [`Self::from_vars`]).
    pub fn from_env() -> Result<Self, BillingOff> {
        Self::from_vars(|name| std::env::var(name).ok())
    }

    /// Read the configuration through `lookup`, or say why billing is off.
    /// Every variable must be present: a half-configured billing is worse
    /// than none. Test mode unless `DODO_PAYMENTS_ENVIRONMENT=live_mode`, so a
    /// missing variable never takes real money.
    pub fn from_vars(lookup: impl Fn(&str) -> Option<String>) -> Result<Self, BillingOff> {
        let var = |name: &str| lookup(name).filter(|v| !v.trim().is_empty());
        let product_vars = superstow_engine::billing::DURATIONS_MONTHS
            .map(|months| (months, format!("DODO_PRODUCT_{months}M")));
        let required = product_vars.iter().map(|(_, name)| name.as_str()).chain([
            "DODO_PAYMENTS_API_KEY",
            "DODO_PAYMENTS_WEBHOOK_KEY",
            "PUBLIC_URL",
        ]);
        let missing: Vec<String> = required
            .clone()
            .filter(|name| var(name).is_none())
            .map(String::from)
            .collect();
        if !missing.is_empty() {
            // PUBLIC_URL alone says nothing about billing.
            let any_dodo = required
                .chain(["DODO_PAYMENTS_ENVIRONMENT"])
                .any(|name| name.starts_with("DODO_") && var(name).is_some());
            return Err(if any_dodo {
                BillingOff::Missing(missing)
            } else {
                BillingOff::NotSetUp
            });
        }
        let set = |name: &str| var(name).expect("checked above").trim().to_string();
        let live = var("DODO_PAYMENTS_ENVIRONMENT").as_deref().map(str::trim) == Some("live_mode");
        let api_key = set("DODO_PAYMENTS_API_KEY");
        // Keys say their mode. A live key in test mode (or the reverse) would
        // only fail at the first checkout; say so at start instead.
        let key_is_live = if api_key.starts_with("dodo_live_") {
            Some(true)
        } else if api_key.starts_with("dodo_test_") {
            Some(false)
        } else {
            None
        };
        if key_is_live.is_some_and(|k| k != live) {
            return Err(BillingOff::WrongMode);
        }
        Ok(Self {
            api_base: if live { LIVE_API_BASE } else { TEST_API_BASE }.into(),
            api_key,
            webhook_key: set("DODO_PAYMENTS_WEBHOOK_KEY"),
            products: product_vars
                .iter()
                .map(|(months, name)| (*months, set(name)))
                .collect(),
            public_url: set("PUBLIC_URL").trim_end_matches('/').to_string(),
        })
    }

    pub fn months_for_product(&self, product_id: &str) -> Option<i64> {
        self.products
            .iter()
            .find_map(|(m, p)| (p == product_id).then_some(*m))
    }

    /// The account and duration a Dodo payment object paid for, or `None` if
    /// it is not one of ours: exactly one of our products, quantity one,
    /// whose duration matches the metadata we put on the checkout.
    pub fn order_of(&self, payment: &Value) -> Option<(String, i64)> {
        let account_id = payment["metadata"]["account_id"].as_str()?;
        let months = metadata_int(&payment["metadata"]["months"])?;
        let [item] = payment["product_cart"].as_array()?.as_slice() else {
            return None;
        };
        if item["quantity"].as_i64() != Some(1) {
            return None;
        }
        // The metadata is ours, but only the product says what was bought.
        let product_months = self.months_for_product(item["product_id"].as_str()?)?;
        (!account_id.is_empty() && product_months == months)
            .then(|| (account_id.to_string(), months))
    }
}

/// Dodo metadata values come back as strings (numbers are accepted going in).
fn metadata_int(v: &Value) -> Option<i64> {
    v.as_i64()
        .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
}

#[derive(Debug, thiserror::Error)]
pub enum DodoError {
    #[error("the payment provider could not be reached")]
    Unreachable,
    #[error("the payment provider refused the request ({0})")]
    Refused(u16),
    #[error("the payment provider's answer was not understood")]
    BadResponse,
}

/// Create a hosted checkout session for `months` of time for `account_id`,
/// and return its URL.
pub async fn create_checkout(
    client: &reqwest::Client,
    config: &DodoConfig,
    account_id: &str,
    months: i64,
) -> Result<String, DodoError> {
    let product = config.products.get(&months).ok_or(DodoError::BadResponse)?;
    let body = json!({
        "product_cart": [{ "product_id": product, "quantity": 1 }],
        "metadata": { "account_id": account_id, "months": months.to_string() },
        "return_url": format!("{}/billing/return", config.public_url),
        "feature_flags": { "allow_discount_code": true },
    });
    let res = client
        .post(format!("{}/checkouts", config.api_base))
        .bearer_auth(&config.api_key)
        .timeout(Duration::from_secs(15))
        .json(&body)
        .send()
        .await
        .map_err(|_| DodoError::Unreachable)?;
    if !res.status().is_success() {
        return Err(DodoError::Refused(res.status().as_u16()));
    }
    let value: Value = res.json().await.map_err(|_| DodoError::BadResponse)?;
    value["checkout_url"]
        .as_str()
        .filter(|u| is_dodo_checkout(u))
        .map(str::to_string)
        .ok_or(DodoError::BadResponse)
}

/// Read a payment back from Dodo (for a refund, which names only its payment).
pub async fn get_payment(
    client: &reqwest::Client,
    config: &DodoConfig,
    payment_id: &str,
) -> Result<Value, DodoError> {
    // Ids are Dodo's own (`pay_...`); refuse anything that could change the path.
    if payment_id.is_empty()
        || !payment_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_')
    {
        return Err(DodoError::BadResponse);
    }
    let res = client
        .get(format!("{}/payments/{payment_id}", config.api_base))
        .bearer_auth(&config.api_key)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|_| DodoError::Unreachable)?;
    if !res.status().is_success() {
        return Err(DodoError::Refused(res.status().as_u16()));
    }
    res.json().await.map_err(|_| DodoError::BadResponse)
}

/// Only a Dodo page: the browser is sent wherever this says, so an answer
/// pointing elsewhere is refused rather than followed.
pub fn is_dodo_checkout(url: &str) -> bool {
    url.strip_prefix("https://")
        .and_then(|rest| rest.split(['/', '?', '#']).next())
        .is_some_and(|host| host == "dodopayments.com" || host.ends_with(".dodopayments.com"))
}

/// The key a webhook secret stands for: Standard Webhooks, the base64 after
/// the `whsec_` prefix.
fn signing_key(secret: &str) -> Option<Vec<u8>> {
    STANDARD
        .decode(secret.strip_prefix("whsec_").unwrap_or(secret))
        .ok()
        .filter(|k| !k.is_empty())
}

/// Verify a Standard Webhooks signature over the raw body. `now_secs` is the
/// current Unix time, passed in so tests can pin it.
pub fn verify_webhook(
    secret: &str,
    id: &str,
    timestamp: &str,
    signatures: &str,
    body: &[u8],
    now_secs: i64,
) -> bool {
    let Some(key) = signing_key(secret) else {
        return false;
    };
    if id.is_empty() {
        return false;
    }
    let Ok(ts) = timestamp.parse::<i64>() else {
        return false;
    };
    if now_secs.abs_diff(ts) > WEBHOOK_TOLERANCE_SECS.unsigned_abs() {
        return false;
    }
    signatures
        .split_whitespace()
        .filter_map(|s| s.strip_prefix("v1,"))
        .filter_map(|s| STANDARD.decode(s).ok())
        .any(|sig| {
            let mut mac = Hmac::<Sha256>::new_from_slice(&key).expect("HMAC takes any key length");
            mac.update(id.as_bytes());
            mac.update(b".");
            mac.update(timestamp.as_bytes());
            mac.update(b".");
            mac.update(body);
            // Constant-time comparison.
            mac.verify_slice(&sig).is_ok()
        })
}

pub fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

/// Sign a body the way Dodo does, with a Standard Webhooks secret. For tests,
/// and for replaying a delivery against a local server by hand.
pub fn sign_webhook(secret: &str, id: &str, timestamp: &str, body: &[u8]) -> String {
    let key = signing_key(secret).expect("a base64 whsec_ secret");
    let mut mac = Hmac::<Sha256>::new_from_slice(&key).expect("any length");
    mac.update(format!("{id}.{timestamp}.").as_bytes());
    mac.update(body);
    format!("v1,{}", STANDARD.encode(mac.finalize().into_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;

    // Not a real key: the base64 of "test-only-signing-key", split so secret
    // scanners do not read the literal as a leaked webhook secret.
    const SECRET: &str = concat!("whsec_", "dGVzdC1vbmx5LXNpZ25pbmcta2V5");

    fn vars(set: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let set: HashMap<String, String> = set
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect();
        move |name| set.get(name).cloned()
    }

    const ALL: &[(&str, &str)] = &[
        ("DODO_PRODUCT_1M", "pdt_one"),
        ("DODO_PRODUCT_3M", "pdt_three"),
        ("DODO_PRODUCT_6M", "pdt_six"),
        ("DODO_PRODUCT_12M", "pdt_twelve"),
        ("DODO_PAYMENTS_API_KEY", "dodo_test_keyvalue"),
        ("DODO_PAYMENTS_WEBHOOK_KEY", "whsec_secretvalue"),
        ("PUBLIC_URL", "https://app.example/"),
    ];

    fn config() -> DodoConfig {
        DodoConfig::from_vars(vars(ALL)).unwrap()
    }

    /// A deploy with some billing variables but not all must say so at start,
    /// naming what is missing and never a value, or billing is off unseen.
    #[test]
    fn a_half_configured_billing_names_what_is_missing_and_no_value() {
        let some: Vec<_> = ALL
            .iter()
            .copied()
            .filter(|(k, _)| *k != "DODO_PRODUCT_3M" && *k != "PUBLIC_URL")
            .chain([("DODO_PRODUCT_6M", " ")])
            .collect();
        let off = DodoConfig::from_vars(vars(&some)).unwrap_err();
        assert_eq!(
            off,
            BillingOff::Missing(vec![
                "DODO_PRODUCT_3M".into(),
                "DODO_PRODUCT_6M".into(),
                "PUBLIC_URL".into()
            ])
        );
        let line = billing_status_line(&Err(off));
        assert!(
            line.contains("DODO_PRODUCT_3M") && line.contains("PUBLIC_URL"),
            "{line}"
        );
        for (_, value) in ALL {
            assert!(!line.contains(value.trim_end_matches('/')), "{line}");
        }
    }

    #[test]
    fn billing_is_on_with_every_variable_and_quietly_off_with_none() {
        let config = config();
        assert_eq!(config.public_url, "https://app.example");
        assert_eq!(config.months_for_product("pdt_six"), Some(6));
        assert_eq!(billing_status_line(&Ok(config)), "billing: on (test mode)");
        // PUBLIC_URL alone is not billing: other parts of a deploy use it.
        let off = DodoConfig::from_vars(vars(&[("PUBLIC_URL", "https://app.example")]));
        assert_eq!(off.as_ref().unwrap_err(), &BillingOff::NotSetUp);
        assert_eq!(
            billing_status_line(&off),
            "billing: off (no DODO_ variables set)"
        );
    }

    /// Test mode unless live is asked for by name, and a key for the other
    /// mode turns billing off rather than failing at the first checkout.
    #[test]
    fn the_mode_is_test_unless_live_is_named_and_must_match_the_key() {
        assert_eq!(config().api_base, TEST_API_BASE);
        let with = |env: &str, key: &str| {
            let mut v: Vec<_> = ALL
                .iter()
                .copied()
                .filter(|(k, _)| *k != "DODO_PAYMENTS_API_KEY")
                .collect();
            v.push(("DODO_PAYMENTS_API_KEY", key));
            v.push(("DODO_PAYMENTS_ENVIRONMENT", env));
            DodoConfig::from_vars(vars(&v))
        };
        let live = with("live_mode", "dodo_live_x").unwrap();
        assert_eq!(live.api_base, LIVE_API_BASE);
        assert_eq!(billing_status_line(&Ok(live)), "billing: on (live)");
        assert_eq!(
            with("test_mode", "dodo_test_x").unwrap().api_base,
            TEST_API_BASE
        );
        assert_eq!(with("typo", "dodo_test_x").unwrap().api_base, TEST_API_BASE);
        assert_eq!(
            with("live_mode", "dodo_test_x").unwrap_err(),
            BillingOff::WrongMode
        );
        assert_eq!(
            with("test_mode", "dodo_live_x").unwrap_err(),
            BillingOff::WrongMode
        );
    }

    #[test]
    fn a_payment_is_ours_only_for_one_known_product_matching_its_metadata() {
        let c = config();
        let payment = |product: &str, qty: i64, months: Value| {
            json!({ "metadata": { "account_id": "acct", "months": months },
                    "product_cart": [{ "product_id": product, "quantity": qty }] })
        };
        assert_eq!(
            c.order_of(&payment("pdt_three", 1, json!("3"))),
            Some(("acct".into(), 3))
        );
        assert_eq!(
            c.order_of(&payment("pdt_three", 1, json!(3))),
            Some(("acct".into(), 3))
        );
        // Metadata claiming 12 months on the 1-month product is not believed.
        assert_eq!(c.order_of(&payment("pdt_one", 1, json!("12"))), None);
        assert_eq!(c.order_of(&payment("pdt_three", 2, json!("3"))), None);
        assert_eq!(c.order_of(&payment("pdt_other", 1, json!("3"))), None);
        let two = json!({ "metadata": { "account_id": "acct", "months": "3" },
            "product_cart": [{ "product_id": "pdt_three", "quantity": 1 },
                             { "product_id": "pdt_three", "quantity": 1 }] });
        assert_eq!(c.order_of(&two), None);
        assert_eq!(c.order_of(&json!({ "product_cart": [] })), None);
    }

    #[test]
    fn a_signature_verifies_once_and_only_as_signed() {
        let body = br#"{"type":"payment.succeeded"}"#;
        let sig = sign_webhook(SECRET, "msg_1", "1000", body);
        assert!(verify_webhook(SECRET, "msg_1", "1000", &sig, body, 1000));
        // Several signatures may be sent; any valid one passes.
        assert!(verify_webhook(
            SECRET,
            "msg_1",
            "1000",
            &format!("v1,AAAA {sig}"),
            body,
            1000
        ));
        // A different body, id, timestamp or secret fails.
        assert!(!verify_webhook(SECRET, "msg_1", "1000", &sig, b"{}", 1000));
        assert!(!verify_webhook(SECRET, "msg_2", "1000", &sig, body, 1000));
        assert!(!verify_webhook(
            "whsec_b3RoZXI=",
            "msg_1",
            "1000",
            &sig,
            body,
            1000
        ));
        // Too old or too new.
        assert!(!verify_webhook(
            SECRET,
            "msg_1",
            "1000",
            &sig,
            body,
            1000 + 301
        ));
        assert!(!verify_webhook(
            SECRET,
            "msg_1",
            "1000",
            &sig,
            body,
            1000 - 301
        ));
        assert!(!verify_webhook("", "msg_1", "1000", &sig, body, 1000));
        assert!(!verify_webhook(SECRET, "", "1000", &sig, body, 1000));
    }

    #[test]
    fn only_a_dodo_page_is_a_checkout() {
        assert!(is_dodo_checkout(
            "https://test.checkout.dodopayments.com/session/cks_abc"
        ));
        assert!(is_dodo_checkout(
            "https://checkout.dodopayments.com/session/cks_abc"
        ));
        for bad in [
            "http://checkout.dodopayments.com/session",
            "https://dodopayments.com.evil.example/",
            "https://evildodopayments.com/",
            "https://evil.example/?checkout.dodopayments.com",
            "javascript:alert(1)",
        ] {
            assert!(!is_dodo_checkout(bad), "{bad}");
        }
    }
}
