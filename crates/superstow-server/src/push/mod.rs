//! Web Push: a system notification on a person's devices, with the app
//! closed, when an agent proposes something that waits for review or writes
//! something that lands without it.
//!
//! - [`PushConfig`]: the server's VAPID key and where notifications link to,
//!   from the environment. Without a key, push is off.
//! - [`message`]: what a notification says. It names the bridge and a count,
//!   never anything from a note.
//! - [`dispatcher`]: hears the same events the realtime connection gets and
//!   turns a burst of agent work into one notification per device.
//! - [`sender`]: encrypts a notification for one browser and posts it to that
//!   browser's push service.
//! - [`presence`]: which sessions have the app open and in front, so they are
//!   not notified of what they can already see.

pub mod dispatcher;
pub mod message;
pub mod presence;
pub mod sender;

use std::sync::Arc;
use std::time::Duration;

use superstow_crypto::webpush::VapidKey;

use crate::rate_limit::RateLimiter;

pub use dispatcher::{Clock, Dispatcher, ManualClock, SystemClock};
pub use message::{Kind, PushMessage};
pub use presence::Presence;
pub use sender::{HttpSender, PushSender, SendOutcome};

/// How the server sends notifications: its key, the contact the push services
/// see, and the app's address, which notifications link into.
#[derive(Debug, Clone)]
pub struct PushConfig {
    pub key: VapidKey,
    /// `mailto:` or `https:`: who a push service contacts about the sends.
    pub subject: String,
    /// The web app's origin, without a trailing slash.
    pub public_url: String,
}

/// Why push is off, for the line the server prints at start.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PushOff {
    /// `VAPID_PRIVATE_KEY` is not set: a server that sends no notifications.
    NoKey,
    /// `VAPID_PRIVATE_KEY` is set but is not a key.
    BadKey,
    /// Notifications link into the app, and `PUBLIC_URL` says where it is.
    NoPublicUrl,
    /// `VAPID_SUBJECT` is neither a `mailto:` nor an `https:` address.
    BadSubject,
}

impl PushConfig {
    /// Read the configuration from the environment (see [`Self::from_vars`]).
    pub fn from_env() -> Result<Self, PushOff> {
        Self::from_vars(|name| std::env::var(name).ok())
    }

    /// Read the configuration through `lookup`, or say why push is off.
    /// `VAPID_PRIVATE_KEY` is the key's private half; `VAPID_SUBJECT` the
    /// contact, defaulting to `PUBLIC_URL`, which is required.
    pub fn from_vars(lookup: impl Fn(&str) -> Option<String>) -> Result<Self, PushOff> {
        let var = |name: &str| {
            lookup(name)
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        };
        let key = var("VAPID_PRIVATE_KEY").ok_or(PushOff::NoKey)?;
        let key = VapidKey::from_private(&key).map_err(|_| PushOff::BadKey)?;
        let public_url = var("PUBLIC_URL")
            .map(|u| u.trim_end_matches('/').to_string())
            .filter(|u| u.starts_with("https://") || u.starts_with("http://"))
            .ok_or(PushOff::NoPublicUrl)?;
        let subject = var("VAPID_SUBJECT").unwrap_or_else(|| public_url.clone());
        if !(subject.starts_with("mailto:") || subject.starts_with("https://")) {
            return Err(PushOff::BadSubject);
        }
        Ok(Self {
            key,
            subject,
            public_url,
        })
    }
}

/// The line the server prints at start: whether push is on, and if not, why.
/// It names variables, never their values.
pub fn push_status_line(setup: &Result<PushConfig, PushOff>) -> String {
    match setup {
        Ok(_) => "push: on".into(),
        Err(PushOff::NoKey) => "push: off (no VAPID_PRIVATE_KEY)".into(),
        Err(PushOff::BadKey) => {
            "push: OFF, VAPID_PRIVATE_KEY is not a P-256 private key (32 bytes, base64url)".into()
        }
        Err(PushOff::NoPublicUrl) => {
            "push: OFF, PUBLIC_URL (the web app's address) is missing or not a URL".into()
        }
        Err(PushOff::BadSubject) => {
            "push: OFF, VAPID_SUBJECT must be a mailto: or https: address".into()
        }
    }
}

/// Test notifications a session may ask for, per minute.
const TESTS_PER_MINUTE: u32 = 5;
/// Subscription saves a session may make, per minute: turning on, the two
/// switches, and the resend after an unlock.
const SAVES_PER_MINUTE: u32 = 10;

/// Push as the routes see it: on, with its configuration and a way to send.
pub struct PushService {
    pub config: Arc<PushConfig>,
    pub sender: Arc<dyn PushSender>,
    /// Test notifications per session.
    pub test_limiter: RateLimiter<String>,
    /// Subscription saves per session.
    pub save_limiter: RateLimiter<String>,
}

impl PushService {
    pub fn new(config: Arc<PushConfig>, sender: Arc<dyn PushSender>) -> Self {
        Self {
            config,
            sender,
            test_limiter: RateLimiter::new(TESTS_PER_MINUTE, Duration::from_secs(60)),
            save_limiter: RateLimiter::new(SAVES_PER_MINUTE, Duration::from_secs(60)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn push_is_on_only_with_a_key_and_the_apps_address() {
        let key = VapidKey::generate().private_key();
        type Vars<'a> = &'a [(&'a str, &'a str)];
        let cases: &[(Vars, Result<&str, PushOff>)] = &[
            (
                &[("PUBLIC_URL", "https://superstow.com")],
                Err(PushOff::NoKey),
            ),
            (
                &[
                    ("VAPID_PRIVATE_KEY", " "),
                    ("PUBLIC_URL", "https://superstow.com"),
                ],
                Err(PushOff::NoKey),
            ),
            (
                &[
                    ("VAPID_PRIVATE_KEY", "nonsense"),
                    ("PUBLIC_URL", "https://superstow.com"),
                ],
                Err(PushOff::BadKey),
            ),
            (&[("VAPID_PRIVATE_KEY", &key)], Err(PushOff::NoPublicUrl)),
            (
                &[
                    ("VAPID_PRIVATE_KEY", &key),
                    ("PUBLIC_URL", "https://superstow.com"),
                    ("VAPID_SUBJECT", "ops@superstow.com"),
                ],
                Err(PushOff::BadSubject),
            ),
            (
                &[
                    ("VAPID_PRIVATE_KEY", &key),
                    ("PUBLIC_URL", "https://superstow.com/"),
                ],
                Ok("https://superstow.com"),
            ),
            (
                &[
                    ("VAPID_PRIVATE_KEY", &key),
                    ("PUBLIC_URL", "https://superstow.com"),
                    ("VAPID_SUBJECT", "mailto:ops@superstow.com"),
                ],
                Ok("mailto:ops@superstow.com"),
            ),
        ];
        for (vars, expected) in cases {
            let setup = PushConfig::from_vars(|name| {
                vars.iter()
                    .find(|(n, _)| *n == name)
                    .map(|(_, v)| v.to_string())
            });
            assert_eq!(
                setup
                    .as_ref()
                    .map(|c| c.subject.as_str())
                    .map_err(Clone::clone),
                *expected,
                "{vars:?}"
            );
            let line = push_status_line(&setup);
            assert_eq!(line.starts_with("push: on"), expected.is_ok(), "{line}");
            assert!(
                !line.contains(&key),
                "the line names variables, never values"
            );
        }
    }
}
