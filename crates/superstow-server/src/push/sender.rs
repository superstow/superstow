//! Sending one notification to one device: encrypt it for that browser's
//! keys (RFC 8291), sign it with the server's VAPID key (RFC 8292) and POST it
//! to the browser's push service (RFC 8030).
//!
//! The push service's address came from a browser, so the client here follows
//! no redirects and speaks only `https`, and logs name the host alone, never
//! the address, the keys or the payload.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use reqwest::{redirect, StatusCode};
use superstow_core::webpush::{self, VapidKey};
use superstow_db::push_subscriptions::PushSubscriptionRow;

use super::message::PushMessage;
use super::PushConfig;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// What became of one send.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendOutcome {
    /// The push service took it.
    Delivered,
    /// The push service says the subscription no longer exists (404, 410).
    Gone,
    /// The push service refused it, and trying again will not help.
    Refused(u16),
    /// It could not be sent after every retry.
    Failed,
    /// The stored subscription cannot be sent to (its keys do not decode, or
    /// its address is no longer a known push service).
    Unsendable,
}

/// Sends one notification to one subscription. The server's is
/// [`HttpSender`]; tests put a fake in its place.
pub trait PushSender: Send + Sync {
    fn send<'a>(
        &'a self,
        to: &'a PushSubscriptionRow,
        message: &'a PushMessage,
    ) -> BoxFuture<'a, SendOutcome>;
}

/// How a failed send is tried again: on a network error, 429 or 5xx, up to
/// `retries` more times, waiting `first_backoff` and doubling (or what the
/// push service's `Retry-After` asks, if longer), all within `budget`.
#[derive(Debug, Clone, Copy)]
pub struct RetryPolicy {
    pub retries: u32,
    pub first_backoff: Duration,
    pub budget: Duration,
}

impl Default for RetryPolicy {
    fn default() -> Self {
        Self {
            retries: 3,
            first_backoff: Duration::from_secs(2),
            budget: Duration::from_secs(5 * 60),
        }
    }
}

/// How long one request may take.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
/// How long one signed token is used for, at most.
const TOKEN_REUSE: Duration = Duration::from_secs(3600);
/// How long a token is valid for, from when it is signed.
const TOKEN_LIFETIME: Duration = Duration::from_secs(12 * 3600);

/// The client settings every push uses: no redirects, a short timeout. Kept
/// apart from the server's other HTTP client, which follows redirects.
pub fn client_builder() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .redirect(redirect::Policy::none())
        .timeout(REQUEST_TIMEOUT)
        .connect_timeout(REQUEST_TIMEOUT)
}

/// The push client: [`client_builder`], `https` only.
pub fn push_client() -> reqwest::Client {
    client_builder()
        .https_only(true)
        .build()
        .expect("the push client builds")
}

/// Sends over HTTP with the server's VAPID key.
pub struct HttpSender {
    client: reqwest::Client,
    key: VapidKey,
    subject: String,
    retry: RetryPolicy,
    /// A signed `Authorization` per push service origin, and when it was made.
    tokens: Mutex<HashMap<String, (String, Instant)>>,
}

impl HttpSender {
    pub fn new(config: &PushConfig) -> Self {
        Self::with_client(config, push_client(), RetryPolicy::default())
    }

    pub fn with_client(config: &PushConfig, client: reqwest::Client, retry: RetryPolicy) -> Self {
        Self {
            client,
            key: config.key.clone(),
            subject: config.subject.clone(),
            retry,
            tokens: Mutex::new(HashMap::new()),
        }
    }

    /// The `Authorization` header for a push service, signed afresh at most
    /// once an hour per service.
    fn authorization(&self, origin: &str) -> String {
        let mut tokens = self.tokens.lock().expect("token cache");
        if let Some((header, made)) = tokens.get(origin) {
            if made.elapsed() < TOKEN_REUSE {
                return header.clone();
            }
        }
        let expires = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .saturating_add(TOKEN_LIFETIME)
            .as_secs();
        let header = self.key.authorization(origin, expires, &self.subject);
        tokens.insert(origin.to_string(), (header.clone(), Instant::now()));
        header
    }

    async fn deliver(&self, to: &PushSubscriptionRow, message: &PushMessage) -> SendOutcome {
        let Ok(url) = reqwest::Url::parse(&to.endpoint) else {
            return SendOutcome::Unsendable;
        };
        let host = url.host_str().unwrap_or("").to_string();
        let Some(body) = webpush::encrypt(message.payload.as_bytes(), &to.p256dh, &to.auth) else {
            return SendOutcome::Unsendable;
        };
        let authorization = self.authorization(&url.origin().ascii_serialization());
        let started = Instant::now();
        let mut backoff = self.retry.first_backoff;
        let mut attempt = 0;
        loop {
            let answer = self
                .client
                .post(url.clone())
                .header("TTL", message.ttl.as_secs())
                .header("Urgency", message.urgency)
                .header("Topic", &message.topic)
                .header(reqwest::header::CONTENT_ENCODING, "aes128gcm")
                .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
                .header(reqwest::header::AUTHORIZATION, &authorization)
                .body(body.clone())
                .send()
                .await;
            let wait = match answer {
                Ok(response) => {
                    let status = response.status();
                    let retry_after = retry_after(&response);
                    // The body says nothing the status does not; it is not read.
                    drop(response);
                    match status {
                        s if s.is_success() => return SendOutcome::Delivered,
                        StatusCode::NOT_FOUND | StatusCode::GONE => return SendOutcome::Gone,
                        s if s == StatusCode::TOO_MANY_REQUESTS || s.is_server_error() => {
                            eprintln!("push: {host} answered {}", s.as_u16());
                            backoff.max(retry_after.unwrap_or_default())
                        }
                        s => {
                            eprintln!("push: {host} refused a push with {}", s.as_u16());
                            return SendOutcome::Refused(s.as_u16());
                        }
                    }
                }
                Err(_) => {
                    eprintln!("push: could not reach {host}");
                    backoff
                }
            };
            if attempt >= self.retry.retries || started.elapsed() + wait > self.retry.budget {
                return SendOutcome::Failed;
            }
            tokio::time::sleep(wait).await;
            attempt += 1;
            backoff *= 2;
        }
    }
}

impl PushSender for HttpSender {
    fn send<'a>(
        &'a self,
        to: &'a PushSubscriptionRow,
        message: &'a PushMessage,
    ) -> BoxFuture<'a, SendOutcome> {
        Box::pin(self.deliver(to, message))
    }
}

/// `Retry-After` in seconds, if the push service sent one.
fn retry_after(response: &reqwest::Response) -> Option<Duration> {
    response
        .headers()
        .get(reqwest::header::RETRY_AFTER)?
        .to_str()
        .ok()?
        .trim()
        .parse()
        .ok()
        .map(Duration::from_secs)
}
