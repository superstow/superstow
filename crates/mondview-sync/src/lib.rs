//! The relay wire: types, a client, and the apply routes.
//!
//! Auth, tenant selection and scheduling stay out. The server that mounts
//! these routes decides who the caller is, opens that caller's tenant engine,
//! and inserts [`AccountId`] and the [`Engine`](mondview_engine::Engine) into
//! the request extensions; the desktop decides when to push and pull. Both
//! ends of the exchange are described here so they cannot drift into two
//! readings of the same protocol.

#![forbid(unsafe_code)]

pub mod client;
pub mod handlers;
pub mod wire;

pub use client::{RelayClient, RelayClientError};
pub use handlers::{router, AccountId, PairingId};
pub use wire::{
    AckRequest, AckResponse, ProvisionRequest, ProvisionResponse, PullResponse, PushRequest,
    PushResponse, RelayStatus, WireNote,
};
