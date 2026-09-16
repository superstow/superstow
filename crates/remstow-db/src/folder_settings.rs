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
//! **Rules are keyed on a folder path or on a single note path**, and `kind`
//! says which. A folder rule covers itself and everything beneath it; a file
//! rule covers exactly its own path. Both live on this table and resolve
//! through one function, because two implementations of nearest-covering-wins
//! would eventually disagree, and a disagreement here is a disclosure.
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

/// What a rule is attached to.
///
/// The distinction is only about reach: a folder rule covers its subtree, a
/// file rule covers one path. Everything else -- the two flags, the
/// nearest-wins resolution, the storage -- is shared.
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
    /// Anything unrecognised reads as a folder rule, which is the wider
    /// interpretation and therefore never silently *narrows* an existing share
    /// into something the user cannot see in the settings list. It cannot
    /// happen while the CHECK constraint holds; this only decides what a
    /// corrupted row does.
    fn from(raw: String) -> Self {
        if raw == "file" {
            RuleKind::File
        } else {
            RuleKind::Folder
        }
    }
}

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
    /// Whether `folder_path` is a folder or a single note path.
    #[sqlx(try_from = "String")]
    pub kind: RuleKind,
    pub created_at: String,
    pub updated_at: String,
}

/// Create or update a rule's auto-accept flag. Keyed on `(account_id, key)`.
///
/// `kind` is written on insert and left alone on conflict: an existing rule's
/// reach is not something a trust write gets to change, and a caller that got
/// the kind wrong should not be able to silently widen a file rule into a
/// folder one.
pub async fn upsert(
    pool: &DbPool,
    account_id: &str,
    key: &str,
    auto_accept: bool,
    kind: RuleKind,
    now: &str,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO folder_settings \
         (account_id, folder_path, auto_accept, kind, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?) \
         ON CONFLICT(account_id, folder_path) \
         DO UPDATE SET auto_accept = excluded.auto_accept, updated_at = excluded.updated_at",
    )
    .bind(account_id)
    .bind(key)
    .bind(auto_accept)
    .bind(kind.as_str())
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
    let trusted: Vec<(String, String)> = sqlx::query_as(
        "SELECT folder_path, kind FROM folder_settings \
         WHERE account_id = ? AND auto_accept = 1",
    )
    .bind(account_id)
    .fetch_all(pool)
    .await?;
    let trusted: Vec<TrustKey> = trusted
        .into_iter()
        .map(|(key, kind)| TrustKey {
            key,
            kind: RuleKind::from(kind),
        })
        .collect();
    Ok(path_is_trusted(path, &trusted))
}

/// A key that grants trust, and how far it reaches.
#[derive(Debug, Clone)]
struct TrustKey {
    key: String,
    kind: RuleKind,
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

/// Whether a rule keyed on `key` reaches `path`.
///
/// A file rule reaches exactly its own path and nothing else. That is not
/// merely tidiness: note paths and folder paths share one namespace, so a file
/// rule on `work/report` would otherwise also decide `work/report/appendix`,
/// which is a different note that the user never named.
fn rule_covers(kind: RuleKind, key: &str, path: &str) -> bool {
    match kind {
        RuleKind::File => path == key,
        RuleKind::Folder => folder_covers(key, path),
    }
}

/// Pure trust-match helper (extracted for unit testing).
///
/// Any covering key is enough. Trust stays one-directional -- there is no
/// explicitly-untrusted row to override with -- so unlike sharing there is no
/// nearest-wins tiebreak to run.
fn path_is_trusted(path: &str, trusted: &[TrustKey]) -> bool {
    trusted.iter().any(|t| rule_covers(t.kind, &t.key, path))
}

/* ─────────────────────── rule cascades ───────────────────────── */

/// Move a file rule from `old_path` to `new_path`, following a renamed note.
///
/// A rule left behind at the old path is worse than no rule: a `false` rule
/// stops protecting the note it was written for, and a `true` rule keeps
/// granting access to whatever lands on that path next. So this runs inside the
/// same transaction as the rename.
///
/// **On a conflict the destination wins.** If a rule already exists at
/// `new_path` it was written about that location deliberately, and the incoming
/// note is the thing that moved; silently overwriting it could turn a withheld
/// path into a shared one. The source row is dropped either way, so no rule is
/// left pointing at a path that no longer holds the note.
pub async fn move_file_rule(
    conn: &mut sqlx::SqliteConnection,
    account_id: &str,
    old_path: &str,
    new_path: &str,
    now: &str,
) -> Result<(), DbError> {
    if old_path == new_path {
        return Ok(());
    }
    sqlx::query(
        "UPDATE OR IGNORE folder_settings SET folder_path = ?, updated_at = ? \
         WHERE account_id = ? AND folder_path = ? AND kind = 'file'",
    )
    .bind(new_path)
    .bind(now)
    .bind(account_id)
    .bind(old_path)
    .execute(&mut *conn)
    .await?;
    // `UPDATE OR IGNORE` leaves the source row in place when the destination
    // was occupied. Drop it, so the rule list never shows a rule for a path
    // that no longer holds the note it described.
    sqlx::query(
        "DELETE FROM folder_settings \
         WHERE account_id = ? AND folder_path = ? AND kind = 'file'",
    )
    .bind(account_id)
    .bind(old_path)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Drop a note's own rule. Used when a note is unfiled.
///
/// An unfiled note has no path, so there is no key its rule could hang on. It
/// re-enters under default-refuse if it is filed again, which is the safe
/// direction: the alternative is a rule that survives invisibly and re-grants
/// access the moment the note lands anywhere.
pub async fn delete_file_rule(
    executor: impl sqlx::Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
    path: &str,
) -> Result<bool, DbError> {
    let result = sqlx::query(
        "DELETE FROM folder_settings \
         WHERE account_id = ? AND folder_path = ? AND kind = 'file'",
    )
    .bind(account_id)
    .bind(path)
    .execute(executor)
    .await?;
    Ok(result.rows_affected() > 0)
}

/// Rewrite every rule key at or under `old_prefix` to sit under `new_prefix`,
/// following a moved folder.
///
/// **Both kinds move, not just folder rules.** The notes under a moved folder
/// move with it, so a file rule left at the old path would stop describing its
/// note -- the same silent loss-or-leak that `move_file_rule` exists to
/// prevent, just arrived at via the folder.
///
/// Boundary-aware in the same way as the note rewrite beside it: `work` matches
/// `work` and `work/...`, never `workshop`. Rows whose destination key is
/// already occupied keep the destination and are dropped, matching the
/// single-file rule.
pub async fn move_rules_by_prefix(
    conn: &mut sqlx::SqliteConnection,
    account_id: &str,
    old_prefix: &str,
    new_prefix: &str,
    now: &str,
) -> Result<(), DbError> {
    if old_prefix == new_prefix {
        return Ok(());
    }
    // Moving a folder into its own subtree is refused a layer up, and it has to
    // be refused here too: the rewritten keys would still match the prefix, so
    // the tidy-up delete below would remove the rules that had just been moved.
    if new_prefix.starts_with(&format!("{old_prefix}/")) {
        return Err(DbError::Sqlx(sqlx::Error::Protocol(
            "cannot move rules into their own subtree".into(),
        )));
    }
    let matches = "(folder_path = ? OR substr(folder_path, 1, length(?) + 1) = ? || '/')";
    sqlx::query(&format!(
        "UPDATE OR IGNORE folder_settings \
         SET folder_path = ? || substr(folder_path, length(?) + 1), updated_at = ? \
         WHERE account_id = ? AND {matches}"
    ))
    .bind(new_prefix)
    .bind(old_prefix)
    .bind(now)
    .bind(account_id)
    .bind(old_prefix)
    .bind(old_prefix)
    .bind(old_prefix)
    .execute(&mut *conn)
    .await?;
    sqlx::query(&format!(
        "DELETE FROM folder_settings WHERE account_id = ? AND {matches}"
    ))
    .bind(account_id)
    .bind(old_prefix)
    .bind(old_prefix)
    .bind(old_prefix)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// A folder that holds an opinion about agent readability.
///
/// Only rows with a non-null `agent_readable` are rules; the rest are
/// auto-accept settings that happen to live on the same table.
#[derive(Debug, Clone, FromRow)]
pub struct AgentReadableRule {
    /// The rule key: a folder path, or a note path when `kind` is `File`.
    pub folder_path: String,
    pub agent_readable: bool,
    #[sqlx(try_from = "String")]
    pub kind: RuleKind,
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
    key: &str,
    agent_readable: Option<bool>,
    kind: RuleKind,
    now: &str,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO folder_settings \
         (account_id, folder_path, auto_accept, agent_readable, kind, created_at, updated_at) \
         VALUES (?, ?, 0, ?, ?, ?, ?) \
         ON CONFLICT(account_id, folder_path) \
         DO UPDATE SET agent_readable = excluded.agent_readable, \
                       updated_at = excluded.updated_at",
    )
    .bind(account_id)
    .bind(key)
    .bind(agent_readable)
    .bind(kind.as_str())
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
        "SELECT folder_path, agent_readable, kind FROM folder_settings \
         WHERE account_id = ? AND agent_readable IS NOT NULL",
    )
    .bind(account_id)
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

/// Whether an agent may read a note at `path`. **Nearest covering rule wins.**
///
/// Among the rules covering `path`, the one with the longest key decides, so an
/// explicitly-withheld child overrides a shared parent, a shared grandchild
/// overrides a withheld parent, and a rule on the note itself overrides every
/// folder above it in either direction. With no rule above it at all,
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
        .filter(|rule| rule_covers(rule.kind, &rule.folder_path, path))
        // Longest key wins, and a file rule ties with a folder rule of the same
        // length only when they are the same string, which the primary key
        // forbids. So a note's own rule always beats the folder holding it.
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

    fn folder_key(key: &str) -> TrustKey {
        TrustKey {
            key: key.to_string(),
            kind: RuleKind::Folder,
        }
    }

    fn file_key(key: &str) -> TrustKey {
        TrustKey {
            key: key.to_string(),
            kind: RuleKind::File,
        }
    }

    #[test]
    fn prefix_match_semantics() {
        let trusted = vec![folder_key("captures"), folder_key("work/notes")];
        assert!(path_is_trusted("captures", &trusted));
        assert!(path_is_trusted("captures/2026-06/x", &trusted));
        assert!(path_is_trusted("work/notes/deep/here", &trusted));
        // Sibling that merely shares a prefix string is NOT trusted.
        assert!(!path_is_trusted("captures-archive/x", &trusted));
        assert!(!path_is_trusted("work", &trusted));
        assert!(!path_is_trusted("other/x", &trusted));
    }

    /// A trusted file trusts one note. Anything filed beneath that path is a
    /// different note the user never named, and must not inherit the bypass.
    #[test]
    fn a_trusted_file_reaches_exactly_itself() {
        let trusted = vec![file_key("work/report")];
        assert!(path_is_trusted("work/report", &trusted));
        assert!(!path_is_trusted("work/report/appendix", &trusted));
        assert!(!path_is_trusted("work", &trusted));
        assert!(!path_is_trusted("work/report-draft", &trusted));
    }

    fn rule(folder: &str, readable: bool) -> AgentReadableRule {
        AgentReadableRule {
            folder_path: folder.to_string(),
            agent_readable: readable,
            kind: RuleKind::Folder,
        }
    }

    fn file_rule(path: &str, readable: bool) -> AgentReadableRule {
        AgentReadableRule {
            folder_path: path.to_string(),
            agent_readable: readable,
            kind: RuleKind::File,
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

        upsert(&pool, "ACRN-IND", "work", true, RuleKind::Folder, t)
            .await
            .unwrap();
        set_agent_readable(&pool, "ACRN-IND", "work", Some(true), RuleKind::Folder, t)
            .await
            .unwrap();

        let rows = list_for_account(&pool, "ACRN-IND").await.unwrap();
        assert_eq!(rows.len(), 1, "one folder, one row");
        assert!(rows[0].auto_accept, "sharing must not clear trust");
        assert_eq!(rows[0].agent_readable, Some(true));

        // Writing trust again must not disturb the sharing opinion.
        upsert(&pool, "ACRN-IND", "work", false, RuleKind::Folder, t)
            .await
            .unwrap();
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

        set_agent_readable(&pool, "ACRN-CLR", "work", Some(true), RuleKind::Folder, t)
            .await
            .unwrap();
        set_agent_readable(
            &pool,
            "ACRN-CLR",
            "work/salaries",
            Some(false),
            RuleKind::Folder,
            t,
        )
        .await
        .unwrap();
        let rules = list_agent_readable_rules(&pool, "ACRN-CLR").await.unwrap();
        assert!(!resolve_agent_readable(Some("work/salaries/x"), &rules));

        set_agent_readable(
            &pool,
            "ACRN-CLR",
            "work/salaries",
            None,
            RuleKind::Folder,
            t,
        )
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
            RuleKind::Folder,
            "2026-09-03T00:00:00Z",
        )
        .await
        .unwrap();

        let theirs = list_agent_readable_rules(&pool, "ACRN-TWO").await.unwrap();
        assert!(theirs.is_empty());
        assert!(!resolve_agent_readable(Some("work/x"), &theirs));
    }

    /* ───────────────── file rules ───────────────── */

    /// The whole point of a file rule: it decides one note and leaves the rest
    /// of the folder alone.
    #[test]
    fn a_file_rule_reaches_exactly_its_own_path() {
        let rules = [file_rule("work/report", true)];
        assert!(resolve_agent_readable(Some("work/report"), &rules));
        assert!(!resolve_agent_readable(
            Some("work/report/appendix"),
            &rules
        ));
        assert!(!resolve_agent_readable(Some("work/other"), &rules));
        assert!(!resolve_agent_readable(Some("work"), &rules));
    }

    /// Share one note out of a private folder, without sharing the folder.
    #[test]
    fn a_shared_file_beats_its_private_folder() {
        let rules = [file_rule("private/one-note", true)];
        assert!(resolve_agent_readable(Some("private/one-note"), &rules));
        assert!(!resolve_agent_readable(Some("private/another"), &rules));
    }

    /// And the carve-out in the other direction: hold one note back without
    /// unsharing everything around it.
    #[test]
    fn a_withheld_file_beats_its_shared_folder() {
        let rules = [rule("work", true), file_rule("work/salary-review", false)];
        assert!(resolve_agent_readable(Some("work/anything"), &rules));
        assert!(!resolve_agent_readable(Some("work/salary-review"), &rules));
    }

    /// The tiebreak is longest-key, and a note's key is strictly longer than
    /// the folder holding it, so order out of the database cannot decide this.
    #[test]
    fn a_file_rule_wins_regardless_of_row_order() {
        let file_first = [file_rule("work/x", false), rule("work", true)];
        let folder_first = [rule("work", true), file_rule("work/x", false)];
        assert!(!resolve_agent_readable(Some("work/x"), &file_first));
        assert!(!resolve_agent_readable(Some("work/x"), &folder_first));
    }

    /// Trust on a shared file is enough on its own: the file rule makes the
    /// note readable, so auto-accept there describes something that can happen.
    #[tokio::test]
    async fn a_shared_and_trusted_file_auto_accepts_without_its_folder() {
        let pool = pool_with_account("ACRN-FILE").await;
        let t = "2026-09-16T00:00:00Z";

        set_agent_readable(
            &pool,
            "ACRN-FILE",
            "work/report",
            Some(true),
            RuleKind::File,
            t,
        )
        .await
        .unwrap();
        upsert(&pool, "ACRN-FILE", "work/report", true, RuleKind::File, t)
            .await
            .unwrap();

        assert!(is_path_trusted(&pool, "ACRN-FILE", Some("work/report"))
            .await
            .unwrap());
        assert!(
            !is_path_trusted(&pool, "ACRN-FILE", Some("work/other"))
                .await
                .unwrap(),
            "a trusted note must not trust its neighbours"
        );
    }

    /// `kind` survives the round trip, because the settings list and the agent
    /// summary both classify rows by it rather than guessing.
    #[tokio::test]
    async fn kind_round_trips_and_defaults_to_folder() {
        let pool = pool_with_account("ACRN-KIND").await;
        let t = "2026-09-16T00:00:00Z";

        upsert(&pool, "ACRN-KIND", "work", false, RuleKind::Folder, t)
            .await
            .unwrap();
        set_agent_readable(&pool, "ACRN-KIND", "work/x", Some(true), RuleKind::File, t)
            .await
            .unwrap();

        let rows = list_for_account(&pool, "ACRN-KIND").await.unwrap();
        let by_key = |k: &str| rows.iter().find(|r| r.folder_path == k).unwrap().kind;
        assert_eq!(by_key("work"), RuleKind::Folder);
        assert_eq!(by_key("work/x"), RuleKind::File);
    }

    /* ───────────────── cascades ───────────────── */

    #[tokio::test]
    async fn a_renamed_note_takes_its_rule_with_it() {
        let pool = pool_with_account("ACRN-MV").await;
        let t = "2026-09-16T00:00:00Z";
        set_agent_readable(&pool, "ACRN-MV", "work/old", Some(false), RuleKind::File, t)
            .await
            .unwrap();
        set_agent_readable(&pool, "ACRN-MV", "work", Some(true), RuleKind::Folder, t)
            .await
            .unwrap();

        let mut tx = pool.begin().await.unwrap();
        move_file_rule(&mut tx, "ACRN-MV", "work/old", "work/new", t)
            .await
            .unwrap();
        tx.commit().await.unwrap();

        let rules = list_agent_readable_rules(&pool, "ACRN-MV").await.unwrap();
        assert!(
            !resolve_agent_readable(Some("work/new"), &rules),
            "the note is still withheld at its new path"
        );
        assert!(
            resolve_agent_readable(Some("work/old"), &rules),
            "and the old path is back to inheriting from the folder"
        );
    }

    /// The destination was named deliberately; the note is the thing that
    /// moved. Overwriting could turn a withheld path into a shared one.
    #[tokio::test]
    async fn a_rule_already_at_the_destination_wins() {
        let pool = pool_with_account("ACRN-CONF").await;
        let t = "2026-09-16T00:00:00Z";
        set_agent_readable(&pool, "ACRN-CONF", "a", Some(true), RuleKind::File, t)
            .await
            .unwrap();
        set_agent_readable(&pool, "ACRN-CONF", "b", Some(false), RuleKind::File, t)
            .await
            .unwrap();

        let mut tx = pool.begin().await.unwrap();
        move_file_rule(&mut tx, "ACRN-CONF", "a", "b", t)
            .await
            .unwrap();
        tx.commit().await.unwrap();

        let rows = list_for_account(&pool, "ACRN-CONF").await.unwrap();
        assert_eq!(rows.len(), 1, "the source row does not survive the move");
        assert_eq!(rows[0].folder_path, "b");
        assert_eq!(
            rows[0].agent_readable,
            Some(false),
            "the destination kept its own opinion"
        );
    }

    #[tokio::test]
    async fn unfiling_a_note_drops_its_rule() {
        let pool = pool_with_account("ACRN-UNF").await;
        let t = "2026-09-16T00:00:00Z";
        set_agent_readable(&pool, "ACRN-UNF", "work/x", Some(true), RuleKind::File, t)
            .await
            .unwrap();
        set_agent_readable(&pool, "ACRN-UNF", "work", Some(true), RuleKind::Folder, t)
            .await
            .unwrap();

        assert!(delete_file_rule(&pool, "ACRN-UNF", "work/x").await.unwrap());
        let rows = list_for_account(&pool, "ACRN-UNF").await.unwrap();
        assert_eq!(rows.len(), 1, "only the file rule went");
        assert_eq!(rows[0].folder_path, "work");
        assert!(
            !delete_file_rule(&pool, "ACRN-UNF", "work").await.unwrap(),
            "a folder rule is not a file rule and must not be swept up"
        );
    }

    /// A moved folder carries the notes inside it, so their own rules have to
    /// travel too. A file rule left behind stops protecting its note.
    #[tokio::test]
    async fn a_moved_folder_carries_both_kinds_of_rule() {
        let pool = pool_with_account("ACRN-PFX").await;
        let t = "2026-09-16T00:00:00Z";
        set_agent_readable(&pool, "ACRN-PFX", "work", Some(true), RuleKind::Folder, t)
            .await
            .unwrap();
        set_agent_readable(
            &pool,
            "ACRN-PFX",
            "work/secret",
            Some(false),
            RuleKind::File,
            t,
        )
        .await
        .unwrap();
        // A sibling that merely starts with the same characters must not move.
        set_agent_readable(
            &pool,
            "ACRN-PFX",
            "workshop",
            Some(true),
            RuleKind::Folder,
            t,
        )
        .await
        .unwrap();

        let mut tx = pool.begin().await.unwrap();
        move_rules_by_prefix(&mut tx, "ACRN-PFX", "work", "archive/work", t)
            .await
            .unwrap();
        tx.commit().await.unwrap();

        let rules = list_agent_readable_rules(&pool, "ACRN-PFX").await.unwrap();
        assert!(resolve_agent_readable(Some("archive/work/x"), &rules));
        assert!(
            !resolve_agent_readable(Some("archive/work/secret"), &rules),
            "the withheld note is still withheld after the folder moved"
        );
        assert!(!resolve_agent_readable(Some("work/x"), &rules));
        assert!(
            resolve_agent_readable(Some("workshop/x"), &rules),
            "a prefix sibling is a different folder"
        );
    }

    /// The rewritten keys would still sit under the old prefix, so the tidy-up
    /// delete would take out the rules that had just been moved. Refused rather
    /// than silently destructive.
    #[tokio::test]
    async fn moving_rules_into_their_own_subtree_is_refused() {
        let pool = pool_with_account("ACRN-SUB").await;
        let t = "2026-09-16T00:00:00Z";
        set_agent_readable(&pool, "ACRN-SUB", "work", Some(true), RuleKind::Folder, t)
            .await
            .unwrap();

        let mut tx = pool.begin().await.unwrap();
        assert!(
            move_rules_by_prefix(&mut tx, "ACRN-SUB", "work", "work/inner", t)
                .await
                .is_err()
        );
        drop(tx);

        let rows = list_for_account(&pool, "ACRN-SUB").await.unwrap();
        assert_eq!(rows.len(), 1, "and nothing was lost");
        assert_eq!(rows[0].folder_path, "work");
    }

    #[tokio::test]
    async fn upsert_list_delete_roundtrip() {
        let pool = pool_with_account("ACRN-FS").await;

        upsert(
            &pool,
            "ACRN-FS",
            "captures",
            true,
            RuleKind::Folder,
            "2026-06-13T00:00:00Z",
        )
        .await
        .unwrap();
        // Upsert again flips the flag.
        upsert(
            &pool,
            "ACRN-FS",
            "captures",
            false,
            RuleKind::Folder,
            "2026-06-13T00:01:00Z",
        )
        .await
        .unwrap();
        let rows = list_for_account(&pool, "ACRN-FS").await.unwrap();
        assert_eq!(rows.len(), 1);
        assert!(!rows[0].auto_accept);

        upsert(
            &pool,
            "ACRN-FS",
            "captures",
            true,
            RuleKind::Folder,
            "2026-06-13T00:02:00Z",
        )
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
            RuleKind::Folder,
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
