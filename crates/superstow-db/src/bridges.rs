//! Bridges and their approval requests.
//!
//! A bridge is a row in `mcp_pairings` with a `public_key`: its wrapped key is
//! the shared key sealed to that public key in the browser. The server stores
//! the wrap and checks the bridge's token; it never sees the shared key.

use serde::{Deserialize, Serialize};
use sqlx::{Executor, FromRow, Sqlite};

use crate::error::DbError;
use crate::pool::DbPool;
use crate::sql::{bind_in, placeholders, MAX_IN_LIST};

#[derive(Debug, Clone, FromRow, Serialize, Deserialize)]
pub struct BridgeRequestRow {
    pub request_id: String,
    pub public_key: String,
    pub fingerprint: String,
    pub label: String,
    pub poll_secret_hash: String,
    pub status: String,
    /// Whose it is: while pending, the only account that may approve it, if the
    /// bridge was connected to one before; then the account that approved it.
    pub account_id: Option<String>,
    pub pairing_id: Option<String>,
    pub created_at: String,
    pub expires_at: String,
    /// Where the request came from, while it is pending; `None` after.
    pub source_ip: Option<String>,
    /// Why its last approval was refused (`bridge_limit`, `other_account`), if one was. Read
    /// only while the request is pending: an approved request's poll answers
    /// with its token, so a reason left from before is never shown. `None`
    /// from a database before the column.
    #[sqlx(default)]
    pub blocked_reason: Option<String>,
}

pub async fn insert_request(pool: &DbPool, row: &BridgeRequestRow) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO bridge_requests (request_id, public_key, fingerprint, label, \
         poll_secret_hash, status, account_id, pairing_id, created_at, expires_at, source_ip) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&row.request_id)
    .bind(&row.public_key)
    .bind(&row.fingerprint)
    .bind(&row.label)
    .bind(&row.poll_secret_hash)
    .bind(&row.status)
    .bind(&row.account_id)
    .bind(&row.pairing_id)
    .bind(&row.created_at)
    .bind(&row.expires_at)
    .bind(&row.source_ip)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn get_request(
    executor: impl Executor<'_, Database = Sqlite>,
    request_id: &str,
) -> Result<Option<BridgeRequestRow>, DbError> {
    Ok(
        sqlx::query_as::<_, BridgeRequestRow>("SELECT * FROM bridge_requests WHERE request_id = ?")
            .bind(request_id)
            .fetch_optional(executor)
            .await?,
    )
}

/// Pending, unexpired requests with this fingerprint. More than one is
/// possible (a bridge restarted, or someone is guessing); the caller decides.
pub async fn pending_by_fingerprint(
    pool: &DbPool,
    fingerprint: &str,
    now: &str,
) -> Result<Vec<BridgeRequestRow>, DbError> {
    Ok(sqlx::query_as::<_, BridgeRequestRow>(
        "SELECT * FROM bridge_requests \
         WHERE fingerprint = ? AND status = 'pending' AND expires_at > ? \
         ORDER BY created_at DESC",
    )
    .bind(fingerprint)
    .bind(now)
    .fetch_all(pool)
    .await?)
}

/// Record why an approval of a pending, unexpired request was refused. Its
/// status does not change: the same request can be approved again.
pub async fn block_request(
    executor: impl Executor<'_, Database = Sqlite>,
    request_id: &str,
    reason: &str,
    now: &str,
) -> Result<(), DbError> {
    sqlx::query(
        "UPDATE bridge_requests SET blocked_reason = ? \
         WHERE request_id = ? AND status = 'pending' AND expires_at > ?",
    )
    .bind(reason)
    .bind(request_id)
    .bind(now)
    .execute(executor)
    .await?;
    Ok(())
}

/// Move a request from `from` to `to`, and record whose it became. Only an
/// unexpired request moves, and only from the state the caller expects. A
/// request that leaves `pending` no longer needs its source IP, so it goes.
pub async fn transition_request(
    executor: impl Executor<'_, Database = Sqlite>,
    request_id: &str,
    from: &str,
    to: &str,
    account_id: Option<&str>,
    pairing_id: Option<&str>,
    now: &str,
) -> Result<bool, DbError> {
    let result = sqlx::query(
        "UPDATE bridge_requests SET status = ?, source_ip = NULL, \
           account_id = COALESCE(?, account_id), pairing_id = COALESCE(?, pairing_id) \
         WHERE request_id = ? AND status = ? AND expires_at > ?",
    )
    .bind(to)
    .bind(account_id)
    .bind(pairing_id)
    .bind(request_id)
    .bind(from)
    .bind(now)
    .execute(executor)
    .await?;
    Ok(result.rows_affected() > 0)
}

/// Drop requests past their lifetime, and revoke any bridge approved through
/// one but never collected: it holds a wrap no program will ever use, and it
/// would otherwise show as connected and be re-wrapped at every rotation. Its
/// version goes too: nobody ever held that wrap, so no rotation is owed for it.
pub async fn purge_expired_requests(pool: &DbPool, now: &str) -> Result<u64, DbError> {
    sqlx::query(
        "UPDATE mcp_pairings SET revoked_at = ?, wrapped_content_key = NULL, \
           shared_key_version = NULL \
         WHERE revoked_at IS NULL AND bearer_token_hash IS NULL AND public_key IS NOT NULL \
           AND pairing_id IN (SELECT pairing_id FROM bridge_requests \
                              WHERE status = 'approved' AND expires_at <= ?)",
    )
    .bind(now)
    .bind(now)
    .execute(pool)
    .await?;
    Ok(
        sqlx::query("DELETE FROM bridge_requests WHERE expires_at <= ?")
            .bind(now)
            .execute(pool)
            .await?
            .rows_affected(),
    )
}

/// Whether a revoked bridge still holds the current shared key: the key must
/// rotate before anything else is sealed under it.
pub async fn rotation_owed(
    executor: impl Executor<'_, Database = Sqlite>,
    account_id: &str,
) -> Result<bool, DbError> {
    let (n,): (i64,) = sqlx::query_as(
        "SELECT count(*) FROM mcp_pairings p JOIN accounts a ON a.account_id = p.account_id \
         WHERE p.account_id = ? AND p.public_key IS NOT NULL AND p.revoked_at IS NOT NULL \
           AND p.shared_key_version = a.shared_key_version",
    )
    .bind(account_id)
    .fetch_one(executor)
    .await?;
    Ok(n > 0)
}

/// Whether an active bridge of this account already has this public key.
pub async fn key_is_connected(
    executor: impl Executor<'_, Database = Sqlite>,
    account_id: &str,
    public_key: &str,
) -> Result<bool, DbError> {
    let (n,): (i64,) = sqlx::query_as(
        "SELECT count(*) FROM mcp_pairings \
         WHERE account_id = ? AND public_key = ? AND revoked_at IS NULL",
    )
    .bind(account_id)
    .bind(public_key)
    .fetch_one(executor)
    .await?;
    Ok(n > 0)
}

/// A bridge as the browser lists it and the auth layer checks it.
#[derive(Debug, Clone, FromRow, Serialize, Deserialize)]
pub struct BridgeRow {
    pub pairing_id: String,
    pub account_id: String,
    pub label: String,
    pub public_key: String,
    pub wrapped_content_key: Option<String>,
    pub shared_key_version: Option<i64>,
    pub bearer_token_hash: Option<String>,
    pub created_at: String,
    pub last_used_at: Option<String>,
    pub revoked_at: Option<String>,
    pub auto_accept_hourly_cap: Option<i64>,
    /// The version the bridge last reported; `None` until it reports one.
    pub client_version: Option<String>,
}

const BRIDGE_COLUMNS: &str = "pairing_id, account_id, label, public_key, wrapped_content_key, \
     shared_key_version, bearer_token_hash, created_at, last_used_at, revoked_at, \
     auto_accept_hourly_cap, client_version";

/// A bridge being recorded at approval.
pub struct NewBridge<'a> {
    pub pairing_id: &'a str,
    pub account_id: &'a str,
    pub label: &'a str,
    pub public_key: &'a str,
    pub wrapped_shared_key: &'a str,
    pub shared_key_version: i64,
    pub now: &'a str,
}

pub async fn insert_bridge(
    executor: impl Executor<'_, Database = Sqlite>,
    b: &NewBridge<'_>,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO mcp_pairings (pairing_id, account_id, label, wrapped_content_key, \
         pairing_key, bearer_token_hash, created_at, public_key, shared_key_version) \
         VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?)",
    )
    .bind(b.pairing_id)
    .bind(b.account_id)
    .bind(b.label)
    .bind(b.wrapped_shared_key)
    .bind(b.now)
    .bind(b.public_key)
    .bind(b.shared_key_version)
    .execute(executor)
    .await?;
    Ok(())
}

/// Set a bridge's token hash, once: the bridge collects its token a single
/// time, and a second collection must not mint another.
pub async fn set_token_once(
    executor: impl Executor<'_, Database = Sqlite>,
    pairing_id: &str,
    token_hash: &str,
) -> Result<bool, DbError> {
    let result = sqlx::query(
        "UPDATE mcp_pairings SET bearer_token_hash = ? \
         WHERE pairing_id = ? AND bearer_token_hash IS NULL AND revoked_at IS NULL \
           AND public_key IS NOT NULL",
    )
    .bind(token_hash)
    .bind(pairing_id)
    .execute(executor)
    .await?;
    Ok(result.rows_affected() > 0)
}

pub async fn get_bridge(
    executor: impl Executor<'_, Database = Sqlite>,
    pairing_id: &str,
) -> Result<Option<BridgeRow>, DbError> {
    Ok(sqlx::query_as::<_, BridgeRow>(&format!(
        "SELECT {BRIDGE_COLUMNS} FROM mcp_pairings WHERE pairing_id = ? AND public_key IS NOT NULL"
    ))
    .bind(pairing_id)
    .fetch_optional(executor)
    .await?)
}

/// The account's bridges, revoked ones included, newest first.
pub async fn list_bridges(pool: &DbPool, account_id: &str) -> Result<Vec<BridgeRow>, DbError> {
    Ok(sqlx::query_as::<_, BridgeRow>(&format!(
        "SELECT {BRIDGE_COLUMNS} FROM mcp_pairings \
         WHERE account_id = ? AND public_key IS NOT NULL ORDER BY created_at DESC"
    ))
    .bind(account_id)
    .fetch_all(pool)
    .await?)
}

/// Ids of the bridges that can still read: every one of them needs a new wrap
/// when the shared key rotates.
pub async fn active_bridge_ids(
    executor: impl Executor<'_, Database = Sqlite>,
    account_id: &str,
) -> Result<Vec<String>, DbError> {
    let rows: Vec<(String,)> = sqlx::query_as(
        "SELECT pairing_id FROM mcp_pairings \
         WHERE account_id = ? AND public_key IS NOT NULL AND revoked_at IS NULL",
    )
    .bind(account_id)
    .fetch_all(executor)
    .await?;
    Ok(rows.into_iter().map(|(id,)| id).collect())
}

pub async fn replace_wrap(
    executor: impl Executor<'_, Database = Sqlite>,
    account_id: &str,
    pairing_id: &str,
    wrapped_shared_key: &str,
    shared_key_version: i64,
) -> Result<bool, DbError> {
    let result = sqlx::query(
        "UPDATE mcp_pairings SET wrapped_content_key = ?, shared_key_version = ? \
         WHERE account_id = ? AND pairing_id = ? AND public_key IS NOT NULL \
           AND revoked_at IS NULL",
    )
    .bind(wrapped_shared_key)
    .bind(shared_key_version)
    .bind(account_id)
    .bind(pairing_id)
    .execute(executor)
    .await?;
    Ok(result.rows_affected() > 0)
}

/// Rename one of the account's connected bridges. False if it has no such
/// bridge, or that bridge is disconnected.
pub async fn rename_bridge(
    pool: &DbPool,
    account_id: &str,
    pairing_id: &str,
    label: &str,
) -> Result<bool, DbError> {
    let result = sqlx::query(
        "UPDATE mcp_pairings SET label = ? \
         WHERE account_id = ? AND pairing_id = ? AND public_key IS NOT NULL \
           AND revoked_at IS NULL",
    )
    .bind(label)
    .bind(account_id)
    .bind(pairing_id)
    .execute(pool)
    .await?;
    Ok(result.rows_affected() > 0)
}

/// Revoke a bridge: its token and its wrap go, now.
pub async fn revoke_bridge(
    executor: impl Executor<'_, Database = Sqlite>,
    account_id: &str,
    pairing_id: &str,
    now: &str,
) -> Result<bool, DbError> {
    let result = sqlx::query(
        "UPDATE mcp_pairings SET revoked_at = ?, bearer_token_hash = NULL, \
           wrapped_content_key = NULL \
         WHERE account_id = ? AND pairing_id = ? AND public_key IS NOT NULL \
           AND revoked_at IS NULL",
    )
    .bind(now)
    .bind(account_id)
    .bind(pairing_id)
    .execute(executor)
    .await?;
    Ok(result.rows_affected() > 0)
}

pub async fn shared_key_version(
    executor: impl Executor<'_, Database = Sqlite>,
    account_id: &str,
) -> Result<i64, DbError> {
    let (v,): (i64,) =
        sqlx::query_as("SELECT shared_key_version FROM accounts WHERE account_id = ?")
            .bind(account_id)
            .fetch_one(executor)
            .await?;
    Ok(v)
}

/// Move the account to shared key version `to`, if it is at `from`.
pub async fn move_shared_key_version(
    executor: impl Executor<'_, Database = Sqlite>,
    account_id: &str,
    from: i64,
    to: i64,
) -> Result<bool, DbError> {
    let result = sqlx::query(
        "UPDATE accounts SET shared_key_version = ? \
         WHERE account_id = ? AND shared_key_version = ?",
    )
    .bind(to)
    .bind(account_id)
    .bind(from)
    .execute(executor)
    .await?;
    Ok(result.rows_affected() > 0)
}

/// A shared note's head, for a bridge. Only for a live note whose level lets
/// agents read it; anything else is "not found", whatever it is.
#[derive(Debug, Clone, FromRow, Serialize, Deserialize)]
pub struct SharedHeadRow {
    pub note_id: String,
    pub snapshot_id: String,
    pub payload: String,
    pub seal_key: i64,
}

pub async fn shared_head(
    pool: &DbPool,
    account_id: &str,
    note_id: &str,
) -> Result<Option<SharedHeadRow>, DbError> {
    // The head is chosen first and only then checked: filtering on the key
    // before picking the head would hand back an older shared-era snapshot of
    // a note whose current head is sealed under the content key.
    Ok(sqlx::query_as::<_, SharedHeadRow>(concat!(
        "SELECT head.note_id, head.snapshot_id, head.payload, head.seal_key FROM ( \
           SELECT s.note_id, s.snapshot_id, s.payload, s.seal_key \
           FROM snapshots s JOIN notes n ON s.note_id = n.note_id \
           WHERE n.note_id = ? AND n.account_id = ? AND n.deleted_at IS NULL \
             AND n.access IN ('shared', 'trusted') ",
        head_first!("s"),
        " ) AS head WHERE head.seal_key > 0",
    ))
    .bind(note_id)
    .bind(account_id)
    .fetch_optional(pool)
    .await?)
}

/// The head of each of `note_ids` a bridge may read, as `shared_head` reads
/// one, without its body. A note it may not read is left out exactly as a
/// missing one is.
pub async fn shared_head_sizes(
    conn: &mut sqlx::SqliteConnection,
    account_id: &str,
    note_ids: &[&str],
) -> Result<Vec<crate::snapshots::HeadSize>, DbError> {
    crate::snapshots::head_sizes_where(
        conn,
        account_id,
        note_ids,
        "AND n.deleted_at IS NULL AND n.access IN ('shared', 'trusted') AND s.seal_key > 0",
    )
    .await
}

/// What a bridge proposal's row holds beside a `ProposalRow`.
#[derive(Debug, Clone, FromRow)]
pub struct ProposalSeal {
    pub seal_key: i64,
    pub meta: Option<String>,
    /// A proposal to move the note, rather than to write one.
    pub is_move: bool,
    /// What undoes an accepted move, sealed by the browser.
    pub undo_meta: Option<String>,
}

/// The key, sealed metadata and move columns of those of `proposal_ids` that are
/// bridge proposals, by id. Kept out of `ProposalRow` so the many places that build one
/// stay unchanged. By id because these columns sit after the body in the row, so
/// reading them for a whole account would read the whole proposal history.
pub async fn proposal_seals(
    pool: &DbPool,
    account_id: &str,
    proposal_ids: &[&str],
) -> Result<std::collections::HashMap<String, ProposalSeal>, DbError> {
    #[derive(FromRow)]
    struct Row {
        proposal_id: String,
        #[sqlx(flatten)]
        seal: ProposalSeal,
    }
    let mut seals = std::collections::HashMap::new();
    // Under SQLite's limit on bound variables, however long the list is.
    for ids in proposal_ids.chunks(MAX_IN_LIST) {
        let sql = format!(
            "SELECT proposal_id, seal_key, meta, is_move, undo_meta FROM proposals \
             WHERE account_id = ? AND seal_key > 0 AND proposal_id IN ({})",
            placeholders(ids.len())
        );
        let query = sqlx::query_as::<_, Row>(&sql).bind(account_id);
        for row in bind_in(query, ids).fetch_all(pool).await? {
            seals.insert(row.proposal_id, row.seal);
        }
    }
    Ok(seals)
}

/// Which key sealed a proposal (0 the content key, n shared key vn).
pub async fn proposal_seal_key(
    executor: impl Executor<'_, Database = Sqlite>,
    account_id: &str,
    proposal_id: &str,
) -> Result<i64, DbError> {
    let row: Option<(i64,)> =
        sqlx::query_as("SELECT seal_key FROM proposals WHERE proposal_id = ? AND account_id = ?")
            .bind(proposal_id)
            .bind(account_id)
            .fetch_optional(executor)
            .await?;
    Ok(row.map_or(0, |(key,)| key))
}

/// Proposals waiting under shared key version `key`.
pub async fn pending_under_key(
    executor: impl Executor<'_, Database = Sqlite>,
    account_id: &str,
    key: i64,
) -> Result<Vec<String>, DbError> {
    let rows: Vec<(String,)> = sqlx::query_as(
        "SELECT proposal_id FROM proposals \
         WHERE account_id = ? AND status = 'pending' AND seal_key = ?",
    )
    .bind(account_id)
    .bind(key)
    .fetch_all(executor)
    .await?;
    Ok(rows.into_iter().map(|(id,)| id).collect())
}

/// Record a bridge proposal's key and sealed metadata.
pub async fn set_proposal_seal(
    executor: impl Executor<'_, Database = Sqlite>,
    proposal_id: &str,
    seal_key: i64,
    meta: &str,
) -> Result<(), DbError> {
    sqlx::query("UPDATE proposals SET seal_key = ?, meta = ? WHERE proposal_id = ?")
        .bind(seal_key)
        .bind(meta)
        .bind(proposal_id)
        .execute(executor)
        .await?;
    Ok(())
}

/// Which key sealed a snapshot (0 the content key, n shared key vn).
pub async fn snapshot_seal_key(pool: &DbPool, snapshot_id: &str) -> Result<i64, DbError> {
    let row: Option<(i64,)> =
        sqlx::query_as("SELECT seal_key FROM snapshots WHERE snapshot_id = ?")
            .bind(snapshot_id)
            .fetch_optional(pool)
            .await?;
    Ok(row.map_or(0, |(k,)| k))
}
