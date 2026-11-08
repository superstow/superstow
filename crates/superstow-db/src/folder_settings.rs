//! Agent access rules: one level per folder or per note.
//!
//! - `private` — agents cannot see it.
//! - `shared` — agents read it; what they write goes to the review queue.
//! - `trusted` — agents read it and their writes land directly (deletes and
//!   stale edits still go to review, and the hourly cap still applies; those
//!   checks live a layer up).
//!
//! **Rules are keyed on a folder path or on a single note path**, and `kind`
//! says which. A folder rule covers itself and everything beneath it; a file
//! rule covers exactly its own path. Both live on this table and resolve
//! through one function, because two implementations of nearest-covering-wins
//! would eventually disagree, and a disagreement here is a disclosure.
//!
//! **The nearest rule wins, in either direction.** The reason to have rules at
//! all is the exception: one private note inside a trusted folder, one shared
//! note inside a private one. No covering rule means private, and an unfiled
//! note is always private.
//!
//! Folder paths are plaintext server-side (the `notes.path` column is not
//! encrypted), so these are plain indexed lookups on the hot propose path.

use serde::{Deserialize, Serialize};
use sqlx::FromRow;

use crate::error::DbError;
use crate::pool::DbPool;

/// What a rule is attached to.
///
/// The distinction is only about reach: a folder rule covers its subtree, a
/// file rule covers one path. Everything else -- the level, the nearest-wins
/// resolution, the storage -- is shared.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuleKind {
    Folder,
    File,
}

impl RuleKind {
    /// The stored spelling. The column is TEXT with a CHECK constraint, so this
    /// and the migration have to agree.
    pub fn as_str(self) -> &'static str {
        match self {
            RuleKind::Folder => "folder",
            RuleKind::File => "file",
        }
    }
}

impl From<String> for RuleKind {
    /// Anything unrecognised reads as a folder rule. It cannot happen while the
    /// CHECK constraint holds; this only decides what a corrupted row does.
    fn from(raw: String) -> Self {
        if raw == "file" {
            RuleKind::File
        } else {
            RuleKind::Folder
        }
    }
}

/// How far agents may go with what a rule covers. Ordered: each level grants
/// everything the one below it does.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Access {
    Private,
    Shared,
    Trusted,
}

impl Access {
    /// The stored spelling, matching the column's CHECK constraint.
    pub fn as_str(self) -> &'static str {
        match self {
            Access::Private => "private",
            Access::Shared => "shared",
            Access::Trusted => "trusted",
        }
    }
}

impl From<String> for Access {
    /// Anything unrecognised reads as private: a corrupted row must never
    /// widen what agents can see.
    fn from(raw: String) -> Self {
        match raw.as_str() {
            "shared" => Access::Shared,
            "trusted" => Access::Trusted,
            _ => Access::Private,
        }
    }
}

#[derive(Debug, Clone, FromRow, Serialize, Deserialize)]
pub struct FolderSettingRow {
    pub account_id: String,
    pub folder_path: String,
    #[sqlx(try_from = "String")]
    pub access: Access,
    /// Whether `folder_path` is a folder or a single note path.
    #[sqlx(try_from = "String")]
    pub kind: RuleKind,
    pub created_at: String,
    pub updated_at: String,
}

/// One rule, as resolution needs it.
#[derive(Debug, Clone, FromRow)]
pub struct AccessRule {
    /// The rule key: a folder path, or a note path when `kind` is `File`.
    pub folder_path: String,
    #[sqlx(try_from = "String")]
    pub access: Access,
    #[sqlx(try_from = "String")]
    pub kind: RuleKind,
}

/// Every rule for this account.
///
/// Loaded once and resolved in memory: an account has a handful of these, and
/// a query per note would be the wrong shape for a filter that runs over every
/// row of a listing.
pub async fn list_access_rules(
    pool: &DbPool,
    account_id: &str,
) -> Result<Vec<AccessRule>, DbError> {
    let rows = sqlx::query_as::<_, AccessRule>(
        "SELECT folder_path, access, kind FROM folder_settings WHERE account_id = ?",
    )
    .bind(account_id)
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

/* ─────────────────────── rule cascades ───────────────────────── */

#[cfg(test)]
mod tests {
    /// Migration 027, run against the table shape it replaces: each old
    /// combination of the two flags lands on the level the spec gives it.
    #[tokio::test]
    async fn the_backfill_maps_each_old_combination() {
        use sqlx::sqlite::SqlitePoolOptions;
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::raw_sql(
            "CREATE TABLE accounts (account_id TEXT PRIMARY KEY) STRICT;
             INSERT INTO accounts VALUES ('A');
             CREATE TABLE folder_settings (
                 account_id TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
                 folder_path TEXT NOT NULL,
                 auto_accept INTEGER NOT NULL DEFAULT 0 CHECK (auto_accept IN (0, 1)),
                 created_at TEXT NOT NULL,
                 updated_at TEXT NOT NULL,
                 agent_readable INTEGER CHECK (agent_readable IS NULL OR agent_readable IN (0, 1)),
                 kind TEXT NOT NULL DEFAULT 'folder' CHECK (kind IN ('folder', 'file')),
                 PRIMARY KEY (account_id, folder_path)
             ) STRICT;
             INSERT INTO folder_settings VALUES
                 ('A', 'withheld',         0, 't', 't', 0,    'folder'),
                 ('A', 'withheld-trusted', 1, 't', 't', 0,    'file'),
                 ('A', 'shared',           0, 't', 't', 1,    'folder'),
                 ('A', 'shared-trusted',   1, 't', 't', 1,    'folder'),
                 ('A', 'trust-only',       1, 't', 't', NULL, 'folder'),
                 ('A', 'said-nothing',     0, 't', 't', NULL, 'folder');",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::raw_sql(include_str!("../migrations/027_agent_access_level.sql"))
            .execute(&pool)
            .await
            .unwrap();

        let rows: Vec<(String, String, String)> = sqlx::query_as(
            "SELECT folder_path, access, kind FROM folder_settings ORDER BY folder_path",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        let got: Vec<(&str, &str, &str)> = rows
            .iter()
            .map(|(p, a, k)| (p.as_str(), a.as_str(), k.as_str()))
            .collect();
        assert_eq!(
            got,
            [
                ("shared", "shared", "folder"),
                ("shared-trusted", "trusted", "folder"),
                ("trust-only", "trusted", "folder"),
                ("withheld", "private", "folder"),
                ("withheld-trusted", "private", "file"),
            ],
            "and the row that said nothing is gone"
        );
    }
}
