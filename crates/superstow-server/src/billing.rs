//! Payments through Polar, the merchant of record.
//!
//! - **Checkout.** The browser asks for N months; the server creates a Polar
//!   checkout for that product with the account id in its metadata and hands
//!   back Polar's URL. Nothing about the buyer is sent: Polar asks for what it
//!   needs (an email for the receipt) on its own page, and we never see it.
//! - **Webhook.** Polar reports `order.paid` and `order.refunded`, signed with
//!   Standard Webhooks HMAC. A delivery is verified, de-duplicated by its id,
//!   and applied once per order.
//!
//! Every value Polar needs comes from the environment, so a self-hosted copy
//! without them simply has no billing: every account keeps the free plan.

use std::collections::HashMap;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::Sha256;

/// Polar's API version this integration was written against. Pinned, so a
/// quarterly default change on their side cannot reshape what we parse.
const POLAR_VERSION: &str = "2026-10";
/// How far a webhook's timestamp may be from now, either way.
const WEBHOOK_TOLERANCE_SECS: i64 = 300;

#[derive(Debug, Clone)]
pub struct PolarConfig {
    /// `https://api.polar.sh`, or `https://sandbox-api.polar.sh` to test.
    pub api_base: String,
    pub access_token: String,
    pub webhook_secret: String,
    /// Product id per number of months.
    pub products: HashMap<i64, String>,
    /// Where the web app lives, for the return address after paying.
    pub public_url: String,
}

impl PolarConfig {
    /// Read the configuration, or `None` when billing is not set up. Every
    /// variable must be present: a half-configured billing is worse than none.
    pub fn from_env() -> Option<Self> {
        let var = |name: &str| std::env::var(name).ok().filter(|v| !v.trim().is_empty());
        let mut products = HashMap::new();
        for months in superstow_engine::billing::DURATIONS_MONTHS {
            products.insert(months, var(&format!("POLAR_PRODUCT_{months}M"))?);
        }
        Some(Self {
            api_base: var("POLAR_API_BASE").unwrap_or_else(|| "https://api.polar.sh".into()),
            access_token: var("POLAR_ACCESS_TOKEN")?,
            webhook_secret: var("POLAR_WEBHOOK_SECRET")?,
            products,
            public_url: var("PUBLIC_URL")?.trim_end_matches('/').to_string(),
        })
    }

    pub fn months_for_product(&self, product_id: &str) -> Option<i64> {
        self.products
            .iter()
            .find_map(|(m, p)| (p == product_id).then_some(*m))
    }
}

#[derive(Debug, thiserror::Error)]
pub enum PolarError {
    #[error("the payment provider could not be reached")]
    Unreachable,
    #[error("the payment provider refused the checkout ({0})")]
    Refused(u16),
    #[error("the payment provider's answer was not understood")]
    BadResponse,
}

/// Create a hosted checkout for `months` of time for `account_id`, and return
/// its URL.
pub async fn create_checkout(
    client: &reqwest::Client,
    config: &PolarConfig,
    account_id: &str,
    months: i64,
) -> Result<String, PolarError> {
    let product = config
        .products
        .get(&months)
        .ok_or(PolarError::BadResponse)?;
    let body = json!({
        "products": [product],
        "metadata": { "account_id": account_id, "months": months },
        "success_url": format!("{}/billing/return?checkout_id={{CHECKOUT_ID}}", config.public_url),
        "currency": "usd",
        "allow_discount_codes": true,
    });
    let res = client
        .post(format!("{}/v1/checkouts/", config.api_base))
        .bearer_auth(&config.access_token)
        .header("Polar-Version", POLAR_VERSION)
        .timeout(Duration::from_secs(15))
        .json(&body)
        .send()
        .await
        .map_err(|_| PolarError::Unreachable)?;
    if !res.status().is_success() {
        return Err(PolarError::Refused(res.status().as_u16()));
    }
    let value: Value = res.json().await.map_err(|_| PolarError::BadResponse)?;
    value["url"]
        .as_str()
        .filter(|u| is_polar_checkout(u))
        .map(str::to_string)
        .ok_or(PolarError::BadResponse)
}

/// Only a Polar page: the browser is sent wherever this says, so an answer
/// pointing elsewhere is refused rather than followed.
pub fn is_polar_checkout(url: &str) -> bool {
    url.strip_prefix("https://")
        .and_then(|rest| rest.split(['/', '?', '#']).next())
        .is_some_and(|host| host == "polar.sh" || host.ends_with(".polar.sh"))
}

/// The keys a webhook secret may stand for. Secrets made before September
/// 2026 sign with the UTF-8 bytes of the whole `whsec_...` string; newer ones
/// follow Standard Webhooks, the base64 after the prefix. Polar's own SDK tries
/// both, and so does this.
fn candidate_keys(secret: &str) -> Vec<Vec<u8>> {
    let mut keys = vec![secret.as_bytes().to_vec()];
    if let Ok(decoded) = STANDARD.decode(secret.strip_prefix("whsec_").unwrap_or(secret)) {
        if !decoded.is_empty() && decoded != keys[0] {
            keys.push(decoded);
        }
    }
    keys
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
    if secret.is_empty() || id.is_empty() {
        return false;
    }
    let Ok(ts) = timestamp.parse::<i64>() else {
        return false;
    };
    if now_secs.abs_diff(ts) > WEBHOOK_TOLERANCE_SECS.unsigned_abs() {
        return false;
    }
    let given: Vec<Vec<u8>> = signatures
        .split_whitespace()
        .filter_map(|s| s.strip_prefix("v1,"))
        .filter_map(|s| STANDARD.decode(s).ok())
        .collect();
    candidate_keys(secret).iter().any(|key| {
        given.iter().any(|sig| {
            let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC takes any key length");
            mac.update(id.as_bytes());
            mac.update(b".");
            mac.update(timestamp.as_bytes());
            mac.update(b".");
            mac.update(body);
            // Constant-time comparison.
            mac.verify_slice(sig).is_ok()
        })
    })
}

pub fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

/// Sign a body the way Polar does, with a Standard Webhooks secret. For tests,
/// and for replaying a delivery against a local server by hand.
pub fn sign_webhook(secret: &str, id: &str, timestamp: &str, body: &[u8]) -> String {
    let key = candidate_keys(secret).pop().expect("a key");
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

    #[test]
    fn a_signature_verifies_once_and_only_as_signed() {
        let body = br#"{"type":"order.paid"}"#;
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
            "whsec_other",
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
    }

    #[test]
    fn only_a_polar_page_is_a_checkout() {
        assert!(is_polar_checkout("https://polar.sh/checkout/abc"));
        assert!(is_polar_checkout(
            "https://sandbox.polar.sh/checkout/abc?x=1"
        ));
        for bad in [
            "http://polar.sh/checkout",
            "https://polar.sh.evil.example/",
            "https://evilpolar.sh/",
            "https://evil.example/?polar.sh",
            "javascript:alert(1)",
        ] {
            assert!(!is_polar_checkout(bad), "{bad}");
        }
    }

    #[test]
    fn an_older_secret_signs_with_its_own_bytes() {
        let body = b"{}";
        let mut mac = Hmac::<Sha256>::new_from_slice(SECRET.as_bytes()).unwrap();
        mac.update(b"msg_9.5.{}");
        let sig = format!("v1,{}", STANDARD.encode(mac.finalize().into_bytes()));
        assert!(verify_webhook(SECRET, "msg_9", "5", &sig, body, 5));
    }
}
