//! Per-folder settings. Two independent flags on the same row:
//!
//! - `auto_accept` — the trusted-folder review-queue bypass (an MCP proposal
//!   targeting the folder is committed without landing in the pending queue).
//! - `agent_readable` — whether a paired agent may read the folder at all.
//!
//! They are independent while a folder stays readable. Trusting a folder no
//! agent can see is refused a layer up; unsharing a folder turns trust off
//! there too, because a leftover auto-accept on an unreadable folder still
//! showed in the trusted list.
//!
//! Folder paths are plaintext server-side (the `notes.path` column is not
//! encrypted), so both are plain indexed lookups on the hot propose path.
//!
//! **The two flags resolve differently, and the difference is the point.**
//! Trust is one-directional: a row on `captures` covers `captures/2026-06`, and
//! there is no way to mark a folder explicitly untrusted because nobody needs
//! one. Sharing is two-directional: the whole reason to have it is holding one
//! sensitive child back from a shared parent, so `agent_readable` is a nullable
//! tri-state and the *nearest* ancestor holding an opinion wins.

use serde::{Deserialize, Serialize};
use sqlx::FromRow;

use crate::error::DbError;
use crate::pool::DbPool;

#[derive(Debug, Clone, FromRow, Serialize, Deserialize)]
pub struct FolderSettingRow {
    pub account_id: String,
    pub folder_path: String,
    /// SQLite has no bool; the column is `INTEGER CHECK (auto_accept IN (0,1))`.
    pub auto_accept: bool,
    /// Tri-state. `None` means this folder holds no opinion and resolution
    /// continues up the tree; `Some(false)` withholds it from agents even
    /// inside a shared parent.
    pub agent_readable: Option<bool>,
    pub created_at: String,
    pub updated_at: String,
}

/// Create or update a folder's settings. Keyed on `(account_id, folder_path)`.
pub async fn upsert(
    pool: &DbPool,
    account_id: &str,
    folder_path: &str,
    auto_accept: bool,
    now: &str,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO folder_settings (account_id, folder_path, auto_accept, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?) \
         ON CONFLICT(account_id, folder_path) \
         DO UPDATE SET auto_accept = excluded.auto_accept, updated_at = excluded.updated_at",
    )
    .bind(account_id)
    .bind(folder_path)
    .bind(auto_accept)
    .bind(now)
    .bind(now)
    .execute(pool)
    .await?;
    Ok(())
}

/// Remove a folder's settings. Returns `true` if a row was deleted.
pub async fn delete(pool: &DbPool, account_id: &str, folder_path: &str) -> Result<bool, DbError> {
    let result =
        sqlx::query("DELETE FROM folder_settings WHERE account_id = ? AND folder_path = ?")
            .bind(account_id)
            .bind(folder_path)
            .execute(pool)
            .await?;
    Ok(result.rows_affected() > 0)
}

/// All folder settings for an account, ordered by path.
pub async fn list_for_account(
    pool: &DbPool,
    account_id: &str,
) -> Result<Vec<FolderSettingRow>, DbError> {
    let rows = sqlx::query_as::<_, FolderSettingRow>(
        "SELECT * FROM folder_settings WHERE account_id = ? ORDER BY folder_path",
    )
    .bind(account_id)
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

/// Whether a note at `path` falls inside a trusted (auto-accept) folder.
///
/// A `None` path (unfiled note) is never trusted. Matching is longest-prefix
/// over the path's folder ancestry: the note `captures/2026-06/x` is trusted
/// if a row exists for `captures`, `captures/2026-06`, or the full path, with
/// `auto_accept = 1`. The lookup loads the account's trusted folders once and
/// matches in memory (an account has at most a handful of trusted folders).
pub async fn is_path_trusted(
    pool: &DbPool,
    account_id: &str,
    path: Option<&str>,
) -> Result<bool, DbError> {
    let Some(path) = path else {
        return Ok(false);
    };
    // Unsharing takes precedence: a leftover auto_accept row on a folder
    // agents cannot see must not auto-accept.
    let rules = list_agent_readable_rules(pool, account_id).await?;
    if !resolve_agent_readable(Some(path), &rules) {
        return Ok(false);
    }
    let trusted: Vec<String> = sqlx::query_scalar(
        "SELECT folder_path FROM folder_settings \
         WHERE account_id = ? AND auto_accept = 1",
    )
    .bind(account_id)
    .fetch_all(pool)
    .await?;
    Ok(path_has_trusted_prefix(path, &trusted))
}

/// Whether `folder` is `path` itself or one of its ancestors.
///
/// The `/` requirement is what stops a sibling that merely shares a prefix
/// string from matching: `captures` covers `captures/x` but not
/// `captures-archive/x`. Both flags resolve through this, so the two can never
/// disagree about what "inside a folder" means.
fn folder_covers(folder: &str, path: &str) -> bool {
    path == folder
        || path
            .strip_prefix(folder)
            .is_some_and(|rest| rest.starts_with('/'))
}

/// Pure prefix-match helper (extracted for unit testing).
fn path_has_trusted_prefix(path: &str, trusted: &[String]) -> bool {
    trusted
        .iter()
        .any(|folder| folder_covers(folder.as_str(), path))
}

/// A folder that holds an opinion about agent readability.
///
/// Only rows with a non-null `agent_readable` are rules; the rest are
/// auto-accept settings that happen to live on the same table.
#[derive(Debug, Clone, FromRow)]
pub struct AgentReadableRule {
    pub folder_path: String,
    pub agent_readable: bool,
}

/// Set, clear or invert a folder's agent-readable opinion.
///
/// `None` removes the opinion rather than withholding the folder, so the
/// setting falls back to whatever an ancestor says. That is a different thing
/// from `Some(false)`, which withholds it even inside a shared parent, and the
/// interface has to keep them distinct.
///
/// Touches only its own column: a folder's trust setting and its sharing
/// setting are independent, and writing one must never silently reset the
/// other.
pub async fn set_agent_readable(
    pool: &DbPool,
    account_id: &str,
    folder_path: &str,
    agent_readable: Option<bool>,
    now: &str,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO folder_settings \
         (account_id, folder_path, auto_accept, agent_readable, created_at, updated_at) \
         VALUES (?, ?, 0, ?, ?, ?) \
         ON CONFLICT(account_id, folder_path) \
         DO UPDATE SET agent_readable = excluded.agent_readable, \
                       updated_at = excluded.updated_at",
    )
    .bind(account_id)
    .bind(folder_path)
    .bind(agent_readable)
    .bind(now)
    .bind(now)
    .execute(pool)
    .await?;
    Ok(())
}

/// Every folder for this account that holds an agent-readable opinion.
///
/// Loaded once and resolved in memory, like the trusted-folder lookup: an
/// account has a handful of these, and a query per note read would be the wrong
/// shape for a filter that runs over every row of a listing.
pub async fn list_agent_readable_rules(
    pool: &DbPool,
    account_id: &str,
) -> Result<Vec<AgentReadableRule>, DbError> {
    let rows = sqlx::query_as::<_, AgentReadableRule>(
        "SELECT folder_path, agent_readable FROM folder_settings \
         WHERE account_id = ? AND agent_readable IS NOT NULL",
    )
    .bind(account_id)
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

/// Whether an agent may read a note at `path`. **Nearest ancestor wins.**
///
/// Among the rules covering `path`, the one with the longest folder path
/// decides, so an explicitly-withheld child overrides a shared parent and a
/// shared grandchild overrides a withheld parent. With no rule above it at all,
/// a note is unshared: absence of a decision is a refusal, never a permission.
///
/// An unfiled note (`None`) is never readable. It sits in no folder, so no
/// folder can have shared it, and defaulting the other way would make "share a
/// folder" quietly mean "share a folder and everything homeless".
pub fn resolve_agent_readable(path: Option<&str>, rules: &[AgentReadableRule]) -> bool {
    let Some(path) = path else {
        return false;
    };
    rules
        .iter()
        .filter(|rule| folder_covers(&rule.folder_path, path))
        .max_by_key(|rule| rule.folder_path.len())
        .is_some_and(|rule| rule.agent_readable)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pool::test_pool;

    async fn pool_with_account(account_id: &str) -> DbPool {
        let pool = test_pool().await;
        sqlx::query(
            "INSERT INTO accounts (account_id, passphrase_hash, kdf_params, created_at) \
             VALUES (?, 'hash', '{}', '2026-06-13T00:00:00Z')",
        )
        .bind(account_id)
        .execute(&pool)
        .await
        .unwrap();
        pool
    }

    #[test]
    fn prefix_match_semantics() {
        let trusted = vec!["captures".to_string(), "work/notes".to_string()];
        assert!(path_has_trusted_prefix("captures", &trusted));
        assert!(path_has_trusted_prefix("captures/2026-06/x", &trusted));
        assert!(path_has_trusted_prefix("work/notes/deep/here", &trusted));
        // Sibling that merely shares a prefix string is NOT trusted.
        assert!(!path_has_trusted_prefix("captures-archive/x", &trusted));
        assert!(!path_has_trusted_prefix("work", &trusted));
        assert!(!path_has_trusted_prefix("other/x", &trusted));
    }

    fn rule(folder: &str, readable: bool) -> AgentReadableRule {
        AgentReadableRule {
            folder_path: folder.to_string(),
            agent_readable: readable,
        }
    }

    /// The default the whole opt-in model rests on. A vault that has never been
    /// configured shares nothing, so forgetting to set anything cannot disclose.
    #[test]
    fn nothing_is_readable_without_a_rule() {
        assert!(!resolve_agent_readable(Some("work/notes/x"), &[]));
        assert!(!resolve_agent_readable(
            Some("private/x"),
            &[rule("work", true)]
        ));
    }

    #[test]
    fn a_shared_folder_covers_its_descendants() {
        let rules = [rule("work", true)];
        assert!(resolve_agent_readable(Some("work"), &rules));
        assert!(resolve_agent_readable(Some("work/notes"), &rules));
        assert!(resolve_agent_readable(Some("work/notes/deep/x"), &rules));
    }

    /// The case the tri-state exists for: one sensitive child must not force
    /// unsharing the parent.
    #[test]
    fn a_withheld_child_overrides_a_shared_parent() {
        let rules = [rule("work", true), rule("work/salaries", false)];
        assert!(resolve_agent_readable(Some("work/notes/x"), &rules));
        assert!(!resolve_agent_readable(Some("work/salaries"), &rules));
        assert!(!resolve_agent_readable(
            Some("work/salaries/2026/x"),
            &rules
        ));
    }

    /// And the same rule in the other direction, which a one-directional model
    /// like trust could not express at all.
    #[test]
    fn a_shared_grandchild_overrides_a_withheld_parent() {
        let rules = [
            rule("work", true),
            rule("work/salaries", false),
            rule("work/salaries/public-bands", true),
        ];
        assert!(!resolve_agent_readable(Some("work/salaries/x"), &rules));
        assert!(resolve_agent_readable(
            Some("work/salaries/public-bands/x"),
            &rules
        ));
    }

    /// Nearest-ancestor-wins must not degrade into first-match-wins, so the
    /// answer cannot depend on the order rows come back from the database.
    #[test]
    fn resolution_does_not_depend_on_rule_order() {
        let near_first = [rule("work/salaries", false), rule("work", true)];
        let far_first = [rule("work", true), rule("work/salaries", false)];
        assert_eq!(
            resolve_agent_readable(Some("work/salaries/x"), &near_first),
            resolve_agent_readable(Some("work/salaries/x"), &far_first)
        );
        assert!(!resolve_agent_readable(
            Some("work/salaries/x"),
            &near_first
        ));
    }

    /// A sibling that merely starts with the same characters is a different
    /// folder. Getting this wrong would share `work-private` along with `work`.
    #[test]
    fn a_prefix_sibling_is_not_inside_the_shared_folder() {
        let rules = [rule("work", true)];
        assert!(!resolve_agent_readable(Some("work-private/x"), &rules));
        assert!(!resolve_agent_readable(Some("workshop"), &rules));
    }

    /// An unfiled note sits in no folder, so no folder can have shared it.
    #[test]
    fn an_unfiled_note_is_never_readable() {
        assert!(!resolve_agent_readable(None, &[rule("work", true)]));
    }

    #[test]
    fn a_withheld_rule_with_no_shared_ancestor_is_still_unreadable() {
        assert!(!resolve_agent_readable(
            Some("work/x"),
            &[rule("work", false)]
        ));
    }

    /// The two flags share a row and must not overwrite each other: sharing a
    /// folder must not silently trust it, and trusting one must not silently
    /// share it.
    #[tokio::test]
    async fn the_two_flags_are_independent_on_one_row() {
        let pool = pool_with_account("ACRN-IND").await;
        let t = "2026-09-03T00:00:00Z";

        upsert(&pool, "ACRN-IND", "work", true, t).await.unwrap();
        set_agent_readable(&pool, "ACRN-IND", "work", Some(true), t)
            .await
            .unwrap();

        let rows = list_for_account(&pool, "ACRN-IND").await.unwrap();
        assert_eq!(rows.len(), 1, "one folder, one row");
        assert!(rows[0].auto_accept, "sharing must not clear trust");
        assert_eq!(rows[0].agent_readable, Some(true));

        // Writing trust again must not disturb the sharing opinion.
        upsert(&pool, "ACRN-IND", "work", false, t).await.unwrap();
        let rows = list_for_account(&pool, "ACRN-IND").await.unwrap();
        assert!(!rows[0].auto_accept);
        assert_eq!(
            rows[0].agent_readable,
            Some(true),
            "clearing trust must not unshare the folder"
        );
    }

    /// Clearing an opinion is not the same as withholding: the folder goes back
    /// to inheriting, rather than being pinned closed.
    #[tokio::test]
    async fn clearing_an_opinion_falls_back_to_the_ancestor() {
        let pool = pool_with_account("ACRN-CLR").await;
        let t = "2026-09-03T00:00:00Z";

        set_agent_readable(&pool, "ACRN-CLR", "work", Some(true), t)
            .await
            .unwrap();
        set_agent_readable(&pool, "ACRN-CLR", "work/salaries", Some(false), t)
            .await
            .unwrap();
        let rules = list_agent_readable_rules(&pool, "ACRN-CLR").await.unwrap();
        assert!(!resolve_agent_readable(Some("work/salaries/x"), &rules));

        set_agent_readable(&pool, "ACRN-CLR", "work/salaries", None, t)
            .await
            .unwrap();
        let rules = list_agent_readable_rules(&pool, "ACRN-CLR").await.unwrap();
        assert_eq!(rules.len(), 1, "a cleared opinion is not a rule");
        assert!(resolve_agent_readable(Some("work/salaries/x"), &rules));
    }

    /// Sharing is per account, like everything else on this table.
    #[tokio::test]
    async fn rules_do_not_cross_accounts() {
        let pool = pool_with_account("ACRN-ONE").await;
        sqlx::query(
            "INSERT INTO accounts (account_id, passphrase_hash, kdf_params, created_at) \
             VALUES ('ACRN-TWO', 'hash', '{}', '2026-09-03T00:00:00Z')",
        )
        .execute(&pool)
        .await
        .unwrap();

        set_agent_readable(
            &pool,
            "ACRN-ONE",
            "work",
            Some(true),
            "2026-09-03T00:00:00Z",
        )
        .await
        .unwrap();

        let theirs = list_agent_readable_rules(&pool, "ACRN-TWO").await.unwrap();
        assert!(theirs.is_empty());
        assert!(!resolve_agent_readable(Some("work/x"), &theirs));
    }

    #[tokio::test]
    async fn upsert_list_delete_roundtrip() {
        let pool = pool_with_account("ACRN-FS").await;

        upsert(&pool, "ACRN-FS", "captures", true, "2026-06-13T00:00:00Z")
            .await
            .unwrap();
        // Upsert again flips the flag.
        upsert(&pool, "ACRN-FS", "captures", false, "2026-06-13T00:01:00Z")
            .await
            .unwrap();
        let rows = list_for_account(&pool, "ACRN-FS").await.unwrap();
        assert_eq!(rows.len(), 1);
        assert!(!rows[0].auto_accept);

        upsert(&pool, "ACRN-FS", "captures", true, "2026-06-13T00:02:00Z")
            .await
            .unwrap();
        assert!(
            !is_path_trusted(&pool, "ACRN-FS", Some("captures/x"))
                .await
                .unwrap(),
            "trust without sharing does not auto-accept"
        );
        set_agent_readable(
            &pool,
            "ACRN-FS",
            "captures",
            Some(true),
            "2026-06-13T00:02:00Z",
        )
        .await
        .unwrap();
        assert!(is_path_trusted(&pool, "ACRN-FS", Some("captures/x"))
            .await
            .unwrap());
        assert!(!is_path_trusted(&pool, "ACRN-FS", Some("elsewhere/x"))
            .await
            .unwrap());
        assert!(!is_path_trusted(&pool, "ACRN-FS", None).await.unwrap());

        assert!(delete(&pool, "ACRN-FS", "captures").await.unwrap());
        assert!(list_for_account(&pool, "ACRN-FS").await.unwrap().is_empty());
    }
}
