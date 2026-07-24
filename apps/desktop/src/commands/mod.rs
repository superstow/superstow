//! The Tauri command surface.
//!
//! NOT YET REGISTERED with Tauri. Every command needs an account scope, and on
//! a local-first vault that scope comes from the local identity — which is the
//! next spec. Registering these now would mean either taking the account id
//! from the webview (the one thing an adapter must never do) or inventing a
//! resolution that identity will immediately replace. The logic is complete and
//! tested; only the wiring waits.
#![allow(
    dead_code,
    reason = "registered with Tauri once local identity supplies the account scope"
)]
//!
//! Commands mirror the frontend's plaintext `Transport` interface rather than
//! the HTTP routes, because that interface is the contract the webview already
//! depends on — which is what makes swapping the transport a one-line change.

pub mod notes;
pub mod vault;

use mondview_engine::EngineError;
use serde::Serialize;

use crate::keyholder::KeyError;

/// What a command can fail with, in the shape the frontend already handles.
///
/// The `code` is what the webview branches on; the message is for humans.
/// `Locked` is deliberately its own variant rather than a generic failure: the
/// frontend routes it to the unlock screen, exactly as the web transport routes
/// its own locked error.
#[derive(Debug, Serialize)]
#[serde(tag = "code", rename_all = "snake_case")]
pub enum CommandError {
    /// The vault is locked; no key is held.
    Locked,
    /// The requested thing does not exist, or is not this account's.
    NotFound(String),
    /// The caller's input was rejected before anything was written.
    InvalidInput(String),
    /// A write lost an optimistic-concurrency check. `details` carries the
    /// engine's structured conflict payload (the current head, typically), which
    /// the review UI needs to offer a reload — dropping it would leave the user
    /// with a dead end.
    Conflict {
        message: String,
        details: serde_json::Value,
    },
    /// Sealing or unsealing failed. Never carries key material or ciphertext.
    Decrypt(String),
    /// Anything else. The detail is deliberately coarse — internal errors do not
    /// travel to the webview in a form that describes the storage layer.
    Internal(String),
}

impl std::fmt::Display for CommandError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Locked => write!(f, "the vault is locked"),
            Self::Conflict { message, .. } => write!(f, "{message}"),
            Self::NotFound(m) | Self::InvalidInput(m) | Self::Decrypt(m) | Self::Internal(m) => {
                write!(f, "{m}")
            }
        }
    }
}

impl std::error::Error for CommandError {}

impl From<KeyError> for CommandError {
    fn from(e: KeyError) -> Self {
        match e {
            KeyError::Locked => Self::Locked,
            KeyError::Derivation(m) => Self::InvalidInput(m),
        }
    }
}

impl From<EngineError> for CommandError {
    fn from(e: EngineError) -> Self {
        match e {
            EngineError::NotFound(m) => Self::NotFound(m),
            EngineError::InvalidInput(m) => Self::InvalidInput(m),
            EngineError::Conflict { message, details } => Self::Conflict { message, details },
            EngineError::NotAuthorized(m) => Self::NotFound(m),
            // Storage and serialisation failures collapse: the webview gets a
            // stable signal, not a description of the database.
            other => Self::Internal(other.to_string()),
        }
    }
}

impl From<mondview_core::EnvelopeError> for CommandError {
    fn from(e: mondview_core::EnvelopeError) -> Self {
        // The envelope error codes describe *why* a decrypt failed (wrong key,
        // tampered ciphertext, malformed input) and the review UI already
        // renders them, so the code is preserved rather than flattened.
        Self::Decrypt(format!("{e:?}"))
    }
}
