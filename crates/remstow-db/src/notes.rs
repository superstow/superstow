//! Note storage. Every read/update/delete takes `account_id` so the
//! WHERE clause gates on ownership — calling with the wrong `account_id`
//! returns `None` (reads) or `false` (mutations) without leaking whether
//! the note exists under a different account.

use serde::{Deserialize, Serialize};
use sqlx::{Executor, FromRow};

use crate::error::DbError;
use crate::pool::DbPool;
use crate::types::NoteType;

#[derive(Debug, Clone, FromRow, Serialize, Deserialize)]
pub struct NoteRow {
    pub note_id: String,
    pub account_id: String,
    #[sqlx(rename = "type")]
    pub note_type: NoteType,
    pub path: Option<String>,
    /// JSON `Frontmatter` map.
    pub frontmatter: String,
    /// JSON `NoteStructure` or NULL.
    pub structure: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub deleted_at: Option<String>,
    /// Agent provenance of the note's creation, set when an agent's new-note
    /// proposal is accepted (auto-accept path). Plaintext, immutable. `None`
    /// for human-created notes. Edits carry their own provenance on the op-log.
    pub origin_pairing_id: Option<String>,
    pub origin_model: Option<String>,
    pub origin_prompt_hint: Option<String>,
    /// Opaque, agent-minted id for the run that created this note. Captured
    /// verbatim; the server never interprets it.
    pub origin_session_id: Option<String>,
}

pub async fn insert(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    row: &NoteRow,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO notes \
         (note_id, account_id, type, path, frontmatter, structure, \
          created_at, updated_at, deleted_at, \
          origin_pairing_id, origin_model, origin_prompt_hint, origin_session_id) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&row.note_id)
    .bind(&row.account_id)
    .bind(row.note_type.as_str())
    .bind(&row.path)
    .bind(&row.frontmatter)
    .bind(&row.structure)
    .bind(&row.created_at)
    .bind(&row.updated_at)
    .bind(&row.deleted_at)
    .bind(&row.origin_pairing_id)
    .bind(&row.origin_model)
    .bind(&row.origin_prompt_hint)
    .bind(&row.origin_session_id)
    .execute(executor)
    .await?;
    Ok(())
}

pub async fn get_by_id(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    note_id: &str,
    account_id: &str,
) -> Result<Option<NoteRow>, DbError> {
    let row =
        sqlx::query_as::<_, NoteRow>("SELECT * FROM notes WHERE note_id = ? AND account_id = ?")
            .bind(note_id)
            .bind(account_id)
            .fetch_optional(executor)
            .await?;
    Ok(row)
}

pub async fn list_for_account(
    pool: &DbPool,
    account_id: &str,
    include_deleted: bool,
) -> Result<Vec<NoteRow>, DbError> {
    let sql = if include_deleted {
        "SELECT * FROM notes WHERE account_id = ? ORDER BY updated_at DESC"
    } else {
        "SELECT * FROM notes WHERE account_id = ? AND deleted_at IS NULL \
         ORDER BY updated_at DESC"
    };
    let rows = sqlx::query_as::<_, NoteRow>(sql)
        .bind(account_id)
        .fetch_all(pool)
        .await?;
    Ok(rows)
}

/// The built-in single-valued ref fields (frontmatter keys whose value is a note
/// id). Mirrors the `ref` fields in schemas.ts / schema_validate.rs that aren't
/// list-valued. `related` is handled separately (it is a list). Custom user types
/// can't yet declare a ref, so this fixed set is exhaustive.
const SCALAR_REF_KEYS: [&str; 3] = ["project", "parent", "supersedes"];

/// Composed, AND-ed filters for [`list_filtered`]. Every field defaults to "no
/// constraint"; all of them run server-side on plaintext routing-visible columns
/// (no decryption). Construct via `NoteFilter { project: Some(..), ..Default::default() }`.
#[derive(Debug, Default, Clone)]
pub struct NoteFilter<'a> {
    /// Include soft-deleted notes (default false).
    pub include_deleted: bool,
    /// Exact match on the `type` column.
    pub note_type: Option<&'a str>,
    /// Exact match on the routing-visible `frontmatter.project` value.
    pub project: Option<&'a str>,
    /// Note path equals the prefix or sits under it as `prefix/...`.
    pub path_prefix: Option<&'a str>,
    /// Exact match on `frontmatter.status`.
    pub status: Option<&'a str>,
    /// Notes carrying ANY of these tags in `frontmatter.tags`.
    pub tags: &'a [String],
    /// Reverse lookup: notes whose ref fields point at this note id (the
    /// "Referenced by" surface).
    pub referenced_by: Option<&'a str>,
    /// Sort column: `updated_at` (default) or `created_at`. Anything else falls
    /// back to `updated_at` — `title` is encrypted, so it isn't server-sortable.
    pub order_by: Option<&'a str>,
    /// `asc` or `desc` (default `desc`).
    pub order_direction: Option<&'a str>,
    /// Cap on rows returned (omit for all).
    pub limit: Option<i64>,
}

/// List notes for an account under a composed [`NoteFilter`]. All filters are
/// AND-ed, run server-side on plaintext columns (no decryption), and are always
/// account-scoped.
pub async fn list_filtered(
    pool: &DbPool,
    account_id: &str,
    f: &NoteFilter<'_>,
) -> Result<Vec<NoteRow>, DbError> {
    let mut sql = String::from("SELECT * FROM notes WHERE account_id = ?");
    if !f.include_deleted {
        sql.push_str(" AND deleted_at IS NULL");
    }
    if f.note_type.is_some() {
        sql.push_str(" AND type = ?");
    }
    if f.project.is_some() {
        // Guard json_extract with json_valid so one malformed-frontmatter row
        // can't error the whole read query (defensive — writes enforce valid JSON).
        sql.push_str(
            " AND iif(json_valid(frontmatter), json_extract(frontmatter, '$.project'), NULL) = ?",
        );
    }
    // Boundary-aware prefix via substr (not LIKE — paths may contain `_`/`%`,
    // which LIKE would treat as wildcards).
    if f.path_prefix.is_some() {
        sql.push_str(" AND (path = ? OR substr(path, 1, length(?) + 1) = ? || '/')");
    }
    if f.status.is_some() {
        sql.push_str(
            " AND iif(json_valid(frontmatter), json_extract(frontmatter, '$.status'), NULL) = ?",
        );
    }
    if !f.tags.is_empty() {
        // ANY-of: a note matches if its tags list intersects the requested set.
        let placeholders = vec!["?"; f.tags.len()].join(", ");
        sql.push_str(&format!(
            " AND json_valid(frontmatter) AND EXISTS \
             (SELECT 1 FROM json_each(frontmatter, '$.tags') WHERE value IN ({placeholders}))"
        ));
    }
    if f.referenced_by.is_some() {
        // Match a note if any scalar ref field equals the target id, or the target
        // is a member of the `related` list. json_valid guards json_each against a
        // malformed row; json_each over an absent/scalar path yields no/one rows
        // without error.
        let scalar = SCALAR_REF_KEYS
            .iter()
            .map(|k| format!("json_extract(frontmatter, '$.{k}') = ?"))
            .collect::<Vec<_>>()
            .join(" OR ");
        sql.push_str(&format!(
            " AND json_valid(frontmatter) AND ({scalar} \
             OR EXISTS (SELECT 1 FROM json_each(frontmatter, '$.related') WHERE value = ?))"
        ));
    }
    // Sort column + direction are whitelisted to fixed literals (never user
    // text), so they're safe to format into the SQL; `limit` is bound.
    let col = match f.order_by {
        Some("created_at") => "created_at",
        _ => "updated_at",
    };
    let dir = match f.order_direction {
        Some("asc") | Some("ASC") => "ASC",
        _ => "DESC",
    };
    sql.push_str(&format!(" ORDER BY {col} {dir}"));
    if f.limit.is_some_and(|n| n > 0) {
        sql.push_str(" LIMIT ?");
    }

    // Binds must follow clause order exactly.
    let mut q = sqlx::query_as::<_, NoteRow>(&sql).bind(account_id);
    if let Some(t) = f.note_type {
        q = q.bind(t.to_string());
    }
    if let Some(p) = f.project {
        q = q.bind(p.to_string());
    }
    if let Some(prefix) = f.path_prefix {
        q = q
            .bind(prefix.to_string())
            .bind(prefix.to_string())
            .bind(prefix.to_string());
    }
    if let Some(s) = f.status {
        q = q.bind(s.to_string());
    }
    for tag in f.tags {
        q = q.bind(tag.to_string());
    }
    if let Some(target) = f.referenced_by {
        // One bind per scalar ref key, plus one for the `related` list membership.
        for _ in 0..SCALAR_REF_KEYS.len() {
            q = q.bind(target.to_string());
        }
        q = q.bind(target.to_string());
    }
    if let Some(n) = f.limit.filter(|n| *n > 0) {
        q = q.bind(n);
    }
    let rows = q.fetch_all(pool).await?;
    Ok(rows)
}

/// Soft-delete a note belonging to `account_id`. Bumps `updated_at` so
/// clients doing incremental "what changed since T" sync see the
/// tombstone. Returns `true` if a matching row was modified.
pub async fn soft_delete(
    pool: &DbPool,
    note_id: &str,
    account_id: &str,
    when: &str,
) -> Result<bool, DbError> {
    let result = sqlx::query(
        "UPDATE notes SET deleted_at = ?, updated_at = ? \
         WHERE note_id = ? AND account_id = ?",
    )
    .bind(when)
    .bind(when)
    .bind(note_id)
    .bind(account_id)
    .execute(pool)
    .await?;
    Ok(result.rows_affected() > 0)
}

/// Soft-delete every live note under a folder path prefix. Boundary-aware:
/// `prefix` matches `path = prefix` and `prefix/...` but not `prefixfoo`.
/// Returns the number of notes modified.
pub async fn soft_delete_by_path_prefix(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
    prefix: &str,
    when: &str,
) -> Result<u64, DbError> {
    let result = sqlx::query(
        "UPDATE notes SET deleted_at = ?, updated_at = ? \
         WHERE account_id = ? AND deleted_at IS NULL \
           AND (path = ? OR substr(path, 1, length(?) + 1) = ? || '/')",
    )
    .bind(when)
    .bind(when)
    .bind(account_id)
    .bind(prefix)
    .bind(prefix)
    .bind(prefix)
    .execute(executor)
    .await?;
    Ok(result.rows_affected())
}

pub async fn restore(
    pool: &DbPool,
    note_id: &str,
    account_id: &str,
    when: &str,
) -> Result<bool, DbError> {
    let result = sqlx::query(
        "UPDATE notes SET deleted_at = NULL, updated_at = ? \
         WHERE note_id = ? AND account_id = ?",
    )
    .bind(when)
    .bind(note_id)
    .bind(account_id)
    .execute(pool)
    .await?;
    Ok(result.rows_affected() > 0)
}

/// Restore every trashed note under a folder path prefix. See
/// [`soft_delete_by_path_prefix`] for boundary semantics.
pub async fn restore_by_path_prefix(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
    prefix: &str,
    when: &str,
) -> Result<u64, DbError> {
    let result = sqlx::query(
        "UPDATE notes SET deleted_at = NULL, updated_at = ? \
         WHERE account_id = ? AND deleted_at IS NOT NULL \
           AND (path = ? OR substr(path, 1, length(?) + 1) = ? || '/')",
    )
    .bind(when)
    .bind(account_id)
    .bind(prefix)
    .bind(prefix)
    .bind(prefix)
    .execute(executor)
    .await?;
    Ok(result.rows_affected())
}

/// Rewrite the path prefix on every LIVE note at or under `old_prefix` to live
/// under `new_prefix` instead, preserving the suffix segments verbatim. Used by
/// folder move. Boundary-aware: only `path == old_prefix` or a true descendant
/// (`old_prefix/...`) is rewritten; a sibling like `old_prefixfoo` is left
/// alone. Returns the number of notes rewritten.
pub async fn rename_by_path_prefix(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
    old_prefix: &str,
    new_prefix: &str,
    when: &str,
) -> Result<u64, DbError> {
    let result = sqlx::query(
        "UPDATE notes SET path = ? || substr(path, length(?) + 1), updated_at = ? \
         WHERE account_id = ? AND deleted_at IS NULL \
           AND (path = ? OR substr(path, 1, length(?) + 1) = ? || '/')",
    )
    .bind(new_prefix)
    .bind(old_prefix)
    .bind(when)
    .bind(account_id)
    .bind(old_prefix)
    .bind(old_prefix)
    .bind(old_prefix)
    .execute(executor)
    .await?;
    Ok(result.rows_affected())
}

/// Count LIVE notes at or under `prefix` (boundary-aware). Used to detect a
/// folder-move target conflict (is the destination already occupied?).
pub async fn count_live_under_prefix(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
    prefix: &str,
) -> Result<i64, DbError> {
    let row: (i64,) = sqlx::query_as(
        "SELECT count(*) FROM notes WHERE account_id = ? AND deleted_at IS NULL \
           AND (path = ? OR substr(path, 1, length(?) + 1) = ? || '/')",
    )
    .bind(account_id)
    .bind(prefix)
    .bind(prefix)
    .bind(prefix)
    .fetch_one(executor)
    .await?;
    Ok(row.0)
}

/// Permanently delete a note belonging to `account_id`. FK
/// ON DELETE CASCADE drops snapshots + ops.
pub async fn purge(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    note_id: &str,
    account_id: &str,
) -> Result<bool, DbError> {
    let result = sqlx::query("DELETE FROM notes WHERE note_id = ? AND account_id = ?")
        .bind(note_id)
        .bind(account_id)
        .execute(executor)
        .await?;
    Ok(result.rows_affected() > 0)
}

/// Delete every note for an account; snapshots and ops follow the foreign
/// keys. The account-scoped form of [`purge`], for retiring a whole copy.
pub async fn purge_account(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
) -> Result<u64, DbError> {
    let result = sqlx::query("DELETE FROM notes WHERE account_id = ?")
        .bind(account_id)
        .execute(executor)
        .await?;
    Ok(result.rows_affected())
}

/// Live note ids for an account. Used by a whole-set apply to find rows the
/// incoming set no longer contains.
pub async fn list_ids(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    account_id: &str,
) -> Result<Vec<String>, DbError> {
    let rows: Vec<(String,)> =
        sqlx::query_as("SELECT note_id FROM notes WHERE account_id = ? AND deleted_at IS NULL")
            .bind(account_id)
            .fetch_all(executor)
            .await?;
    Ok(rows.into_iter().map(|(id,)| id).collect())
}

/// Insert or replace a note row. `REPLACE` deletes the old row first, so
/// snapshot/op cascades fire and the caller writes a fresh snapshot after.
pub async fn replace(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    row: &NoteRow,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT OR REPLACE INTO notes \
         (note_id, account_id, type, path, frontmatter, structure, \
          created_at, updated_at, deleted_at, \
          origin_pairing_id, origin_model, origin_prompt_hint, origin_session_id) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&row.note_id)
    .bind(&row.account_id)
    .bind(row.note_type.as_str())
    .bind(&row.path)
    .bind(&row.frontmatter)
    .bind(&row.structure)
    .bind(&row.created_at)
    .bind(&row.updated_at)
    .bind(&row.deleted_at)
    .bind(&row.origin_pairing_id)
    .bind(&row.origin_model)
    .bind(&row.origin_prompt_hint)
    .bind(&row.origin_session_id)
    .execute(executor)
    .await?;
    Ok(())
}

/// Permanently delete all notes whose soft-delete timestamp is older than
/// `before_when`. FK ON DELETE CASCADE drops snapshots + ops.
pub async fn purge_expired(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    before_when: &str,
) -> Result<u64, DbError> {
    let result = sqlx::query("DELETE FROM notes WHERE deleted_at IS NOT NULL AND deleted_at < ?")
        .bind(before_when)
        .execute(executor)
        .await?;
    Ok(result.rows_affected())
}

/// Apply a metadata patch with optimistic concurrency. Each `Some`
/// field in `patch` becomes a SET clause; absent fields are left alone.
/// `expected_updated_at` must match the note's current `updated_at` —
/// concurrent writers collide and one of them gets `false`, signalling
/// the server to return 409.
#[derive(Debug, Default, Clone)]
pub struct MetadataPatch<'a> {
    pub note_type: Option<NoteType>,
    /// Outer `Some` = "change this field"; inner `Option` = the new
    /// value (which may be `None` to set the column NULL).
    pub path: Option<Option<&'a str>>,
    pub frontmatter: Option<&'a str>,
    pub structure: Option<Option<&'a str>>,
}

pub async fn update_metadata(
    pool: &DbPool,
    note_id: &str,
    account_id: &str,
    expected_updated_at: &str,
    new_updated_at: &str,
    patch: &MetadataPatch<'_>,
) -> Result<bool, DbError> {
    // Build the SET clause dynamically. We still use bound parameters, so
    // there's no injection vector — only the column-name fragment varies.
    let mut sets: Vec<&'static str> = Vec::with_capacity(5);
    if patch.note_type.is_some() {
        sets.push("type = ?");
    }
    if patch.path.is_some() {
        sets.push("path = ?");
    }
    if patch.frontmatter.is_some() {
        sets.push("frontmatter = ?");
    }
    if patch.structure.is_some() {
        sets.push("structure = ?");
    }
    sets.push("updated_at = ?");

    let sql = format!(
        "UPDATE notes SET {} WHERE note_id = ? AND account_id = ? AND updated_at = ?",
        sets.join(", ")
    );

    let mut query = sqlx::query(&sql);
    if let Some(t) = &patch.note_type {
        query = query.bind(t.as_str());
    }
    if let Some(p) = patch.path {
        query = query.bind(p);
    }
    if let Some(f) = patch.frontmatter {
        query = query.bind(f);
    }
    if let Some(s) = patch.structure {
        query = query.bind(s);
    }
    query = query
        .bind(new_updated_at)
        .bind(note_id)
        .bind(account_id)
        .bind(expected_updated_at);

    let result = query.execute(pool).await?;
    Ok(result.rows_affected() > 0)
}

/// Apply a metadata patch without an optimistic-concurrency guard. Used
/// for user-initiated rename/move operations where last-write-wins is
/// the correct semantics (there is no `previous_updated_at` on the wire
/// for that path). Sets `updated_at` to `new_updated_at`.
/// Returns `true` if a matching row was modified.
pub async fn force_update_metadata(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    note_id: &str,
    account_id: &str,
    new_updated_at: &str,
    patch: &MetadataPatch<'_>,
) -> Result<bool, DbError> {
    let mut sets: Vec<&'static str> = Vec::with_capacity(5);
    if patch.note_type.is_some() {
        sets.push("type = ?");
    }
    if patch.path.is_some() {
        sets.push("path = ?");
    }
    if patch.frontmatter.is_some() {
        sets.push("frontmatter = ?");
    }
    if patch.structure.is_some() {
        sets.push("structure = ?");
    }
    sets.push("updated_at = ?");

    let sql = format!(
        "UPDATE notes SET {} WHERE note_id = ? AND account_id = ?",
        sets.join(", ")
    );

    let mut query = sqlx::query(&sql);
    if let Some(t) = &patch.note_type {
        query = query.bind(t.as_str());
    }
    if let Some(p) = patch.path {
        query = query.bind(p);
    }
    if let Some(f) = patch.frontmatter {
        query = query.bind(f);
    }
    if let Some(s) = patch.structure {
        query = query.bind(s);
    }
    query = query.bind(new_updated_at).bind(note_id).bind(account_id);

    let result = query.execute(executor).await?;
    Ok(result.rows_affected() > 0)
}

/// Bump only `updated_at` — used after a new snapshot/op batch lands.
pub async fn touch_updated_at(
    executor: impl Executor<'_, Database = sqlx::Sqlite>,
    note_id: &str,
    account_id: &str,
    when: &str,
) -> Result<bool, DbError> {
    let result =
        sqlx::query("UPDATE notes SET updated_at = ? WHERE note_id = ? AND account_id = ?")
            .bind(when)
            .bind(note_id)
            .bind(account_id)
            .execute(executor)
            .await?;
    Ok(result.rows_affected() > 0)
}

/// Full-text search over routing-visible fields (path, headings, frontmatter).
///
/// The `query` string is converted to an FTS5 prefix-match expression so
/// that partial words ("auth" matches "authentication"). Returns at most
/// `limit` live (non-deleted) notes owned by `account_id`, ordered by
/// FTS5 rank (best match first).
/// Full-text search over routing-visible fields, optionally constrained to one
/// note type.
///
/// `note_type` is part of the query rather than a post-filter: `limit` has to
/// bound the rows the caller actually wants, or a filtered search silently
/// returns fewer than asked for whenever other types outrank the matches.
pub async fn search(
    pool: &DbPool,
    account_id: &str,
    query: &str,
    note_type: Option<&str>,
    limit: i64,
) -> Result<Vec<NoteRow>, DbError> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(vec![]);
    }
    let fts_query = fts_prefix_query(trimmed);
    // CTE captures the ranked FTS results first; the outer query applies
    // the ownership + deletion gate so the FTS index never leaks cross-account.
    // The type predicate is NULL-guarded so one statement serves both shapes.
    let rows = sqlx::query_as::<_, NoteRow>(
        "WITH fts AS (
             SELECT note_id, rank
             FROM notes_fts
             WHERE notes_fts MATCH ?
         )
         SELECT n.*
         FROM notes n
         JOIN fts f ON n.note_id = f.note_id
         WHERE n.account_id = ?
           AND n.deleted_at IS NULL
           AND (?3 IS NULL OR n.type = ?3)
         ORDER BY f.rank
         LIMIT ?4",
    )
    .bind(&fts_query)
    .bind(account_id)
    .bind(note_type)
    .bind(limit)
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

/// Fetch multiple notes by ID in a single query. Only returns rows that
/// belong to `account_id` — cross-account IDs are silently omitted.
pub async fn get_by_ids_for_account(
    pool: &DbPool,
    note_ids: &[&str],
    account_id: &str,
) -> Result<Vec<NoteRow>, DbError> {
    if note_ids.is_empty() {
        return Ok(vec![]);
    }
    let placeholders = note_ids.iter().map(|_| "?").collect::<Vec<_>>().join(", ");
    let sql = format!("SELECT * FROM notes WHERE account_id = ? AND note_id IN ({placeholders})");
    let mut q = sqlx::query_as::<_, NoteRow>(&sql).bind(account_id);
    for id in note_ids {
        q = q.bind(*id);
    }
    Ok(q.fetch_all(pool).await?)
}

/// Convert a raw user query into a safe FTS5 prefix-match expression.
///
/// Each whitespace-separated token is double-quoted (to prevent injection
/// of FTS5 operators) then suffixed with `*` for prefix matching, so that
/// "auth log" becomes `"auth"* "log"*` (AND semantics — all terms must match).
fn fts_prefix_query(q: &str) -> String {
    q.split_whitespace()
        .map(|tok| format!("\"{}\"*", tok.replace('"', "")))
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::accounts::{self, tests::sample as account_sample};
    use crate::pool::test_pool;

    pub(crate) fn note_sample(note_id: &str, account_id: &str) -> NoteRow {
        NoteRow {
            note_id: note_id.into(),
            account_id: account_id.into(),
            note_type: NoteType::capture(),
            path: Some("captures/2026-05-23".into()),
            frontmatter: r#"{"captured_at":"2026-05-23"}"#.into(),
            structure: None,
            created_at: "2026-05-23T00:00:00Z".into(),
            updated_at: "2026-05-23T00:00:00Z".into(),
            deleted_at: None,
            origin_pairing_id: None,
            origin_model: None,
            origin_prompt_hint: None,
            origin_session_id: None,
        }
    }

    pub(crate) async fn pool_with_account(account_id: &str) -> DbPool {
        let pool = test_pool().await;
        accounts::insert(&pool, &account_sample(account_id))
            .await
            .unwrap();
        pool
    }

    pub(crate) async fn pool_with_two_accounts() -> DbPool {
        let pool = test_pool().await;
        accounts::insert(&pool, &account_sample("ACRN-OWN"))
            .await
            .unwrap();
        accounts::insert(&pool, &account_sample("ACRN-OTHER"))
            .await
            .unwrap();
        pool
    }

    #[tokio::test]
    async fn list_filtered_by_project_and_path() {
        let pool = pool_with_account("ACRN-FILT").await;
        let mk = |id: &str, path: &str, project: &str| {
            let mut n = note_sample(id, "ACRN-FILT");
            n.path = Some(path.into());
            n.frontmatter = format!(r#"{{"project":"{project}"}}"#);
            n
        };
        insert(&pool, &mk("n1", "projects/alpha/a", "proj-1"))
            .await
            .unwrap();
        insert(&pool, &mk("n2", "projects/alpha/b", "proj-2"))
            .await
            .unwrap();
        insert(&pool, &mk("n3", "projects/beta/c", "proj-1"))
            .await
            .unwrap();
        insert(&pool, &mk("n5", "projects/alphabet/d", "proj-9"))
            .await
            .unwrap();

        let ids = |rows: &[NoteRow]| {
            let mut v: Vec<String> = rows.iter().map(|r| r.note_id.clone()).collect();
            v.sort();
            v
        };

        // By project.
        let by_proj = list_filtered(
            &pool,
            "ACRN-FILT",
            &NoteFilter {
                project: Some("proj-1"),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(ids(&by_proj), vec!["n1", "n3"]);

        // By path prefix — boundary-aware: "projects/alpha" excludes "projects/alphabet".
        let by_path = list_filtered(
            &pool,
            "ACRN-FILT",
            &NoteFilter {
                path_prefix: Some("projects/alpha"),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(ids(&by_path), vec!["n1", "n2"]);

        // Combined: proj-1 under projects/alpha → only n1.
        let both = list_filtered(
            &pool,
            "ACRN-FILT",
            &NoteFilter {
                project: Some("proj-1"),
                path_prefix: Some("projects/alpha"),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(ids(&both), vec!["n1"]);

        // No filters → all four.
        let all = list_filtered(&pool, "ACRN-FILT", &NoteFilter::default())
            .await
            .unwrap();
        assert_eq!(all.len(), 4);
    }

    #[tokio::test]
    async fn list_filtered_by_type_status_and_tags() {
        let pool = pool_with_account("ACRN-CMP").await;
        let mk = |id: &str, ty: &str, fm: &str| {
            let mut n = note_sample(id, "ACRN-CMP");
            n.note_type = crate::types::NoteType(ty.into());
            n.frontmatter = fm.to_string();
            n
        };
        insert(
            &pool,
            &mk(
                "d1",
                "decision",
                r#"{"status":"accepted","tags":["mcp","api"]}"#,
            ),
        )
        .await
        .unwrap();
        insert(
            &pool,
            &mk("d2", "decision", r#"{"status":"proposed","tags":["mcp"]}"#),
        )
        .await
        .unwrap();
        insert(&pool, &mk("c1", "capture", r#"{"tags":["api"]}"#))
            .await
            .unwrap();

        let ids = |rows: &[NoteRow]| {
            let mut v: Vec<String> = rows.iter().map(|r| r.note_id.clone()).collect();
            v.sort();
            v
        };

        // By type.
        let decisions = list_filtered(
            &pool,
            "ACRN-CMP",
            &NoteFilter {
                note_type: Some("decision"),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(ids(&decisions), vec!["d1", "d2"]);

        // By status.
        let accepted = list_filtered(
            &pool,
            "ACRN-CMP",
            &NoteFilter {
                status: Some("accepted"),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(ids(&accepted), vec!["d1"]);

        // By tag (ANY-of): "api" matches d1 + c1.
        let api_tag = vec!["api".to_string()];
        let tagged = list_filtered(
            &pool,
            "ACRN-CMP",
            &NoteFilter {
                tags: &api_tag,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(ids(&tagged), vec!["c1", "d1"]);

        // Composed: decision AND accepted AND tagged mcp → only d1.
        let mcp_tag = vec!["mcp".to_string()];
        let composed = list_filtered(
            &pool,
            "ACRN-CMP",
            &NoteFilter {
                note_type: Some("decision"),
                status: Some("accepted"),
                tags: &mcp_tag,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(ids(&composed), vec!["d1"]);
    }

    #[tokio::test]
    async fn insert_and_get() {
        let pool = pool_with_account("ACRN-NOTE").await;
        let row = note_sample("note_aaa", "ACRN-NOTE");
        insert(&pool, &row).await.unwrap();
        let got = get_by_id(&pool, "note_aaa", "ACRN-NOTE")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(got.note_id, "note_aaa");
        assert_eq!(got.note_type, NoteType::capture());
    }

    #[tokio::test]
    async fn get_returns_none_for_wrong_owner() {
        let pool = pool_with_two_accounts().await;
        insert(&pool, &note_sample("note_o", "ACRN-OWN"))
            .await
            .unwrap();
        assert!(get_by_id(&pool, "note_o", "ACRN-OTHER")
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn list_excludes_deleted_by_default() {
        let pool = pool_with_account("ACRN-LIST").await;
        let mut a = note_sample("note_a", "ACRN-LIST");
        let mut b = note_sample("note_b", "ACRN-LIST");
        b.deleted_at = Some("2026-05-23T01:00:00Z".into());
        a.updated_at = "2026-05-23T02:00:00Z".into();
        insert(&pool, &a).await.unwrap();
        insert(&pool, &b).await.unwrap();

        let active = list_for_account(&pool, "ACRN-LIST", false).await.unwrap();
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].note_id, "note_a");

        let all = list_for_account(&pool, "ACRN-LIST", true).await.unwrap();
        assert_eq!(all.len(), 2);
    }

    #[tokio::test]
    async fn soft_delete_bumps_updated_at() {
        let pool = pool_with_account("ACRN-SOFT").await;
        insert(&pool, &note_sample("note_x", "ACRN-SOFT"))
            .await
            .unwrap();
        assert!(
            soft_delete(&pool, "note_x", "ACRN-SOFT", "2026-05-23T03:00:00Z")
                .await
                .unwrap()
        );
        let got = get_by_id(&pool, "note_x", "ACRN-SOFT")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(got.deleted_at.as_deref(), Some("2026-05-23T03:00:00Z"));
        // Critical: updated_at must change so incremental sync sees the tombstone.
        assert_eq!(got.updated_at, "2026-05-23T03:00:00Z");
    }

    #[tokio::test]
    async fn soft_delete_rejects_wrong_owner() {
        let pool = pool_with_two_accounts().await;
        insert(&pool, &note_sample("note_o", "ACRN-OWN"))
            .await
            .unwrap();
        assert!(
            !soft_delete(&pool, "note_o", "ACRN-OTHER", "2026-05-23T03:00:00Z")
                .await
                .unwrap()
        );
        // Note is still alive.
        assert!(get_by_id(&pool, "note_o", "ACRN-OWN")
            .await
            .unwrap()
            .unwrap()
            .deleted_at
            .is_none());
    }

    #[tokio::test]
    async fn restore_clears_deleted_at() {
        let pool = pool_with_account("ACRN-RES").await;
        insert(&pool, &note_sample("note_r", "ACRN-RES"))
            .await
            .unwrap();
        soft_delete(&pool, "note_r", "ACRN-RES", "2026-05-23T03:00:00Z")
            .await
            .unwrap();
        assert!(restore(&pool, "note_r", "ACRN-RES", "2026-05-23T04:00:00Z")
            .await
            .unwrap());
        let got = get_by_id(&pool, "note_r", "ACRN-RES")
            .await
            .unwrap()
            .unwrap();
        assert!(got.deleted_at.is_none());
        assert_eq!(got.updated_at, "2026-05-23T04:00:00Z");
    }

    #[tokio::test]
    async fn soft_delete_by_path_prefix_is_boundary_aware() {
        let pool = pool_with_account("ACRN-PRE").await;
        let mut alpha = note_sample("alpha", "ACRN-PRE");
        alpha.path = Some("team/alpha".into());
        let mut alphabeta = note_sample("alphabeta", "ACRN-PRE");
        alphabeta.path = Some("team/alphabeta".into());
        let mut unrelated = note_sample("unrelated", "ACRN-PRE");
        unrelated.path = Some("other/path".into());

        insert(&pool, &alpha).await.unwrap();
        insert(&pool, &alphabeta).await.unwrap();
        insert(&pool, &unrelated).await.unwrap();

        let affected =
            soft_delete_by_path_prefix(&pool, "ACRN-PRE", "team/alpha", "2026-05-23T05:00:00Z")
                .await
                .unwrap();
        // Only `team/alpha` matches; `team/alphabeta` does not.
        assert_eq!(affected, 1);

        let all = list_for_account(&pool, "ACRN-PRE", true).await.unwrap();
        let deleted: Vec<_> = all.iter().filter(|n| n.deleted_at.is_some()).collect();
        assert_eq!(deleted.len(), 1);
        assert_eq!(deleted[0].note_id, "alpha");
    }

    #[tokio::test]
    async fn rename_by_path_prefix_rewrites_descendants_boundary_aware() {
        let pool = pool_with_account("ACRN-RN").await;
        let mut root = note_sample("root", "ACRN-RN");
        root.path = Some("team".into());
        let mut deep = note_sample("deep", "ACRN-RN");
        deep.path = Some("team/sub/deep".into());
        let mut sibling = note_sample("sibling", "ACRN-RN");
        sibling.path = Some("teamfoo/x".into()); // boundary: must NOT be rewritten
        insert(&pool, &root).await.unwrap();
        insert(&pool, &deep).await.unwrap();
        insert(&pool, &sibling).await.unwrap();

        let affected = rename_by_path_prefix(
            &pool,
            "ACRN-RN",
            "team",
            "archive/team",
            "2026-05-23T05:00:00Z",
        )
        .await
        .unwrap();
        assert_eq!(affected, 2);

        let path = |id: &str, all: &[NoteRow]| -> Option<String> {
            all.iter()
                .find(|n| n.note_id == id)
                .and_then(|n| n.path.clone())
        };
        let all = list_for_account(&pool, "ACRN-RN", true).await.unwrap();
        // Exact match and deep descendant move; the suffix is preserved verbatim.
        assert_eq!(path("root", &all).as_deref(), Some("archive/team"));
        assert_eq!(path("deep", &all).as_deref(), Some("archive/team/sub/deep"));
        // The boundary sibling is untouched.
        assert_eq!(path("sibling", &all).as_deref(), Some("teamfoo/x"));

        // count_live_under_prefix sees the moved notes at the new prefix, none at old.
        assert_eq!(
            count_live_under_prefix(&pool, "ACRN-RN", "archive/team")
                .await
                .unwrap(),
            2
        );
        assert_eq!(
            count_live_under_prefix(&pool, "ACRN-RN", "team")
                .await
                .unwrap(),
            0
        );
    }

    #[tokio::test]
    async fn restore_by_path_prefix_restores_only_prefix() {
        let pool = pool_with_account("ACRN-RRP").await;
        let mut a = note_sample("a", "ACRN-RRP");
        a.path = Some("team/alpha/a".into());
        let mut b = note_sample("b", "ACRN-RRP");
        b.path = Some("team/beta/b".into());

        insert(&pool, &a).await.unwrap();
        insert(&pool, &b).await.unwrap();
        soft_delete_by_path_prefix(&pool, "ACRN-RRP", "team/alpha", "2026-05-23T05:00:00Z")
            .await
            .unwrap();
        soft_delete_by_path_prefix(&pool, "ACRN-RRP", "team/beta", "2026-05-23T05:00:00Z")
            .await
            .unwrap();

        let restored =
            restore_by_path_prefix(&pool, "ACRN-RRP", "team/alpha", "2026-05-23T06:00:00Z")
                .await
                .unwrap();
        assert_eq!(restored, 1);

        let active = list_for_account(&pool, "ACRN-RRP", false).await.unwrap();
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].note_id, "a");
    }

    #[tokio::test]
    async fn purge_expired_only_removes_old_trash() {
        let pool = pool_with_account("ACRN-NPE").await;
        let mut old = note_sample("old", "ACRN-NPE");
        old.deleted_at = Some("2026-06-01T00:00:00Z".into());
        let mut recent = note_sample("recent", "ACRN-NPE");
        recent.deleted_at = Some("2026-06-13T00:00:00Z".into());
        let live = note_sample("live", "ACRN-NPE");

        insert(&pool, &old).await.unwrap();
        insert(&pool, &recent).await.unwrap();
        insert(&pool, &live).await.unwrap();

        let purged = purge_expired(&pool, "2026-06-07T00:00:00Z").await.unwrap();
        assert_eq!(purged, 1);

        let remaining = list_for_account(&pool, "ACRN-NPE", true).await.unwrap();
        assert_eq!(remaining.len(), 2);
        assert!(remaining.iter().all(|n| n.note_id != "old"));
    }

    #[tokio::test]
    async fn update_metadata_with_matching_token() {
        let pool = pool_with_account("ACRN-META").await;
        insert(&pool, &note_sample("note_m", "ACRN-META"))
            .await
            .unwrap();

        let applied = update_metadata(
            &pool,
            "note_m",
            "ACRN-META",
            "2026-05-23T00:00:00Z",
            "2026-05-23T05:00:00Z",
            &MetadataPatch {
                note_type: Some(NoteType::decision()),
                path: Some(Some("decisions/foo")),
                frontmatter: Some(r#"{"status":"accepted"}"#),
                structure: None,
            },
        )
        .await
        .unwrap();
        assert!(applied);

        let got = get_by_id(&pool, "note_m", "ACRN-META")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(got.note_type, NoteType::decision());
        assert_eq!(got.path.as_deref(), Some("decisions/foo"));
        assert_eq!(got.frontmatter, r#"{"status":"accepted"}"#);
    }

    #[tokio::test]
    async fn update_metadata_rejects_stale_token() {
        let pool = pool_with_account("ACRN-STAL").await;
        insert(&pool, &note_sample("note_s", "ACRN-STAL"))
            .await
            .unwrap();

        let applied = update_metadata(
            &pool,
            "note_s",
            "ACRN-STAL",
            "2099-01-01T00:00:00Z", // wrong expected timestamp
            "2026-05-23T05:00:00Z",
            &MetadataPatch {
                note_type: Some(NoteType::project()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert!(!applied);
        // Note still has original type.
        let got = get_by_id(&pool, "note_s", "ACRN-STAL")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(got.note_type, NoteType::capture());
    }

    #[tokio::test]
    async fn update_metadata_path_to_null() {
        let pool = pool_with_account("ACRN-NULP").await;
        insert(&pool, &note_sample("note_n", "ACRN-NULP"))
            .await
            .unwrap();
        update_metadata(
            &pool,
            "note_n",
            "ACRN-NULP",
            "2026-05-23T00:00:00Z",
            "2026-05-23T05:00:00Z",
            &MetadataPatch {
                path: Some(None),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let got = get_by_id(&pool, "note_n", "ACRN-NULP")
            .await
            .unwrap()
            .unwrap();
        assert!(got.path.is_none());
    }
}
