//! What a notification says, and the headers it travels with.
//!
//! A notification names the bridge (as the person approved or renamed it,
//! which the server already holds in clear) and a count, or the version of a
//! newer bridge. Nothing from a note can reach one: the builders here take no
//! note, path or proposal, only a kind, a count, a bridge name and a tag.
//!
//! The payload is in the declarative Web Push shape, so a browser that shows
//! it without the app's service worker (Safari 18.4 and later) still can.

use std::time::Duration;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use icu_properties::{props::GeneralCategory, CodePointMapData};
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::routes::bridge::LATEST_BRIDGE_VERSION;

/// What a notification is about: a burst of agent work, or the bridge itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Kind {
    /// Proposals that wait in the review queue.
    Waiting,
    /// Writes to trusted notes that landed without review.
    Landed,
    /// A newer bridge is out than one the account uses.
    Update,
}

impl Kind {
    /// The name the service worker reads to pick where a tap goes.
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Waiting => "waiting",
            Kind::Landed => "landed",
            Kind::Update => "update",
        }
    }
}

/// One notification, encrypted per device by the sender.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushMessage {
    /// The JSON the browser decrypts.
    pub payload: String,
    /// How long a push service keeps it for a device that is offline.
    pub ttl: Duration,
    /// `Urgency`: `normal` or `low`.
    pub urgency: &'static str,
    /// `Topic`: a push service keeps only the newest push of one topic for a
    /// device that is offline. Derived from the tag, and opaque.
    pub topic: String,
    /// The notification's tag: one notification per tag on a device.
    pub tag: String,
}

/// The bridge's name when the server cannot find it, as the app says it.
pub const UNKNOWN_BRIDGE: &str = "a bridge";

const WAITING_TTL: Duration = Duration::from_secs(12 * 3600);
const LANDED_TTL: Duration = Duration::from_secs(6 * 3600);
/// Sent once for each version, so it outlasts a weekend with the device off.
const UPDATE_TTL: Duration = Duration::from_secs(3 * 24 * 3600);
/// A test notification that arrives much later only confuses.
const TEST_TTL: Duration = Duration::from_secs(10 * 60);

fn plural(n: i64, one: &'static str, many: &'static str) -> &'static str {
    if n == 1 {
        one
    } else {
        many
    }
}

/// A bridge's name as a notification shows it. An agent chooses its bridge's
/// name, so invisible format characters (bidirectional overrides, zero-width
/// joiners and the like, Unicode category Cf) are dropped and runs of white
/// space become one space: the name cannot reorder or hide the words around
/// it. The name is stored and shown elsewhere as given.
fn shown_name(bridge: &str) -> String {
    let categories = CodePointMapData::<GeneralCategory>::new();
    let kept: String = bridge
        .chars()
        .filter(|c| categories.get(*c) != GeneralCategory::Format)
        .collect();
    let name = kept.split_whitespace().collect::<Vec<_>>().join(" ");
    if name.is_empty() {
        UNKNOWN_BRIDGE.to_string()
    } else {
        name
    }
}

/// The title and body for a burst, as the app words its notices. An update is
/// the account's, whichever bridge showed it, so it names none; its body says
/// where to go, for a service worker too old to know where its tap leads.
pub fn burst_text(kind: Kind, count: i64, bridge: &str) -> (String, &'static str) {
    let bridge = shown_name(bridge);
    match kind {
        Kind::Waiting => (
            format!(
                "{count} {} from {bridge}",
                plural(count, "proposal", "proposals")
            ),
            "Waiting for your review.",
        ),
        Kind::Landed => (
            format!(
                "{count} {} from {bridge} saved",
                plural(count, "change", "changes")
            ),
            plural(
                count,
                "Saved to a trusted note without review. You can undo it in History.",
                "Saved to trusted notes without review. You can undo them in History.",
            ),
        ),
        Kind::Update => (
            format!("Superstow bridge {LATEST_BRIDGE_VERSION} is out"),
            "One of your bridges is older. To update it, open Settings, Agents, Bridges.",
        ),
    }
}

/// Where tapping a notification of this kind goes, in the app.
pub fn path_for(kind: Kind) -> &'static str {
    match kind {
        Kind::Waiting => "/reviewing",
        Kind::Landed => "/reviewing/history",
        Kind::Update => "/settings#bridges",
    }
}

/// The notification for a burst. `alert` is true for the first send of a
/// burst: later ones replace it on the device without a sound.
pub fn burst_message(
    public_url: &str,
    kind: Kind,
    count: i64,
    bridge: &str,
    tag: &str,
    alert: bool,
) -> PushMessage {
    let (title, body) = burst_text(kind, count, bridge);
    let (ttl, urgency) = match kind {
        Kind::Waiting => (WAITING_TTL, "normal"),
        Kind::Landed => (LANDED_TTL, "low"),
        Kind::Update => (UPDATE_TTL, "low"),
    };
    build(
        public_url,
        Shown {
            title: &title,
            body,
            path: path_for(kind),
            tag,
            kind: kind.as_str(),
            alert,
        },
        ttl,
        urgency,
    )
}

/// The notification the Settings button sends, to show push works here.
pub fn test_message(public_url: &str) -> PushMessage {
    build(
        public_url,
        Shown {
            title: "Notifications are on",
            body: "This is a test from Superstow.",
            path: "/settings#preferences",
            tag: "test",
            kind: "test",
            alert: true,
        },
        TEST_TTL,
        "low",
    )
}

struct Shown<'a> {
    title: &'a str,
    body: &'a str,
    path: &'static str,
    tag: &'a str,
    kind: &'static str,
    alert: bool,
}

fn build(public_url: &str, shown: Shown<'_>, ttl: Duration, urgency: &'static str) -> PushMessage {
    let payload = json!({
        "web_push": 8030,
        "notification": {
            "title": shown.title,
            "body": shown.body,
            "navigate": format!("{public_url}{}", shown.path),
            "tag": shown.tag,
            "silent": !shown.alert,
        },
        "superstow": { "kind": shown.kind, "renotify": shown.alert },
    });
    PushMessage {
        payload: payload.to_string(),
        ttl,
        urgency,
        topic: topic_for(shown.tag),
        tag: shown.tag.to_string(),
    }
}

/// A `Topic` header for a tag: 32 characters of the URL-safe alphabet, as
/// RFC 8030 allows, that say nothing of the tag.
fn topic_for(tag: &str) -> String {
    let digest = Sha256::digest(tag.as_bytes());
    URL_SAFE_NO_PAD.encode(digest)[..32].to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_title_names_the_bridge_and_counts_in_plain_words() {
        let cases = [
            (Kind::Waiting, 1, "dev-vps", "1 proposal from dev-vps"),
            (Kind::Waiting, 5, "dev-vps", "5 proposals from dev-vps"),
            (Kind::Landed, 1, "dev-vps", "1 change from dev-vps saved"),
            (Kind::Landed, 3, "dev-vps", "3 changes from dev-vps saved"),
            // An agent names its bridge: invisible formatting cannot reorder
            // or hide the words around the name.
            (
                Kind::Landed,
                3,
                "dev\u{202E}spv",
                "3 changes from devspv saved",
            ),
            (
                Kind::Waiting,
                1,
                "dev\u{200B}-\u{2066}vps",
                "1 proposal from dev-vps",
            ),
            (
                Kind::Waiting,
                2,
                " dev \u{3000}  vps ",
                "2 proposals from dev vps",
            ),
            (
                Kind::Waiting,
                2,
                "\u{202E}\u{FEFF}",
                "2 proposals from a bridge",
            ),
        ];
        for (kind, count, bridge, title) in cases {
            assert_eq!(burst_text(kind, count, bridge).0, title, "{bridge:?}");
        }
    }

    /// Every push is padded to one size, so the largest notification must
    /// fit it: the longest bridge name, in four-byte characters that JSON
    /// leaves as they are, a large count and a long app address.
    #[test]
    fn the_largest_notification_fits_the_padded_size() {
        let name = "\u{1F600}".repeat(64);
        let url = format!("https://{}.example", "a".repeat(200));
        let tag = format!("landed-pair_{}-{}", "x".repeat(64), u64::MAX);
        let message = burst_message(&url, Kind::Landed, i64::MAX, &name, &tag, true);
        assert!(
            message.payload.len() < superstow_crypto::webpush::PADDED_RECORD,
            "{} bytes",
            message.payload.len()
        );
    }

    #[test]
    fn the_topic_is_short_url_safe_and_follows_the_tag() {
        let topic = topic_for("waiting-pair_abc");
        assert_eq!(topic.len(), 32);
        assert!(topic
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
        assert!(!topic.contains("pair"));
        assert_eq!(topic, topic_for("waiting-pair_abc"));
        assert_ne!(topic, topic_for("waiting-pair_abd"));
    }
}
