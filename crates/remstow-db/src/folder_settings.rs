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

    /// Whether an agent may read what this covers.
    pub fn may_read(self) -> bool {
        self >= Access::Shared
    }

    /// Whether an agent's writes here may skip review.
    pub fn trusted(self) -> bool {
        self == Access::Trusted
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

/// Set or clear the access level on a folder or a note. Keyed on
/// `(account_id, key)`.
///
/// `None` removes the rule, so the item inherits from whatever covers it. That
/// is different from `Some(Access::Private)`, which holds it back even inside
/// a shared or trusted parent, and the signature keeps the two apart.
///
/// `kind` is written on insert and left alone on conflict: a caller that got
/// the kind wrong must not be able to silently widen a file rule into a
/// folder one.
pub async fn set_access(
    pool: &DbPool,
    account_id: &str,
    key: &str,
    access: Option<Access>,
    kind: RuleKind,
    now: &str,
) -> Result<(), DbError> {
    let Some(access) = access else {
        // Only this kind's rule: a note and a folder can share a path, and
        // clearing one must never take the other's rule with it.
        sqlx::query(
            "DELETE FROM folder_settings WHERE account_id = ? AND folder_path = ? AND kind = ?",
        )
        .bind(account_id)
        .bind(key)
        .bind(kind.as_str())
        .execute(pool)
        .await?;
        return Ok(());
    };
    sqlx::query(
        "INSERT INTO folder_settings \
         (account_id, folder_path, access, kind, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?) \
         ON CONFLICT(account_id, folder_path) \
         DO UPDATE SET access = excluded.access, updated_at = excluded.updated_at \
         WHERE folder_settings.kind = excluded.kind",
    )
    .bind(account_id)
    .bind(key)
    .bind(access.as_str())
    .bind(kind.as_str())
    .bind(now)
    .bind(now)
    .execute(pool)
    .await?;
    Ok(())
}

/// Remove a rule. Returns `true` if a row was deleted.
pub async fn delete(pool: &DbPool, account_id: &str, folder_path: &str) -> Result<bool, DbError> {
    let result =
        sqlx::query("DELETE FROM folder_settings WHERE account_id = ? AND folder_path = ?")
            .bind(account_id)
            .bind(folder_path)
            .execute(pool)
            .await?;
    Ok(result.rows_affected() > 0)
}

/// All rules for an account, ordered by path.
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

/// The access level at one path, loading the account's rules.
pub async fn access_at(
    pool: &DbPool,
    account_id: &str,
    path: Option<&str>,
) -> Result<Access, DbError> {
    Ok(resolve_access(
        path,
        &list_access_rules(pool, account_id).await?,
    ))
}

/// Whether `folder` is `path` itself or one of its ancestors.
///
/// The `/` requirement is what stops a sibling that merely shares a prefix
/// string from matching: `captures` covers `captures/x` but not
/// `captures-archive/x`.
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

/// The access level at `path`. **Nearest covering rule wins**, in either
/// direction.
///
/// Among the rules covering `path`, the one with the longest key decides, so a
/// private child overrides a trusted parent, a shared grandchild overrides a
/// private parent, and a rule on the note itself overrides every folder above
/// it. With no rule above it at all, a note is private: absence of a decision
/// is a refusal, never a permission.
///
/// An unfiled note (`None`) is always private. It sits in no folder, so no
/// folder can have shared it, and defaulting the other way would make "share a
/// folder" quietly mean "share a folder and everything homeless".
pub fn resolve_access(path: Option<&str>, rules: &[AccessRule]) -> Access {
    let Some(path) = path else {
        return Access::Private;
    };
    rules
        .iter()
        .filter(|rule| rule_covers(rule.kind, &rule.folder_path, path))
        // Longest key wins, and a file rule ties with a folder rule of the same
        // length only when they are the same string, which the primary key
        // forbids. So a note's own rule always beats the folder holding it.
        .max_by_key(|rule| rule.folder_path.len())
        .map_or(Access::Private, |rule| rule.access)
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

    /// Shorthand for the cascade tests below, which were written against the
    /// boolean sharing flag: `true` is shared, `false` is private.
    async fn set_agent_readable(
        pool: &DbPool,
        account_id: &str,
        key: &str,
        readable: Option<bool>,
        kind: RuleKind,
        now: &str,
    ) -> Result<(), DbError> {
        let access = readable.map(|r| if r { Access::Shared } else { Access::Private });
        set_access(pool, account_id, key, access, kind, now).await
    }

    async fn list_agent_readable_rules(
        pool: &DbPool,
        account_id: &str,
    ) -> Result<Vec<AccessRule>, DbError> {
        list_access_rules(pool, account_id).await
    }

    fn resolve_agent_readable(path: Option<&str>, rules: &[AccessRule]) -> bool {
        resolve_access(path, rules).may_read()
    }

    /* ───────────────── the shared resolution cases ───────────────── */

    #[derive(Deserialize)]
    struct Case {
        name: String,
        rules: Vec<CaseRule>,
        path: Option<String>,
        expect: Access,
    }

    #[derive(Deserialize)]
    struct CaseRule {
        key: String,
        kind: RuleKind,
        access: Access,
    }

    #[derive(Deserialize)]
    struct Cases {
        cases: Vec<Case>,
    }

    /// The same file drives the web mirror's tests, so the two resolvers
    /// cannot disagree about what an agent may see.
    #[test]
    fn resolution_matches_the_shared_cases() {
        let raw = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../fixtures/access-resolution-cases.json"
        ));
        let cases: Cases = serde_json::from_str(raw).expect("fixture parses");
        assert!(!cases.cases.is_empty());
        for case in cases.cases {
            let rules: Vec<AccessRule> = case
                .rules
                .into_iter()
                .map(|r| AccessRule {
                    folder_path: r.key,
                    access: r.access,
                    kind: r.kind,
                })
                .collect();
            assert_eq!(
                resolve_access(case.path.as_deref(), &rules),
                case.expect,
                "{}",
                case.name
            );
        }
    }

    #[test]
    fn levels_are_ordered_and_grant_upwards() {
        assert!(!Access::Private.may_read());
        assert!(Access::Shared.may_read() && !Access::Shared.trusted());
        assert!(Access::Trusted.may_read() && Access::Trusted.trusted());
        assert_eq!(Access::from("nonsense".to_string()), Access::Private);
    }

    /* ───────────────── the backfill ───────────────── */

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

    /* ───────────────── storage ───────────────── */

    #[tokio::test]
    async fn setting_a_level_replaces_the_last_one_and_none_clears_it() {
        let pool = pool_with_account("ACRN-SET").await;
        let t = "2026-10-09T00:00:00Z";

        set_access(
            &pool,
            "ACRN-SET",
            "work",
            Some(Access::Trusted),
            RuleKind::Folder,
            t,
        )
        .await
        .unwrap();
        // Choosing shared on a trusted item keeps it shared: it must not drop
        // the whole rule, which is what turning trust off used to do.
        set_access(
            &pool,
            "ACRN-SET",
            "work",
            Some(Access::Shared),
            RuleKind::Folder,
            t,
        )
        .await
        .unwrap();
        let rows = list_for_account(&pool, "ACRN-SET").await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].access, Access::Shared);

        set_access(&pool, "ACRN-SET", "work", None, RuleKind::Folder, t)
            .await
            .unwrap();
        assert!(list_for_account(&pool, "ACRN-SET")
            .await
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn clearing_a_rule_falls_back_to_the_ancestor() {
        let pool = pool_with_account("ACRN-CLR").await;
        let t = "2026-09-03T00:00:00Z";
        set_access(
            &pool,
            "ACRN-CLR",
            "work",
            Some(Access::Trusted),
            RuleKind::Folder,
            t,
        )
        .await
        .unwrap();
        set_access(
            &pool,
            "ACRN-CLR",
            "work/salaries",
            Some(Access::Private),
            RuleKind::Folder,
            t,
        )
        .await
        .unwrap();
        assert_eq!(
            access_at(&pool, "ACRN-CLR", Some("work/salaries/x"))
                .await
                .unwrap(),
            Access::Private
        );
        set_access(
            &pool,
            "ACRN-CLR",
            "work/salaries",
            None,
            RuleKind::Folder,
            t,
        )
        .await
        .unwrap();
        assert_eq!(
            access_at(&pool, "ACRN-CLR", Some("work/salaries/x"))
                .await
                .unwrap(),
            Access::Trusted
        );
    }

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
        set_access(
            &pool,
            "ACRN-ONE",
            "work",
            Some(Access::Trusted),
            RuleKind::Folder,
            "2026-09-03T00:00:00Z",
        )
        .await
        .unwrap();
        assert!(list_access_rules(&pool, "ACRN-TWO")
            .await
            .unwrap()
            .is_empty());
        assert_eq!(
            access_at(&pool, "ACRN-TWO", Some("work/x")).await.unwrap(),
            Access::Private
        );
    }

    /// `kind` is written on insert and kept: a later write of the other kind
    /// neither widens a file rule into a folder one nor changes its level.
    #[tokio::test]
    async fn kind_is_kept_across_rewrites() {
        let pool = pool_with_account("ACRN-KIND").await;
        let t = "2026-09-16T00:00:00Z";
        set_access(
            &pool,
            "ACRN-KIND",
            "work/x",
            Some(Access::Shared),
            RuleKind::File,
            t,
        )
        .await
        .unwrap();
        set_access(
            &pool,
            "ACRN-KIND",
            "work/x",
            Some(Access::Trusted),
            RuleKind::Folder,
            t,
        )
        .await
        .unwrap();
        let rows = list_for_account(&pool, "ACRN-KIND").await.unwrap();
        assert_eq!(rows[0].kind, RuleKind::File);
        assert_eq!(
            rows[0].access,
            Access::Shared,
            "a write of the other kind does not touch this rule"
        );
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
            rows[0].access,
            Access::Private,
            "the destination kept its own level"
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
}
