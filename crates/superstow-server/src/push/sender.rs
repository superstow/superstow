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
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use reqwest::{redirect, StatusCode};
use superstow_crypto::webpush::{self, VapidKey};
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

/// How sends are tried and shared out.
///
/// A failed send is tried again on a network error, 429 or 5xx, up to
/// `retries` more times, waiting `first_backoff` and doubling (or what the
/// push service's `Retry-After` asks, if longer), all within `budget`; a wait
/// that would pass the budget is not waited out.
///
/// At most `in_flight` requests are out at once across the server, and at
/// most `per_account` of them for one account, so one account's slow or
/// failing push services cannot hold up everyone else's. A send holds its
/// place only while its request is out, never while it waits to try again.
#[derive(Debug, Clone, Copy)]
pub struct SendPolicy {
    pub retries: u32,
    pub first_backoff: Duration,
    pub budget: Duration,
    pub in_flight: usize,
    pub per_account: usize,
}

impl Default for SendPolicy {
    fn default() -> Self {
        Self {
            retries: 3,
            first_backoff: Duration::from_secs(2),
            budget: Duration::from_secs(5 * 60),
            in_flight: 8,
            per_account: 2,
        }
    }
}

/// Places for requests in flight: across the server, and per account.
struct Slots {
    all: Arc<Semaphore>,
    per_account: usize,
    accounts: Mutex<HashMap<String, Arc<Semaphore>>>,
}

/// A request's place, given back when it is dropped.
struct Slot {
    _account: OwnedSemaphorePermit,
    _all: OwnedSemaphorePermit,
}

impl Slots {
    fn new(policy: &SendPolicy) -> Self {
        Self {
            all: Arc::new(Semaphore::new(policy.in_flight.max(1))),
            per_account: policy.per_account.max(1),
            accounts: Mutex::new(HashMap::new()),
        }
    }

    /// Wait for a place for one of `account`'s requests: the account's own
    /// first, so an account at its limit does not sit on a place it cannot use.
    async fn take(&self, account: &str) -> Slot {
        let mine = {
            let mut accounts = self.accounts.lock().expect("slots");
            // An account with nothing out needs no entry.
            accounts.retain(|_, s| Arc::strong_count(s) > 1);
            accounts
                .entry(account.to_string())
                .or_insert_with(|| Arc::new(Semaphore::new(self.per_account)))
                .clone()
        };
        let account = mine.acquire_owned().await.expect("never closed");
        let all = self
            .all
            .clone()
            .acquire_owned()
            .await
            .expect("never closed");
        Slot {
            _account: account,
            _all: all,
        }
    }
}

/// How long one request may take.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
/// How long one signed token is used for, at most.
const TOKEN_REUSE: Duration = Duration::from_secs(3600);
/// Push service hosts with a token kept. Hosts are few (one per region of each
/// service), so past this something is off and the cache starts again.
const MAX_TOKENS: usize = 64;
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
    policy: SendPolicy,
    slots: Slots,
    /// A signed `Authorization` per push service origin, and when it was made.
    tokens: Mutex<HashMap<String, (String, Instant)>>,
}

impl HttpSender {
    pub fn new(config: &PushConfig) -> Self {
        Self::with_client(config, push_client(), SendPolicy::default())
    }

    pub fn with_client(config: &PushConfig, client: reqwest::Client, policy: SendPolicy) -> Self {
        Self {
            client,
            key: config.key.clone(),
            subject: config.subject.clone(),
            slots: Slots::new(&policy),
            policy,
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
        if tokens.len() >= MAX_TOKENS {
            tokens.retain(|_, (_, made)| made.elapsed() < TOKEN_REUSE);
            if tokens.len() >= MAX_TOKENS {
                tokens.clear();
            }
        }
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
        let mut backoff = self.policy.first_backoff;
        let mut attempt = 0;
        loop {
            let slot = self.slots.take(&to.account_id).await;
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
            drop(slot);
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
            let over_budget = started
                .elapsed()
                .checked_add(wait)
                .is_none_or(|at| at > self.policy.budget);
            if attempt >= self.policy.retries || over_budget {
                return SendOutcome::Failed;
            }
            tokio::time::sleep(wait).await;
            attempt += 1;
            backoff = backoff.saturating_mul(2);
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

/// `Retry-After` in seconds, if the push service sent one, capped.
fn retry_after(response: &reqwest::Response) -> Option<Duration> {
    response
        .headers()
        .get(reqwest::header::RETRY_AFTER)?
        .to_str()
        .ok()?
        .trim()
        .parse::<u64>()
        .ok()
        .map(|secs| Duration::from_secs(secs.min(MAX_RETRY_AFTER_SECS)))
}

/// The longest `Retry-After` taken at its word; anything past the budget is
/// given up on anyway.
const MAX_RETRY_AFTER_SECS: u64 = 3600;
