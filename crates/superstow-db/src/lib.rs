//! SQLite persistence layer for superstow.
//!
//! Every public CRUD function takes a `&DbPool` (sqlx [`sqlx::SqlitePool`])
//! and returns [`Result<_, DbError>`]. All timestamps are ISO 8601 strings
//! (lexicographic order matches chronological order). JSON-shaped columns
//! are stored as TEXT containing valid JSON; callers parse/serialise at
//! the boundary so the db layer stays decoupled from wire-type shapes.
//!
//! ## Ownership invariant
//!
//! Every per-entity read/update/delete takes `account_id` as a parameter
//! and gates the WHERE clause on it. Callers cannot accidentally reach
//! another account's row without actively passing the wrong account_id.
//! INSERT functions trust the caller-provided `account_id` field on the
//! row — the server-layer auth middleware sets it.
//!
//! ## Query checking
//!
//! Queries use the runtime [`sqlx::query_as`] form rather than the
//! compile-time `query_as!` macro. Switching to offline-mode compile-time
//! checking is a follow-up: it requires `cargo sqlx prepare`, a committed
//! `.sqlx/` directory, and an extra step in CI. Tests cover the same
//! ground (column-name / type mismatches blow up the first test that
//! touches the row).
//!
//! ## Migrations
//!
//! [`run_migrations`] applies all files in `migrations/*.sql` ordered by
//! filename prefix. The set is embedded at compile time via
//! `sqlx::migrate!`, so adding a new migration file requires a rebuild.
//! [`pending_migrations`] lists the ones a database has not applied yet
//! without changing it.

#![forbid(unsafe_code)]

// First, so its macro is in scope in every module below.
#[macro_use]
mod sql;

pub mod accounts;
pub mod auth_failures;
pub mod billing;
pub mod bridges;
pub mod devices;
pub mod error;
pub mod events;
pub mod folder_settings;
pub mod folders;
pub mod history;
pub mod key_wraps;
pub mod notes;
pub mod ops;
pub mod pairings;
pub mod pool;
pub mod proposals;
pub mod push_subscriptions;
pub mod sealed;
pub mod server_secrets;
pub mod sessions;
pub mod snapshots;
pub mod trash;
pub mod types;

pub use error::DbError;
pub use pool::{
    begin, connect, connect_read_only, pending_migrations, ping, run_migrations, DbPool,
    PendingMigration,
};
pub use types::{AccountStatus, ProposalStatus};
