//! The Tauri command surface.
//!
//! The account scope every command needs is resolved from the session, never
//! from the caller — see `AppState::account`.
//!
//! Commands mirror the frontend's plaintext `Transport` interface rather than
//! the HTTP routes, because that interface is the contract the webview already
//! depends on — which is what makes swapping the transport a one-line change.

pub mod drafts;
pub mod notes;
pub mod proposals;
pub mod search;
pub mod trust;
pub mod vault;

use mondview_engine::EngineError;
use serde::Serialize;
#[cfg(debug_assertions)]
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

use crate::keyholder::KeyError;

/// What a command can fail with, in the shape the frontend already handles.
///
/// The `code` is what the webview branches on; the message is for humans.
/// `Locked` is deliberately its own variant rather than a generic failure: the
/// frontend routes it to the unlock screen, exactly as the web transport routes
/// its own locked error.
///
/// **Every variant carrying data must be a STRUCT variant.** An internally
/// tagged enum (`tag = "code"`) can only merge its tag into a map, so a newtype
/// variant wrapping a `String` fails at serialise time with "cannot serialize
/// tagged newtype variant" — the error never reaches the webview at all, which
/// is worse than an unhelpful one. The tests below pin the wire shape of every
/// variant so that failure mode cannot return.
#[derive(Debug, Serialize, thiserror::Error)]
#[serde(tag = "code", rename_all = "snake_case")]
pub enum CommandError {
    /// The vault is locked; no key is held.
    #[error("the vault is locked")]
    Locked,
    /// The requested thing does not exist, or is not this account's.
    #[error("{message}")]
    NotFound { message: String },
    /// The caller's input was rejected before anything was written.
    #[error("{message}")]
    InvalidInput { message: String },
    /// A write lost an optimistic-concurrency check. `details` carries the
    /// engine's structured conflict payload (the current head, typically), which
    /// the review UI needs to offer a reload — dropping it would leave the user
    /// with a dead end.
    #[error("{message}")]
    Conflict {
        message: String,
        details: serde_json::Value,
    },
    /// Sealing or unsealing failed. Never carries key material or ciphertext.
    #[error("{message}")]
    Decrypt { message: String },
    /// Anything else. The detail is deliberately coarse — internal errors do not
    /// travel to the webview in a form that describes the storage layer.
    #[error("{message}")]
    Internal { message: String },
}

/// Current UTC time, RFC 3339 — the format every row in this vault stores.
///
/// Only the debug-only proposal seeder builds rows by hand; every real write
/// goes through the engine, which stamps its own timestamps.
#[cfg(debug_assertions)]
pub fn now_iso() -> String {
    OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .expect("Rfc3339 formatting is infallible")
}

impl CommandError {
    /// Constructors, so call sites stay as terse as the newtype variants were.
    pub fn not_found(message: impl Into<String>) -> Self {
        Self::NotFound {
            message: message.into(),
        }
    }

    pub fn invalid_input(message: impl Into<String>) -> Self {
        Self::InvalidInput {
            message: message.into(),
        }
    }

    pub fn decrypt(message: impl Into<String>) -> Self {
        Self::Decrypt {
            message: message.into(),
        }
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::Internal {
            message: message.into(),
        }
    }
}

impl From<KeyError> for CommandError {
    fn from(e: KeyError) -> Self {
        match e {
            KeyError::Locked => Self::Locked,
            KeyError::Derivation(m) => Self::invalid_input(m),
        }
    }
}

impl From<EngineError> for CommandError {
    fn from(e: EngineError) -> Self {
        match e {
            EngineError::NotFound(m) => Self::not_found(m),
            EngineError::InvalidInput(m) => Self::invalid_input(m),
            EngineError::Conflict { message, details } => Self::Conflict { message, details },
            EngineError::NotAuthorized(m) => Self::not_found(m),
            // Storage and serialisation failures collapse: the webview gets a
            // stable signal, not a description of the database.
            other => Self::internal(other.to_string()),
        }
    }
}

impl From<mondview_core::EnvelopeError> for CommandError {
    fn from(e: mondview_core::EnvelopeError) -> Self {
        // The envelope error codes describe *why* a decrypt failed (wrong key,
        // tampered ciphertext, malformed input) and the review UI already
        // renders them, so the code is preserved rather than flattened.
        Self::decrypt(format!("{e:?}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Pins the exact JSON every variant produces.
    ///
    /// This is the guard that was missing: the four data-carrying variants were
    /// newtypes, and `serde_json` *errors* on a tagged newtype wrapping a string
    /// rather than producing an object. Nothing asserted the wire shape, so four
    /// of six error paths silently never reached the webview.
    #[test]
    fn every_variant_serialises_to_a_code_and_message() {
        let cases = [
            (CommandError::Locked, "locked", None),
            (
                CommandError::not_found("no such note"),
                "not_found",
                Some("no such note"),
            ),
            (
                CommandError::invalid_input("bad passphrase"),
                "invalid_input",
                Some("bad passphrase"),
            ),
            (
                CommandError::decrypt("could not open"),
                "decrypt",
                Some("could not open"),
            ),
            (
                CommandError::internal("storage failed"),
                "internal",
                Some("storage failed"),
            ),
        ];

        for (err, code, message) in cases {
            let value = serde_json::to_value(&err)
                .unwrap_or_else(|e| panic!("{code} must serialise, got {e}"));
            assert_eq!(value["code"], code);
            match message {
                Some(m) => assert_eq!(value["message"], m, "{code} carries its message"),
                // `Locked` needs no message: the frontend routes on the code.
                None => assert!(value.get("message").is_none()),
            }
        }
    }

    #[test]
    fn a_conflict_carries_its_structured_details() {
        let err = CommandError::Conflict {
            message: "the note moved on".into(),
            details: serde_json::json!({ "current_head": "op-9" }),
        };
        let value = serde_json::to_value(&err).expect("conflict must serialise");
        assert_eq!(value["code"], "conflict");
        assert_eq!(value["message"], "the note moved on");
        // The review UI needs the payload to offer a reload rather than a dead end.
        assert_eq!(value["details"]["current_head"], "op-9");
    }
}
