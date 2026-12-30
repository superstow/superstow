//! How long earlier versions of a note are kept.
//!
//! The editor saves a version a moment after typing stops, so a note collects
//! many versions an hour. Recent ones are all kept; older ones are thinned to
//! one per editing session, then one per day, then removed. How far back each
//! step reaches depends on the account's plan (see [`HistoryRetention`]).
//!
//! What a version is: a re-seal (`body_of` set) is the same text under another
//! key, not a new version. Every snapshot of a note whose body id
//! (`COALESCE(body_of, snapshot_id)`) is the same is one version, dated by the
//! oldest of them, the time that text was first stored. A version that is kept
//! keeps its newest snapshot, the same text under the latest key it was sealed
//! with, and its oldest, which carries that time: without it a later sweep
//! would date the version by the re-seal, and could then remove it as a save
//! in the middle of a session or a day. The snapshots between go once they are
//! past the keep-everything window, except for the text the note holds now
//! (below). `body_of` is only ever
//! compared as an id, never followed to read the row it names, so removing
//! the snapshot a re-seal names loses no text.
//!
//! Never removed, whatever their age:
//! - every copy of the text the note holds now: its head (its newest snapshot,
//!   as `head_first!` picks it) and each older snapshot with the head's body
//!   id. An agent may have read any of them, and a base that is gone reads as
//!   its own text, so removing one would turn an accept of unchanged text into
//!   a conflict;
//! - the snapshot a pending proposal was written against (`base_snapshot_id`),
//!   which an accept and the review list read to tell whether the note moved;
//! - whatever undoing accepts could make the head again, and those accepts'
//!   bases. Accepts are undone newest first, each only while nothing was
//!   written after it, so they can reach down through a run of accept-written
//!   snapshots at the top of the note (two auto-accepts in a row, undone in
//!   turn from History), as far as the first snapshot written another way.
//!   Each such snapshot carries the agent it came from, so what lies under it
//!   stays the same once its proposal is deleted (30 days after the accept). A
//!   base is read from the proposal, so it is held only while that exists.
//!
//! A version whose snapshot is protected counts as kept, so its newest
//! snapshot stays too. Snapshots younger than the keep-everything window are
//! never removed. The delete statement re-checks all of this itself (see
//! `delete_batch`), so a save, a re-seal, a proposal or an accept that lands
//! after the sweep read a note cannot lose what it needs.
//!
//! Times are the RFC 3339 strings every stored time uses. They are parsed here
//! for the gaps between versions; the guard in the delete compares them as
//! text, which can misorder two times within the same second (the fractional
//! part varies in length), and that does not matter at these windows. A time
//! that does not parse is never removed, and neither is the version it dates.

use std::collections::{HashMap, HashSet};

use sqlx::{FromRow, Sqlite};
use time::format_description::well_known::Rfc3339;
use time::{Date, Duration, OffsetDateTime, UtcOffset};

use crate::error::DbError;
use crate::pool::DbPool;
use crate::sql::{placeholders, MAX_IN_LIST};

/// How far back one plan's thinning reaches. Each age is measured from now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Thinning {
    /// Versions up to this old keep one per editing session.
    pub per_session: Duration,
    /// Versions older than `per_session`, up to this old, keep one per UTC day.
    /// Older than this, versions go (a note's head never does).
    pub per_day: Duration,
}

/// The whole retention rule. The numbers are the server's to choose.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HistoryRetention {
    /// Every version this recent is kept, on every plan.
    pub keep_all: Duration,
    /// Versions of one note less than this far apart are one editing session;
    /// the session keeps its last.
    pub session_gap: Duration,
    /// How long after paid time ends the paid thinning still applies.
    pub lapse_grace: Duration,
    /// Never paid, or paid time that ended `lapse_grace` ago or earlier.
    pub free: Thinning,
    /// Paid time now, or within `lapse_grace` of ending.
    pub paid: Thinning,
}

/// How many accounts one read of the account list takes.
const ACCOUNT_PAGE: i64 = 100;
/// How many notes' snapshots are read and decided together.
const NOTE_PAGE: i64 = 200;
/// How many snapshots one delete statement removes: one short write each, so
/// a large account never holds the write lock for long. Leaves room under
/// [`MAX_IN_LIST`] for the statement's own values.
const DELETE_BATCH: usize = MAX_IN_LIST - 10;

/// Thin every account's earlier versions as of `now`, by `retention`. Returns
/// how many snapshots went. Reads one page of notes at a time and deletes in
/// short batches; each delete re-checks what must stay in the same statement
/// (see `delete_batch`), so a write that lands between the read and the
/// delete cannot lose a version it needs.
pub async fn prune(
    pool: &DbPool,
    retention: &HistoryRetention,
    now: OffsetDateTime,
) -> Result<u64, DbError> {
    let lapsed_before = now - retention.lapse_grace;
    let keep_all_since = iso(now - retention.keep_all);
    let mut removed = 0;
    let mut after_account = String::new();
    loop {
        let accounts: Vec<(String, Option<String>)> = sqlx::query_as(
            "SELECT account_id, paid_through_at FROM accounts WHERE account_id > ? \
             ORDER BY account_id LIMIT ?",
        )
        .bind(&after_account)
        .bind(ACCOUNT_PAGE)
        .fetch_all(pool)
        .await?;
        let Some((last, _)) = accounts.last() else {
            break;
        };
        after_account = last.clone();
        for (account_id, paid_through) in &accounts {
            let thinning = if on_free_rule(paid_through.as_deref(), lapsed_before) {
                &retention.free
            } else {
                &retention.paid
            };
            let rule = Rule {
                thinning,
                keep_all: retention.keep_all,
                session_gap: retention.session_gap,
                now,
            };
            removed += prune_account(pool, account_id, &rule, &keep_all_since).await?;
        }
    }
    Ok(removed)
}

/// Whether paid time ending at `paid_through` leaves the account on the free
/// rule: never paid, or ended at `lapsed_before` or earlier. A date that does
/// not parse is read as paid, the rule that keeps more.
fn on_free_rule(paid_through: Option<&str>, lapsed_before: OffsetDateTime) -> bool {
    match paid_through {
        None => true,
        Some(at) => parse(at).is_some_and(|at| at <= lapsed_before),
    }
}

/// One plan's rule, as of one instant.
struct Rule<'a> {
    thinning: &'a Thinning,
    keep_all: Duration,
    session_gap: Duration,
    now: OffsetDateTime,
}

#[derive(Debug, FromRow)]
struct SnapshotTime {
    note_id: String,
    snapshot_id: String,
    created_at: String,
    body: String,
    /// The agent whose edit wrote it, by an accept or landing without review.
    origin_pairing_id: Option<String>,
    origin_model: Option<String>,
}

/// An accepted proposal on one of the account's notes, read for its base only.
/// Whether it can still be undone depends on what was written to the note since
/// (see `to_remove`).
#[derive(Debug, FromRow)]
struct Accepted {
    target_note_id: String,
    resolved_at: String,
    base_snapshot_id: Option<String>,
}

async fn prune_account(
    pool: &DbPool,
    account_id: &str,
    rule: &Rule<'_>,
    keep_all_since: &str,
) -> Result<u64, DbError> {
    let pending_bases: Vec<(String,)> = sqlx::query_as(
        "SELECT base_snapshot_id FROM proposals \
         WHERE account_id = ? AND status = 'pending' AND base_snapshot_id IS NOT NULL",
    )
    .bind(account_id)
    .fetch_all(pool)
    .await?;
    let accepted: Vec<Accepted> = sqlx::query_as(
        "SELECT target_note_id, resolved_at, base_snapshot_id FROM proposals \
         WHERE account_id = ? AND status = 'accepted' \
           AND target_note_id IS NOT NULL AND resolved_at IS NOT NULL",
    )
    .bind(account_id)
    .fetch_all(pool)
    .await?;
    let protected: HashSet<String> = pending_bases.into_iter().map(|(id,)| id).collect();
    let mut accepted_on: HashMap<&str, Vec<&Accepted>> = HashMap::new();
    for a in &accepted {
        accepted_on
            .entry(a.target_note_id.as_str())
            .or_default()
            .push(a);
    }

    let mut removed = 0;
    let mut after_note = String::new();
    loop {
        let notes: Vec<(String,)> = sqlx::query_as(
            "SELECT note_id FROM notes WHERE account_id = ? AND note_id > ? \
             ORDER BY note_id LIMIT ?",
        )
        .bind(account_id)
        .bind(&after_note)
        .bind(NOTE_PAGE)
        .fetch_all(pool)
        .await?;
        let Some((last,)) = notes.last() else {
            break;
        };
        after_note = last.clone();

        let sql = snapshot_times_sql(notes.len());
        let mut query = sqlx::query_as::<_, SnapshotTime>(&sql);
        for (note_id,) in &notes {
            query = query.bind(note_id);
        }
        let rows = query.fetch_all(pool).await?;

        let mut doomed: Vec<&str> = Vec::new();
        for one_note in rows.chunk_by(|a, b| a.note_id == b.note_id) {
            let accepts = accepted_on
                .get(one_note[0].note_id.as_str())
                .map_or(&[][..], Vec::as_slice);
            doomed.extend(to_remove(one_note, &protected, accepts, rule));
        }
        for batch in doomed.chunks(DELETE_BATCH) {
            removed += delete_batch(pool, account_id, batch, keep_all_since).await?;
        }
    }
    Ok(removed)
}

/// The times and body ids of `n` notes' snapshots, each note's oldest first
/// in head order. Read from `idx_snapshots_note_history` alone: the table row
/// holds the sealed payload ahead of these columns, so reading them from it
/// would read every payload too.
fn snapshot_times_sql(n: usize) -> String {
    format!(
        "SELECT note_id, snapshot_id, created_at, COALESCE(body_of, snapshot_id) AS body, \
                origin_pairing_id, origin_model \
         FROM snapshots WHERE note_id IN ({}) ORDER BY note_id, created_at, rowid",
        placeholders(n)
    )
}

/// Delete `ids` from `account_id`'s notes, except what must stay, checked in
/// the same statement as the delete so it holds against writes that landed
/// after the sweep read the note:
/// - anything written since `keep_all_since`;
/// - every copy of the text the note holds now (its head among them);
/// - the base of a pending proposal, or of an accept that can still be undone;
/// - anything an undo could make the head again.
///
/// An undo is refused once anything was written to the note after the accept,
/// and it deletes what the accept wrote. So the accepts that can be undone are
/// the ones in the run of accept-written snapshots at the top of the note,
/// undone newest first, and each undo makes the snapshot below it the head.
/// A snapshot is safe to delete only when something newer than it was not
/// written by an accept (a save, a re-seal, a restore), since no undo reaches
/// past that; and an accept's base stays while nothing at or after it was
/// written another way.
async fn delete_batch(
    pool: &DbPool,
    account_id: &str,
    ids: &[&str],
    keep_all_since: &str,
) -> Result<u64, DbError> {
    let sql = delete_sql(ids.len());
    let mut query = sqlx::query::<Sqlite>(&sql);
    for id in ids {
        query = query.bind(*id);
    }
    Ok(query
        .bind(keep_all_since)
        .bind(account_id)
        .bind(account_id)
        .execute(pool)
        .await?
        .rows_affected())
}

/// Whether an agent's accepted edit wrote snapshot `$alias`: it carries that
/// agent. Never asked of the proposals, which are deleted in time while what
/// they wrote stays. A literal, so a statement can `concat!` it in.
macro_rules! accept_wrote {
    ($alias:literal) => {
        concat!("(", $alias, ".origin_pairing_id IS NOT NULL)")
    };
}

/// The guarded delete of `n` snapshots: see `delete_batch`.
fn delete_sql(n: usize) -> String {
    format!(
        concat!(
            "DELETE FROM snapshots WHERE snapshot_id IN ({}) \
               AND created_at < ? \
               AND note_id IN (SELECT note_id FROM notes WHERE account_id = ?) \
               AND COALESCE(body_of, snapshot_id) IS NOT \
                   (SELECT COALESCE(s2.body_of, s2.snapshot_id) FROM snapshots s2 \
                    WHERE s2.note_id = snapshots.note_id ",
            head_first!("s2"),
            ") \
               AND snapshot_id NOT IN \
                   (SELECT p.base_snapshot_id FROM proposals p \
                    WHERE p.account_id = ? AND p.base_snapshot_id IS NOT NULL \
                      AND (p.status = 'pending' \
                           OR (p.status = 'accepted' AND p.target_note_id IS NOT NULL \
                               AND NOT EXISTS (SELECT 1 FROM snapshots s3 \
                                               WHERE s3.note_id = p.target_note_id \
                                                 AND s3.created_at >= p.resolved_at \
                                                 AND NOT ",
            accept_wrote!("s3"),
            ")))) \
               AND EXISTS (SELECT 1 FROM snapshots s4 \
                           WHERE s4.note_id = snapshots.note_id \
                             AND (s4.created_at > snapshots.created_at \
                                  OR (s4.created_at = snapshots.created_at \
                                      AND s4.rowid > snapshots.rowid)) \
                             AND NOT ",
            accept_wrote!("s4"),
            ")"
        ),
        placeholders(n)
    )
}

/// Which plan's rule a note's history is kept by.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeptBy {
    /// Never paid, or paid time that ended `lapse_grace` ago or earlier.
    Free,
    /// Paid time now, or within `lapse_grace` of ending.
    Paid,
}

/// A note's history as the browser lists it: what the sweep keeps.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NoteHistory {
    /// Newest first. The first is the text the note holds now.
    pub versions: Vec<ListedVersion>,
    /// The rule its versions are kept by, or `None` where nothing is removed.
    pub kept_by: Option<KeptBy>,
}

/// One version of a note, as History lists it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListedVersion {
    /// The snapshot it opens from: its newest, under the latest key the text
    /// was sealed with.
    pub snapshot_id: String,
    /// Its body id: every re-seal of the text shares it.
    pub body_id: String,
    /// When its text was stored: the oldest of its snapshots still kept.
    pub created_at: String,
    /// The text the note holds now.
    pub current: bool,
    /// The agent whose accepted edit wrote it, when one did.
    pub author: Option<VersionAuthor>,
}

/// The agent behind an accepted edit.
#[derive(Debug, Clone, PartialEq, Eq, FromRow)]
pub struct VersionAuthor {
    pub pairing_id: String,
    pub model: Option<String>,
}

/// The versions of `account_id`'s note `note_id` that the history rule keeps
/// as of `now`, newest first. With `retention` the list is what the sweep
/// would leave if it ran now, decided by the same rule and guards (see
/// `to_remove`), so a version due to go is not shown and the list does not
/// change when the sweep runs. Without it (a server without plans) every
/// version is listed. `None` for a note that is not the account's, or is in
/// the trash. Reads ids and times only, never a sealed body.
pub async fn list_versions(
    pool: &DbPool,
    account_id: &str,
    note_id: &str,
    retention: Option<&HistoryRetention>,
    now: OffsetDateTime,
) -> Result<Option<NoteHistory>, DbError> {
    let note: Option<(Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT n.deleted_at, a.paid_through_at FROM notes n \
         JOIN accounts a ON a.account_id = n.account_id \
         WHERE n.note_id = ? AND n.account_id = ?",
    )
    .bind(note_id)
    .bind(account_id)
    .fetch_optional(pool)
    .await?;
    let Some((None, paid_through)) = note else {
        return Ok(None);
    };
    let rows = sqlx::query_as::<_, SnapshotTime>(&snapshot_times_sql(1))
        .bind(note_id)
        .fetch_all(pool)
        .await?;
    let mut kept_by = None;
    let mut doomed: HashSet<&str> = HashSet::new();
    if let Some(retention) = retention {
        let free = on_free_rule(paid_through.as_deref(), now - retention.lapse_grace);
        kept_by = Some(if free { KeptBy::Free } else { KeptBy::Paid });
        let pending: Vec<(String,)> = sqlx::query_as(
            "SELECT base_snapshot_id FROM proposals \
             WHERE account_id = ? AND target_note_id = ? AND status = 'pending' \
               AND base_snapshot_id IS NOT NULL",
        )
        .bind(account_id)
        .bind(note_id)
        .fetch_all(pool)
        .await?;
        let protected: HashSet<String> = pending.into_iter().map(|(id,)| id).collect();
        let accepted: Vec<Accepted> = sqlx::query_as(
            "SELECT target_note_id, resolved_at, base_snapshot_id FROM proposals \
             WHERE account_id = ? AND target_note_id = ? AND status = 'accepted' \
               AND resolved_at IS NOT NULL",
        )
        .bind(account_id)
        .bind(note_id)
        .fetch_all(pool)
        .await?;
        let accepts: Vec<&Accepted> = accepted.iter().collect();
        let rule = Rule {
            thinning: if free {
                &retention.free
            } else {
                &retention.paid
            },
            keep_all: retention.keep_all,
            session_gap: retention.session_gap,
            now,
        };
        doomed.extend(to_remove(&rows, &protected, &accepts, &rule));
    }

    let head_body = rows.last().map(|r| r.body.as_str());
    // One entry per body id, in the order its oldest kept snapshot was
    // written; each takes its newest kept snapshot to open from.
    let mut versions: Vec<ListedVersion> = Vec::new();
    let mut by_body: HashMap<&str, usize> = HashMap::new();
    for row in rows
        .iter()
        .filter(|r| !doomed.contains(r.snapshot_id.as_str()))
    {
        let at = *by_body.entry(row.body.as_str()).or_insert_with(|| {
            versions.push(ListedVersion {
                snapshot_id: String::new(),
                body_id: row.body.clone(),
                created_at: row.created_at.clone(),
                current: Some(row.body.as_str()) == head_body,
                author: None,
            });
            versions.len() - 1
        });
        let version = &mut versions[at];
        version.snapshot_id = row.snapshot_id.clone();
        // Only the snapshot the agent's edit wrote carries the agent; a
        // re-seal of that text is not the agent's write.
        if row.snapshot_id == row.body {
            version.author = row
                .origin_pairing_id
                .as_ref()
                .map(|pairing_id| VersionAuthor {
                    pairing_id: pairing_id.clone(),
                    model: row.origin_model.clone(),
                });
        }
    }
    versions.reverse();
    Ok(Some(NoteHistory { versions, kept_by }))
}

/// One version of a note: every snapshot with one body id.
struct Version {
    /// When its text was first stored: the oldest of its snapshots. `None`
    /// when one of them has a time that does not parse.
    first_at: Option<OffsetDateTime>,
    /// Its oldest snapshot, which dates it, by position in the note's rows.
    oldest: usize,
    /// Its newest snapshot, by position in the note's rows.
    newest: usize,
    /// One of its snapshots must stay, so the version is kept.
    pinned: bool,
}

/// Which of one note's snapshots go. `rows` are that note's snapshots, oldest
/// first in the order `head_first!` reads backwards, so the last is the head.
/// `accepts` are the accepted proposals on this note.
fn to_remove<'a>(
    rows: &'a [SnapshotTime],
    protected: &HashSet<String>,
    accepts: &[&Accepted],
    rule: &Rule<'_>,
) -> Vec<&'a str> {
    let Some(head) = rows.len().checked_sub(1) else {
        return Vec::new();
    };
    let times: Vec<Option<OffsetDateTime>> = rows.iter().map(|r| parse(&r.created_at)).collect();

    // Pinned: every copy of the text the note holds now (the head among them),
    // a referenced snapshot, and whatever an undo could make the head again.
    let mut pinned: Vec<bool> = rows.iter().map(|r| r.body == rows[head].body).collect();
    // Accepts are undone newest first, each only while nothing was written
    // after it, and each undo deletes what its accept wrote. So walk down from
    // the head while each snapshot is one an accept wrote (it carries the
    // agent): the snapshot below each is what its undo restores. The first
    // snapshot written another way ends what undo can reach. These stay once
    // the proposal is deleted and its undo with it: each is the text an
    // agent's edit replaced, often the person's own.
    let accept_wrote = |row: &SnapshotTime| row.origin_pairing_id.is_some();
    let mut top = head;
    while top > 0 && accept_wrote(&rows[top]) {
        top -= 1;
        pinned[top] = true;
    }
    let reach = (!accept_wrote(&rows[top])).then(|| rows[top].created_at.as_str());
    // An accept that can still be undone reopens its proposal, which needs its
    // base: one with nothing at or after it written another way. Times compare
    // as text, as the undo's own check does.
    let undoable_bases: HashSet<&str> = accepts
        .iter()
        .filter(|a| reach.is_none_or(|reach| a.resolved_at.as_str() > reach))
        .filter_map(|a| a.base_snapshot_id.as_deref())
        .collect();
    for (i, row) in rows.iter().enumerate() {
        pinned[i] |= protected.contains(&row.snapshot_id)
            || undoable_bases.contains(row.snapshot_id.as_str());
    }
    let keep_all_since = rule.now - rule.keep_all;
    let mut keep_row: Vec<bool> = pinned
        .iter()
        .zip(&times)
        .map(|(&pin, at)| pin || !matches!(at, Some(at) if *at < keep_all_since))
        .collect();

    let mut versions: Vec<Version> = Vec::new();
    let mut by_body: HashMap<&str, usize> = HashMap::new();
    for (i, row) in rows.iter().enumerate() {
        let v = *by_body.entry(row.body.as_str()).or_insert_with(|| {
            versions.push(Version {
                first_at: times[i],
                oldest: i,
                newest: i,
                pinned: false,
            });
            versions.len() - 1
        });
        let version = &mut versions[v];
        version.newest = i;
        version.first_at = match (version.first_at, times[i]) {
            (Some(a), Some(b)) => Some(a.min(b)),
            _ => None,
        };
        version.pinned |= pinned[i];
    }

    let mut keep_version = vec![false; versions.len()];
    for (k, version) in versions.iter().enumerate() {
        let next = versions.get(k + 1).map(|v| v.first_at);
        keep_version[k] = version.pinned || version_kept(version.first_at, next, rule);
    }
    for (k, version) in versions.iter().enumerate() {
        if keep_version[k] {
            keep_row[version.oldest] = true;
            keep_row[version.newest] = true;
        }
    }
    rows.iter()
        .zip(keep_row)
        .filter(|(_, keep)| !keep)
        .map(|(row, _)| row.snapshot_id.as_str())
        .collect()
}

/// Whether a version first stored at `at` is kept, given when the note's next
/// version was first stored (`None` for the last version; `Some(None)` when
/// that time does not parse).
fn version_kept(
    at: Option<OffsetDateTime>,
    next: Option<Option<OffsetDateTime>>,
    rule: &Rule<'_>,
) -> bool {
    let Some(at) = at else { return true };
    let age = rule.now - at;
    if age <= rule.keep_all {
        return true;
    }
    let Some(next) = next else { return true };
    let Some(next) = next else { return true };
    if age <= rule.thinning.per_session {
        // The last of its session: the next version came a full gap later.
        next - at >= rule.session_gap
    } else if age <= rule.thinning.per_day {
        // The last of its UTC day, among the versions still here. With the
        // daily sweep, a version spends days 1 to 30 in the session band
        // first, so this runs on what the session pass left: a session that
        // ran past midnight is down to its last version, on the later day,
        // and its 23:59 version is already gone. Only a sweep over older data
        // that was never thinned keeps both sides of midnight.
        utc_date(next) != utc_date(at)
    } else {
        false
    }
}

fn utc_date(at: OffsetDateTime) -> Date {
    at.to_offset(UtcOffset::UTC).date()
}

fn parse(at: &str) -> Option<OffsetDateTime> {
    OffsetDateTime::parse(at, &Rfc3339).ok()
}

fn iso(at: OffsetDateTime) -> String {
    at.format(&Rfc3339)
        .expect("Rfc3339 formatting is infallible")
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::accounts::{self, tests::sample as account_sample, AccountRow};
    use crate::notes::{self, tests::note_sample};
    use crate::pool::test_pool;
    use crate::snapshots::{self, SnapshotRow};

    /// The rule as the hosted server sets it.
    pub(crate) const RETENTION: HistoryRetention = HistoryRetention {
        keep_all: Duration::hours(24),
        session_gap: Duration::minutes(10),
        lapse_grace: Duration::days(30),
        free: Thinning {
            per_session: Duration::days(7),
            per_day: Duration::days(7),
        },
        paid: Thinning {
            per_session: Duration::days(30),
            per_day: Duration::days(90),
        },
    };

    pub(crate) const NOW: &str = "2026-12-01T12:00:00Z";
    const FREE: &str = "ACRN-FREE";
    const PAID: &str = "ACRN-PAID";
    const PAIRING: &str = "pairing";

    pub(crate) fn now() -> OffsetDateTime {
        parse(NOW).unwrap()
    }

    /// `d` before now, as stored times are written.
    fn ago(d: Duration) -> String {
        iso(now() - d)
    }

    async fn pool_with(accounts: &[(&str, Option<String>)]) -> DbPool {
        let pool = test_pool().await;
        for (account, paid_through) in accounts {
            accounts::insert(
                &pool,
                &AccountRow {
                    paid_through_at: paid_through.clone(),
                    ..account_sample(account)
                },
            )
            .await
            .unwrap();
            notes::insert(&pool, &note_sample(&note_of(account), account))
                .await
                .unwrap();
        }
        crate::pairings::insert_for_tests(&pool, PAIRING, accounts[0].0, NOW)
            .await
            .unwrap();
        pool
    }

    /// A free account that never paid and a paid one, a note in each.
    async fn both_plans() -> DbPool {
        pool_with(&[(FREE, None), (PAID, Some("2099-01-01T00:00:00Z".into()))]).await
    }

    fn note_of(account: &str) -> String {
        format!("{account}-note")
    }

    async fn save(pool: &DbPool, account: &str, id: &str, at: &str) {
        snapshots::insert(pool, &row(account, id, at))
            .await
            .unwrap();
    }

    async fn reseal(pool: &DbPool, account: &str, id: &str, of: &str, at: &str) {
        snapshots::insert_reseal(pool, &row(account, id, at), &snapshot_id(account, of))
            .await
            .unwrap();
    }

    /// Snapshot ids are unique across accounts: each test names them within
    /// its account.
    fn snapshot_id(account: &str, id: &str) -> String {
        format!("{account}:{id}")
    }

    fn row(account: &str, id: &str, at: &str) -> SnapshotRow {
        SnapshotRow {
            snapshot_id: snapshot_id(account, id),
            note_id: note_of(account),
            payload: "sealed".into(),
            nonce: String::new(),
            associated_data: String::new(),
            op_count: 0,
            created_at: at.into(),
        }
    }

    /// What is left of the account's note, oldest first.
    async fn left(pool: &DbPool, account: &str) -> Vec<String> {
        sqlx::query_as::<_, (String,)>(
            "SELECT snapshot_id FROM snapshots WHERE note_id = ? ORDER BY created_at, rowid",
        )
        .bind(note_of(account))
        .fetch_all(pool)
        .await
        .unwrap()
        .into_iter()
        .map(|(id,)| id.trim_start_matches(&snapshot_id(account, "")).to_string())
        .collect()
    }

    async fn run(pool: &DbPool) -> u64 {
        prune(pool, &RETENTION, now()).await.unwrap()
    }

    /// A proposal on the free account's own note: see `proposal_on`.
    async fn proposal(pool: &DbPool, id: &str, status: &str, base: &str, resolved_at: &str) {
        proposal_on(pool, id, status, "note", base, resolved_at).await;
    }

    #[tokio::test]
    async fn every_version_from_the_last_day_is_kept() {
        let pool = both_plans().await;
        for account in [FREE, PAID] {
            for (id, minutes) in [("a", 23 * 60), ("b", 23 * 60 - 1), ("c", 120), ("d", 1)] {
                save(&pool, account, id, &ago(Duration::minutes(minutes))).await;
            }
        }
        assert_eq!(run(&pool).await, 0);
        for account in [FREE, PAID] {
            assert_eq!(
                left(&pool, account).await,
                ["a", "b", "c", "d"],
                "{account}"
            );
        }
    }

    #[tokio::test]
    async fn a_burst_of_saves_keeps_only_its_last() {
        let pool = both_plans().await;
        let start = Duration::days(3);
        for account in [FREE, PAID] {
            for i in 0..5 {
                let at = ago(start - Duration::minutes(i));
                save(&pool, account, &format!("burst{i}"), &at).await;
            }
            save(&pool, account, "head", &ago(Duration::hours(1))).await;
        }
        assert_eq!(run(&pool).await, 8);
        for account in [FREE, PAID] {
            assert_eq!(left(&pool, account).await, ["burst4", "head"], "{account}");
        }
    }

    #[tokio::test]
    async fn two_sessions_fifteen_minutes_apart_are_both_kept() {
        let pool = both_plans().await;
        let start = Duration::days(3);
        for account in [FREE, PAID] {
            save(&pool, account, "first", &ago(start)).await;
            save(
                &pool,
                account,
                "second",
                &ago(start - Duration::minutes(15)),
            )
            .await;
            save(&pool, account, "head", &ago(Duration::hours(1))).await;
        }
        assert_eq!(run(&pool).await, 0);
        for account in [FREE, PAID] {
            assert_eq!(left(&pool, account).await, ["first", "second", "head"]);
        }
    }

    /// Past seven days the free plan keeps nothing but the head; paid time
    /// still keeps each session.
    #[tokio::test]
    async fn the_free_plan_removes_versions_older_than_seven_days() {
        let pool = both_plans().await;
        for account in [FREE, PAID] {
            save(&pool, account, "eight_days", &ago(Duration::days(8))).await;
            save(&pool, account, "six_days", &ago(Duration::days(6))).await;
            save(&pool, account, "head", &ago(Duration::hours(1))).await;
        }
        assert_eq!(run(&pool).await, 1);
        assert_eq!(left(&pool, FREE).await, ["six_days", "head"]);
        assert_eq!(left(&pool, PAID).await, ["eight_days", "six_days", "head"]);
    }

    /// From 30 to 90 days paid time keeps the last version of each UTC day;
    /// under 30 days it still keeps each session, however many in a day.
    #[tokio::test]
    async fn paid_time_keeps_one_version_a_day_from_thirty_to_ninety_days() {
        let pool = both_plans().await;
        for (id, at) in [
            ("day95", "2026-08-28T12:00:00Z"),
            ("day40_morning", "2026-10-22T03:00:00Z"),
            ("day40_evening", "2026-10-22T15:00:00Z"),
            ("day39_early", "2026-10-23T01:00:00Z"),
            ("day20_morning", "2026-11-11T03:00:00Z"),
            ("day20_evening", "2026-11-11T15:00:00Z"),
            ("head", "2026-12-01T11:00:00Z"),
        ] {
            save(&pool, PAID, id, at).await;
        }
        assert_eq!(run(&pool).await, 2);
        assert_eq!(
            left(&pool, PAID).await,
            [
                "day40_evening",
                "day39_early",
                "day20_morning",
                "day20_evening",
                "head"
            ]
        );
    }

    /// A session that runs past midnight, swept daily as the server does: in
    /// its first 30 days it is thinned to its last version, so by the time it
    /// reaches the per-day band only that one is left, on the second day.
    #[tokio::test]
    async fn a_session_past_midnight_keeps_only_its_last_version() {
        let pool = both_plans().await;
        for (id, at) in [
            ("before_midnight", "2026-10-21T23:55:00Z"),
            ("last_before_midnight", "2026-10-21T23:59:00Z"),
            ("session_last", "2026-10-22T00:01:00Z"),
            ("head", "2026-10-25T11:00:00Z"),
        ] {
            save(&pool, PAID, id, at).await;
        }
        let two_days_on = parse("2026-10-24T12:00:00Z").unwrap();
        assert_eq!(prune(&pool, &RETENTION, two_days_on).await.unwrap(), 2);
        assert_eq!(left(&pool, PAID).await, ["session_last", "head"]);
        // Today, 40 days on, the day band has nothing more to remove.
        assert_eq!(run(&pool).await, 0);
        assert_eq!(left(&pool, PAID).await, ["session_last", "head"]);
    }

    #[tokio::test]
    async fn a_note_keeps_its_head_however_old() {
        let pool = both_plans().await;
        for account in [FREE, PAID] {
            save(&pool, account, "older", &ago(Duration::days(200))).await;
            save(&pool, account, "head", &ago(Duration::days(100))).await;
        }
        assert_eq!(run(&pool).await, 2);
        for account in [FREE, PAID] {
            assert_eq!(left(&pool, account).await, ["head"], "{account}");
        }
    }

    /// A share and a rotation re-seal the same text: one version, dated when
    /// the text was written. Kept, it keeps its newest snapshot, the text
    /// under the latest key, and its first, which dates it, and drops the
    /// copies between.
    #[tokio::test]
    async fn a_kept_version_keeps_its_first_copy_and_newest_re_seal() {
        let pool = both_plans().await;
        save(&pool, FREE, "text", &ago(Duration::days(3))).await;
        reseal(&pool, FREE, "shared", "text", &ago(Duration::days(2))).await;
        reseal(&pool, FREE, "rotated", "shared", &ago(Duration::hours(30))).await;
        save(&pool, FREE, "head", &ago(Duration::hours(1))).await;

        assert_eq!(run(&pool).await, 1);
        assert_eq!(left(&pool, FREE).await, ["text", "rotated", "head"]);
        // The kept copy still names the text it carries.
        let (body_of,): (Option<String>,) =
            sqlx::query_as("SELECT body_of FROM snapshots WHERE snapshot_id = ?")
                .bind(snapshot_id(FREE, "rotated"))
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(body_of, Some(snapshot_id(FREE, "text")));
    }

    /// Sessions are measured from when each text was written: a re-seal does
    /// not move its version's time, so one 3 minutes before the next edit does
    /// not join the two into one session. A version that is not its session's
    /// last goes with every copy of its text.
    #[tokio::test]
    async fn re_seals_do_not_count_as_versions() {
        let pool = both_plans().await;
        let start = Duration::days(3);
        // One version, re-sealed 9 minutes on; the next edit 12 minutes after
        // the text was written: two sessions.
        save(&pool, FREE, "own_session", &ago(start)).await;
        reseal(
            &pool,
            FREE,
            "own_session_shared",
            "own_session",
            &ago(start - Duration::minutes(9)),
        )
        .await;
        // A burst whose first version was re-sealed before the second edit.
        save(&pool, FREE, "burst0", &ago(start - Duration::minutes(12))).await;
        reseal(
            &pool,
            FREE,
            "burst0_shared",
            "burst0",
            &ago(start - Duration::minutes(13)),
        )
        .await;
        save(&pool, FREE, "burst1", &ago(start - Duration::minutes(14))).await;
        save(&pool, FREE, "head", &ago(Duration::hours(1))).await;

        assert_eq!(run(&pool).await, 2);
        assert_eq!(
            left(&pool, FREE).await,
            ["own_session", "own_session_shared", "burst1", "head"]
        );
    }

    /// Every copy of the text the note holds now stays, re-seals and all. An
    /// agent may have read any of them, and a base that is gone reads as its
    /// own text, so dropping an older copy would turn a later accept of the
    /// same text into a conflict.
    #[tokio::test]
    async fn every_copy_of_the_current_text_is_kept() {
        let pool = both_plans().await;
        save(&pool, FREE, "text", &ago(Duration::days(10))).await;
        reseal(&pool, FREE, "read", "text", &ago(Duration::days(2))).await;
        reseal(&pool, FREE, "head", "read", &ago(Duration::minutes(1))).await;
        assert_eq!(run(&pool).await, 0);
        assert_eq!(left(&pool, FREE).await, ["text", "read", "head"]);
        let moved = crate::snapshots::body_moved_from(
            &pool,
            FREE,
            &note_of(FREE),
            &snapshot_id(FREE, "read"),
        )
        .await
        .unwrap();
        assert!(
            !moved,
            "an agent that read the older copy read the same text"
        );
    }

    /// A pending proposal's base stays, whatever its age, and so does the
    /// newest copy of its text. An accepted proposal that can still be undone
    /// keeps its base and the version the undo puts back. Rejected proposals,
    /// and accepts the note has moved on from, hold nothing.
    #[tokio::test]
    async fn snapshots_proposals_still_need_are_kept() {
        let pool = pool_with(&[(FREE, None)]).await;
        let old = Duration::days(60);
        save(&pool, FREE, "pending_base", &ago(old)).await;
        reseal(
            &pool,
            FREE,
            "pending_base_shared",
            "pending_base",
            &ago(old - Duration::minutes(1)),
        )
        .await;
        save(&pool, FREE, "rejected_base", &ago(old - Duration::hours(1))).await;
        save(&pool, FREE, "moved_on_base", &ago(old - Duration::hours(2))).await;
        save(
            &pool,
            FREE,
            "moved_on_accept",
            &ago(old - Duration::hours(3)),
        )
        .await;
        // Read by an agent, saved over a minute later, then the accept landed:
        // undoing it makes `before_accept` the head again.
        save(&pool, FREE, "undo_base", &ago(Duration::days(3))).await;
        let before_accept = ago(Duration::days(3) - Duration::minutes(1));
        save(&pool, FREE, "before_accept", &before_accept).await;
        let accepted_at = ago(Duration::days(3) - Duration::minutes(2));
        save(&pool, FREE, "accepted", &accepted_at).await;

        proposal(&pool, "p_pending", "pending", "pending_base", "").await;
        proposal(&pool, "p_rejected", "rejected", "rejected_base", &ago(old)).await;
        let moved_on_at = ago(old - Duration::hours(3));
        proposal(
            &pool,
            "p_moved_on",
            "accepted",
            "moved_on_base",
            &moved_on_at,
        )
        .await;
        proposal(&pool, "p_undoable", "accepted", "undo_base", &accepted_at).await;

        assert_eq!(run(&pool).await, 3);
        assert_eq!(
            left(&pool, FREE).await,
            [
                "pending_base",
                "pending_base_shared",
                "undo_base",
                "before_accept",
                "accepted"
            ]
        );
    }

    /// Paid thinning lasts 30 days after paid time ends, up to and including
    /// the instant it ends; from then on the free rule applies.
    #[tokio::test]
    async fn the_paid_rule_lasts_thirty_days_after_paid_time_ends() {
        let ended = |days: i64| Some(ago(Duration::days(days)));
        // (account, paid through, whether the paid rule still applies)
        let cases = [
            ("ACRN-NEVER-PAID", None, false),
            (
                "ACRN-PAID-NOW",
                Some("2099-01-01T00:00:00Z".to_string()),
                true,
            ),
            ("ACRN-ENDED-DAY29", ended(29), true),
            ("ACRN-ENDED-DAY30", ended(30), false),
            ("ACRN-ENDED-DAY31", ended(31), false),
        ];
        let accounts: Vec<(&str, Option<String>)> =
            cases.iter().map(|(a, p, _)| (*a, p.clone())).collect();
        let pool = pool_with(&accounts).await;
        for (account, _, _) in &cases {
            save(&pool, account, "twenty_days", &ago(Duration::days(20))).await;
            save(&pool, account, "head", &ago(Duration::hours(1))).await;
        }
        run(&pool).await;
        for (account, _, paid_rule) in &cases {
            let expected: &[&str] = if *paid_rule {
                &["twenty_days", "head"]
            } else {
                &["head"]
            };
            assert_eq!(left(&pool, account).await, expected, "{account}");
        }
    }

    /// The stored figure counts heads only, and thinning never removes one.
    #[tokio::test]
    async fn thinning_leaves_the_stored_figure_right() {
        let pool = both_plans().await;
        for account in [FREE, PAID] {
            for i in 0..3 {
                save(
                    &pool,
                    account,
                    &format!("v{i}"),
                    &ago(Duration::days(100 - i)),
                )
                .await;
            }
        }
        assert_eq!(run(&pool).await, 4);
        for account in [FREE, PAID] {
            assert_eq!(
                crate::billing::stored_usage(&pool, account).await.unwrap(),
                crate::billing::storage_bytes(&pool, account).await.unwrap()
            );
        }
    }

    /// More notes than one page and more removals than one delete batch.
    #[tokio::test]
    async fn pages_and_batches_cover_everything() {
        let pool = pool_with(&[(FREE, None)]).await;
        let notes = NOTE_PAGE as usize + 3;
        for n in 0..notes {
            let note_id = format!("note{n:04}");
            notes::insert(&pool, &note_sample(&note_id, FREE))
                .await
                .unwrap();
            for i in 0..4 {
                snapshots::insert(
                    &pool,
                    &SnapshotRow {
                        note_id: note_id.clone(),
                        ..row(
                            FREE,
                            &format!("{note_id}-{i}"),
                            &ago(Duration::days(40 - i)),
                        )
                    },
                )
                .await
                .unwrap();
            }
        }
        assert!(notes * 3 > DELETE_BATCH);
        assert_eq!(run(&pool).await, (notes * 3) as u64);
        let (heads,): (i64,) = sqlx::query_as("SELECT count(*) FROM snapshots")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(heads, notes as i64);
    }

    /// A snapshot in another note of `account`, its id named within the account.
    async fn save_in(pool: &DbPool, account: &str, note: &str, id: &str, at: &str) {
        let note_id = format!("{account}-{note}");
        if notes::get_by_id(pool, &note_id, account)
            .await
            .unwrap()
            .is_none()
        {
            notes::insert(pool, &note_sample(&note_id, account))
                .await
                .unwrap();
        }
        snapshots::insert(
            pool,
            &SnapshotRow {
                note_id,
                ..row(account, id, at)
            },
        )
        .await
        .unwrap();
    }

    /// A proposal on `note` of the free account, written against `base`. An
    /// accepted one marks the snapshot saved at `at` as its own, as an accept does.
    async fn proposal_on(pool: &DbPool, id: &str, status: &str, note: &str, base: &str, at: &str) {
        sqlx::query(
            "INSERT INTO proposals (proposal_id, account_id, target_note_id, pairing_id, \
                                    body_ciphertext, status, created_at, resolved_at, \
                                    base_snapshot_id) \
             VALUES (?, ?, ?, ?, 'p', ?, ?, ?, ?)",
        )
        .bind(id)
        .bind(FREE)
        .bind(format!("{FREE}-{note}"))
        .bind(PAIRING)
        .bind(status)
        .bind(ago(Duration::days(200)))
        .bind((status != "pending").then_some(at))
        .bind(snapshot_id(FREE, base))
        .execute(pool)
        .await
        .unwrap();
        if status == "accepted" {
            sqlx::query(
                "UPDATE snapshots SET origin_pairing_id = ? WHERE note_id = ? AND created_at = ?",
            )
            .bind(PAIRING)
            .bind(format!("{FREE}-{note}"))
            .bind(at)
            .execute(pool)
            .await
            .unwrap();
        }
    }

    /// The delete itself refuses what must stay, whatever the plan read
    /// before it named: each case is a snapshot the guard alone protects.
    #[tokio::test]
    async fn the_delete_guard_holds_on_its_own() {
        let pool = both_plans().await;
        let since = ago(RETENTION.keep_all);
        let delete = |account: &'static str, ids: Vec<String>| {
            let pool = pool.clone();
            let since = since.clone();
            async move {
                let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
                delete_batch(&pool, account, &ids, &since).await.unwrap()
            }
        };
        let id = |name: &str| snapshot_id(FREE, name);

        // The head, and every older copy of the text it holds.
        save_in(&pool, FREE, "copies", "text", &ago(Duration::days(10))).await;
        sqlx::query(
            "INSERT INTO snapshots (snapshot_id, note_id, payload, created_at, body_of) \
             VALUES (?, ?, 'sealed', ?, ?)",
        )
        .bind(id("text_head"))
        .bind(format!("{FREE}-copies"))
        .bind(ago(Duration::days(9)))
        .bind(id("text"))
        .execute(&pool)
        .await
        .unwrap();
        assert_eq!(delete(FREE, vec![id("text_head")]).await, 0, "the head");
        assert_eq!(
            delete(FREE, vec![id("text")]).await,
            0,
            "a copy of the head's text"
        );

        // Anything from the last 24 hours.
        save_in(&pool, FREE, "recent", "recent", &ago(Duration::hours(2))).await;
        save_in(
            &pool,
            FREE,
            "recent",
            "recent_head",
            &ago(Duration::hours(1)),
        )
        .await;
        assert_eq!(
            delete(FREE, vec![id("recent")]).await,
            0,
            "the last 24 hours"
        );

        // Another account's snapshot, named under this one.
        save(&pool, PAID, "theirs", &ago(Duration::days(10))).await;
        save(&pool, PAID, "theirs_head", &ago(Duration::days(9))).await;
        let theirs = vec![snapshot_id(PAID, "theirs")];
        assert_eq!(delete(FREE, theirs.clone()).await, 0, "another account");
        assert_eq!(delete(PAID, theirs).await, 1, "its own account");

        // A pending proposal's base, and an undoable accept's base and the
        // version its undo restores. The accept's snapshot is the head.
        for name in ["pending_base", "plain", "pending_head"] {
            let at = ago(Duration::days(match name {
                "pending_base" => 10,
                "plain" => 9,
                _ => 8,
            }));
            save_in(&pool, FREE, "pending", name, &at).await;
        }
        proposal_on(&pool, "p_pending", "pending", "pending", "pending_base", "").await;
        assert_eq!(
            delete(FREE, vec![id("pending_base")]).await,
            0,
            "a pending base"
        );
        let accepted_at = ago(Duration::days(8));
        for (name, at) in [
            ("accept_base", ago(Duration::days(10))),
            ("restored", ago(Duration::days(9))),
            ("accepted", accepted_at.clone()),
        ] {
            save_in(&pool, FREE, "accept", name, &at).await;
        }
        proposal_on(
            &pool,
            "p_accepted",
            "accepted",
            "accept",
            "accept_base",
            &accepted_at,
        )
        .await;
        assert_eq!(
            delete(FREE, vec![id("accept_base")]).await,
            0,
            "an undoable accept's base"
        );
        assert_eq!(
            delete(FREE, vec![id("restored")]).await,
            0,
            "what its undo restores"
        );

        // A chain of accepts: undoing the head's, then the one before it, puts
        // back the oldest text, and reopens the first proposal on its base.
        let chain_at = |days: i64| ago(Duration::days(days));
        for (name, days) in [("chain_old", 10), ("chain_a1", 9), ("chain_a2", 8)] {
            save_in(&pool, FREE, "chain", name, &chain_at(days)).await;
        }
        proposal_on(
            &pool,
            "p_chain1",
            "accepted",
            "chain",
            "chain_base",
            &chain_at(9),
        )
        .await;
        proposal_on(
            &pool,
            "p_chain2",
            "accepted",
            "chain",
            "chain_a1",
            &chain_at(8),
        )
        .await;
        save_in(&pool, FREE, "chain", "chain_base", &chain_at(11)).await;
        assert_eq!(
            delete(FREE, vec![id("chain_old")]).await,
            0,
            "what a chained undo restores"
        );
        assert_eq!(
            delete(FREE, vec![id("chain_base")]).await,
            0,
            "the base of an accept further down the chain"
        );

        // Unprotected snapshots of the same shape do go: the one before a head
        // no accept wrote, and an old version nothing names.
        assert_eq!(
            delete(FREE, vec![id("plain")]).await,
            1,
            "nothing protects it"
        );
        save_in(&pool, FREE, "accept", "after", &ago(Duration::days(7))).await;
        assert_eq!(
            delete(FREE, vec![id("restored")]).await,
            1,
            "once the note moved on, the accept cannot be undone"
        );
    }

    /// An accept that lands while the sweep runs, after it read which accepts
    /// can be undone and before it deletes: the delete still keeps the version
    /// the undo puts back, so the undo leaves the note its old text.
    #[tokio::test]
    async fn an_accept_during_the_sweep_keeps_what_its_undo_restores() {
        let pool = pool_with(&[(FREE, None)]).await;
        save(&pool, FREE, "old_head", &ago(Duration::days(10))).await;
        // The sweep read the accepts whose bases it must respect: none yet.
        let undoable: Vec<&Accepted> = Vec::new();
        // The accept lands.
        let accepted_at = iso(OffsetDateTime::now_utc());
        save(&pool, FREE, "accepted", &accepted_at).await;
        proposal(&pool, "p", "accepted", "old_head", &accepted_at).await;
        // The sweep reads the note and decides with what it read before.
        let rows: Vec<SnapshotTime> = sqlx::query_as(&snapshot_times_sql(1))
            .bind(note_of(FREE))
            .fetch_all(&pool)
            .await
            .unwrap();
        let rule = Rule {
            thinning: &RETENTION.free,
            keep_all: RETENTION.keep_all,
            session_gap: RETENTION.session_gap,
            now: now(),
        };
        let doomed = to_remove(&rows, &HashSet::new(), &undoable, &rule);
        assert!(doomed.is_empty(), "{doomed:?}");
        // The delete refuses it too, whatever the plan named.
        let old_head = snapshot_id(FREE, "old_head");
        let gone = delete_batch(&pool, FREE, &[&old_head], &ago(RETENTION.keep_all))
            .await
            .unwrap();
        assert_eq!(gone, 0);

        // The undo deletes the accept's snapshot; the old text is the head.
        crate::snapshots::delete_for_note_at(&pool, &note_of(FREE), FREE, &accepted_at)
            .await
            .unwrap();
        assert_eq!(left(&pool, FREE).await, ["old_head"]);
    }

    async fn query_plan(pool: &DbPool, sql: &str, binds: usize) -> String {
        let explain = format!("EXPLAIN QUERY PLAN {sql}");
        let mut query = sqlx::query_as::<_, (i64, i64, i64, String)>(&explain);
        for i in 0..binds {
            query = query.bind(format!("v{i}"));
        }
        query
            .fetch_all(pool)
            .await
            .unwrap()
            .into_iter()
            .map(|(_, _, _, detail)| detail)
            .collect::<Vec<_>>()
            .join("\n")
    }

    /// The sweep reads every snapshot's time and body id; from the table that
    /// means reading every sealed payload as well. An index holds them all.
    #[tokio::test]
    async fn the_sweep_reads_snapshot_times_from_an_index_alone() {
        let pool = test_pool().await;
        let plan = query_plan(&pool, &snapshot_times_sql(3), 3).await;
        assert!(
            plan.contains("USING COVERING INDEX idx_snapshots_note_history"),
            "{plan}"
        );
    }

    /// The delete's checks for what an accept wrote read the same index, never
    /// a payload, and never every proposal for each snapshot it deletes.
    #[tokio::test]
    async fn the_delete_finds_what_accepts_wrote_from_the_index() {
        let pool = test_pool().await;
        let plan = query_plan(&pool, &delete_sql(2), 2 + 3).await;
        for alias in ["s3", "s4"] {
            let read = format!("SEARCH {alias} USING COVERING INDEX idx_snapshots_note_history");
            assert!(plan.contains(&read), "{plan}");
        }
        assert!(!plan.contains("SCAN proposals"), "{plan}");
    }

    /// Undo `at`'s accept on the free note, as the undo does: only when
    /// nothing was written after it, then by deleting what it wrote.
    async fn undo(pool: &DbPool, at: &str) {
        let note = note_of(FREE);
        assert!(
            !crate::snapshots::written_after(pool, FREE, &note, at)
                .await
                .unwrap(),
            "the undo is allowed"
        );
        crate::snapshots::delete_for_note_at(pool, &note, FREE, at)
            .await
            .unwrap();
    }

    /// Accepts on the free note, each written against the one before:
    /// `(snapshot, days ago, base)`. Returns when each landed.
    async fn accepts(pool: &DbPool, chain: &[(&str, i64, &str)]) -> Vec<String> {
        let mut times = Vec::new();
        for (name, days, base) in chain {
            let at = ago(Duration::days(*days));
            save(pool, FREE, name, &at).await;
            proposal(pool, &format!("p_{name}"), "accepted", base, &at).await;
            times.push(at);
        }
        times
    }

    /// Two accepts that can be undone in turn, the first written against text
    /// ten days old: the sweep keeps that text, and undoing both, newest
    /// first, leaves it as the note's head.
    #[tokio::test]
    async fn undoing_two_accepts_in_turn_gets_the_old_text_back() {
        let pool = pool_with(&[(FREE, None)]).await;
        save(&pool, FREE, "old_text", &ago(Duration::days(10))).await;
        let at = accepts(&pool, &[("a1", 3, "old_text"), ("a2", 2, "a1")]).await;
        assert_eq!(run(&pool).await, 0);
        undo(&pool, &at[1]).await;
        undo(&pool, &at[0]).await;
        assert_eq!(left(&pool, FREE).await, ["old_text"]);
    }

    /// Three in turn: every step back stays, and anything older goes.
    #[tokio::test]
    async fn undoing_three_accepts_in_turn_gets_the_old_text_back() {
        let pool = pool_with(&[(FREE, None)]).await;
        save(&pool, FREE, "older", &ago(Duration::days(12))).await;
        save(&pool, FREE, "old_text", &ago(Duration::days(10))).await;
        let at = accepts(
            &pool,
            &[("a1", 9, "old_text"), ("a2", 8, "a1"), ("a3", 7, "a2")],
        )
        .await;
        assert_eq!(run(&pool).await, 1);
        assert_eq!(left(&pool, FREE).await, ["old_text", "a1", "a2", "a3"]);
        for at in at.iter().rev() {
            undo(&pool, at).await;
        }
        assert_eq!(left(&pool, FREE).await, ["old_text"]);
    }

    /// A save of the person's own between two accepts: undo cannot reach past
    /// it, so only what the later accept's undo restores is kept.
    #[tokio::test]
    async fn a_save_between_accepts_ends_what_undo_can_reach() {
        let pool = pool_with(&[(FREE, None)]).await;
        save(&pool, FREE, "old_text", &ago(Duration::days(20))).await;
        accepts(&pool, &[("a1", 12, "old_text")]).await;
        save(&pool, FREE, "own_save", &ago(Duration::days(11))).await;
        let at = accepts(&pool, &[("a2", 10, "own_save")]).await;
        assert_eq!(run(&pool).await, 2);
        assert_eq!(left(&pool, FREE).await, ["own_save", "a2"]);
        undo(&pool, &at[0]).await;
        assert_eq!(left(&pool, FREE).await, ["own_save"]);
    }

    /// A version keeps the time its text was written through any number of
    /// sweeps: its first copy stays beside its newest re-seal, so a later
    /// sweep does not date it by the re-seal, which could make it a save in
    /// the middle of a session (or of a day) and remove text the rule keeps.
    /// Each case sweeps today and again a day later; what is left, and when
    /// History says each version was written, do not change.
    #[tokio::test]
    async fn a_re_sealed_version_keeps_its_time_through_later_sweeps() {
        // (snapshot, the snapshot it re-seals, when)
        type Row = (&'static str, Option<&'static str>, &'static str);
        // (case, account, rows, what every sweep leaves)
        type Case = (
            &'static str,
            &'static str,
            &'static [Row],
            &'static [&'static str],
        );
        let cases: [Case; 3] = [
            (
                "paid, shared 5 minutes after the save, edited 12 minutes after it",
                PAID,
                &[
                    ("a", None, "2026-11-11T10:00:00Z"),
                    ("a_shared", Some("a"), "2026-11-11T10:05:00Z"),
                    ("b", None, "2026-11-11T10:12:00Z"),
                    ("head", None, "2026-12-01T11:00:00Z"),
                ],
                &["a", "a_shared", "b", "head"],
            ),
            (
                "free, the same within its seven days",
                FREE,
                &[
                    ("a", None, "2026-11-27T10:00:00Z"),
                    ("a_shared", Some("a"), "2026-11-27T10:05:00Z"),
                    ("b", None, "2026-11-27T10:12:00Z"),
                    ("head", None, "2026-12-01T11:00:00Z"),
                ],
                &["a", "a_shared", "b", "head"],
            ),
            (
                "paid, the day's last version re-sealed after midnight",
                PAID,
                &[
                    ("a", None, "2026-10-20T23:58:00Z"),
                    ("a_shared", Some("a"), "2026-10-21T00:03:00Z"),
                    ("b", None, "2026-10-21T12:00:00Z"),
                    ("head", None, "2026-12-01T11:00:00Z"),
                ],
                &["a", "a_shared", "b", "head"],
            ),
        ];
        for (case, account, rows, kept) in cases {
            let pool = both_plans().await;
            for (id, of, at) in rows {
                match of {
                    Some(of) => reseal(&pool, account, id, of, at).await,
                    None => save(&pool, account, id, at).await,
                }
            }
            let dated = |pool: DbPool, at: OffsetDateTime| async move {
                list_versions(&pool, account, &note_of(account), Some(&RETENTION), at)
                    .await
                    .unwrap()
                    .unwrap()
                    .versions
                    .into_iter()
                    .map(|v| v.created_at)
                    .collect::<Vec<_>>()
            };
            let before = dated(pool.clone(), now()).await;
            for later in [Duration::ZERO, Duration::days(1), Duration::days(2)] {
                prune(&pool, &RETENTION, now() + later).await.unwrap();
                assert_eq!(left(&pool, account).await, kept, "{case}, {later}");
                assert_eq!(dated(pool.clone(), now() + later).await, before, "{case}");
            }
        }
    }

    /// What is listed, who each version is by, and what the sweep keeps do not
    /// depend on the proposals: they are the same once the timed clean-up has
    /// deleted them. Above all, the person's own text under an agent's edit
    /// stays, however old, while nothing was written over that edit.
    #[tokio::test]
    async fn deleting_settled_proposals_changes_no_version() {
        enum By {
            Person,
            Agent,
            ReSeal(&'static str),
        }
        // (snapshot, who wrote it, days ago)
        type Row = (&'static str, By, i64);
        // (case, rows, kept on the free rule, kept on the paid rule)
        type Case = (
            &'static str,
            &'static [Row],
            &'static [&'static str],
            &'static [&'static str],
        );
        let cases: [Case; 4] = [
            (
                "an agent's edit on top",
                &[("mine", By::Person, 100), ("edit", By::Agent, 31)],
                &["mine", "edit"],
                &["mine", "edit"],
            ),
            (
                "a run of them",
                &[
                    ("mine", By::Person, 100),
                    ("edit1", By::Agent, 40),
                    ("edit2", By::Agent, 31),
                ],
                &["mine", "edit1", "edit2"],
                &["mine", "edit1", "edit2"],
            ),
            (
                "saved over since",
                &[
                    ("mine", By::Person, 100),
                    ("edit", By::Agent, 31),
                    ("later", By::Person, 5),
                ],
                &["later"],
                &["edit", "later"],
            ),
            (
                "re-sealed since",
                &[
                    ("mine", By::Person, 100),
                    ("edit", By::Agent, 31),
                    ("shared", By::ReSeal("edit"), 3),
                ],
                &["edit", "shared"],
                &["edit", "shared"],
            ),
        ];
        for (case, rows, free, paid) in cases {
            for (paid_through, kept) in [(None, free), (Some("2099-01-01T00:00:00Z"), paid)] {
                for deleted in [false, true] {
                    let pool = pool_with(&[(FREE, paid_through.map(String::from))]).await;
                    let mut base = "";
                    for (id, by, days) in rows {
                        let at = ago(Duration::days(*days));
                        match by {
                            By::ReSeal(of) => reseal(&pool, FREE, id, of, &at).await,
                            _ => save(&pool, FREE, id, &at).await,
                        }
                        if matches!(by, By::Agent) {
                            proposal(&pool, id, "accepted", base, &at).await;
                        }
                        base = id;
                    }
                    let before = history(&pool, FREE, Some(&RETENTION)).await;
                    if deleted {
                        let cutoff = ago(Duration::days(30));
                        crate::proposals::delete_settled_batch(&pool, &cutoff, 100)
                            .await
                            .unwrap();
                        let (left,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM proposals")
                            .fetch_one(&pool)
                            .await
                            .unwrap();
                        assert_eq!(left, 0, "{case}");
                    }
                    let what = format!("{case}, paid {paid_through:?}, deleted {deleted}");
                    assert_eq!(
                        history(&pool, FREE, Some(&RETENTION)).await,
                        before,
                        "{what}"
                    );
                    run(&pool).await;
                    assert_eq!(left(&pool, FREE).await, kept, "{what}");
                    assert_eq!(
                        history(&pool, FREE, Some(&RETENTION)).await,
                        before,
                        "{what}"
                    );
                }
            }
        }
    }

    /* ─────────────────────── what History lists ─────────────────────── */

    async fn history(
        pool: &DbPool,
        account: &str,
        retention: Option<&HistoryRetention>,
    ) -> NoteHistory {
        list_versions(pool, account, &note_of(account), retention, now())
            .await
            .unwrap()
            .expect("the account's own note")
    }

    /// The snapshots History opens the note's versions from, newest first.
    async fn listed(pool: &DbPool, account: &str) -> Vec<String> {
        history(pool, account, Some(&RETENTION))
            .await
            .versions
            .into_iter()
            .map(|v| short(account, &v.snapshot_id))
            .collect()
    }

    fn short(account: &str, id: &str) -> String {
        id.trim_start_matches(&snapshot_id(account, "")).to_string()
    }

    /// History shows what the sweep keeps, by the same rule and guards: a
    /// version the next sweep would remove is not listed, so running the
    /// sweep changes nothing on screen. A server without plans lists every
    /// version.
    #[tokio::test]
    async fn history_lists_what_the_sweep_keeps() {
        let pool = both_plans().await;
        for account in [FREE, PAID] {
            save(&pool, account, "pending_base", &ago(Duration::days(40))).await;
            save(&pool, account, "eight_days", &ago(Duration::days(8))).await;
            save(&pool, account, "burst0", &ago(Duration::days(3))).await;
            let burst1 = ago(Duration::days(3) - Duration::minutes(1));
            save(&pool, account, "burst1", &burst1).await;
            save(&pool, account, "head", &ago(Duration::hours(1))).await;
        }
        // Kept on the free plan only because a proposal waits on it; paid
        // time keeps it as its day's last version.
        proposal(&pool, "p_pending", "pending", "pending_base", "").await;

        let expected = [
            (FREE, KeptBy::Free, vec!["head", "burst1", "pending_base"]),
            (
                PAID,
                KeptBy::Paid,
                vec!["head", "burst1", "eight_days", "pending_base"],
            ),
        ];
        for (account, kept_by, versions) in &expected {
            assert_eq!(listed(&pool, account).await, *versions, "{account}");
            let shown = history(&pool, account, Some(&RETENTION)).await;
            assert_eq!(shown.kept_by, Some(*kept_by));
            assert!(shown.versions[0].current && !shown.versions[1].current);
        }
        run(&pool).await;
        for (account, _, versions) in &expected {
            assert_eq!(listed(&pool, account).await, *versions, "{account}");
            let mut left = left(&pool, account).await;
            left.reverse();
            assert_eq!(left, *versions, "{account}");
        }

        let pool = both_plans().await;
        save(&pool, FREE, "eight_days", &ago(Duration::days(8))).await;
        save(&pool, FREE, "head", &ago(Duration::hours(1))).await;
        let unthinned = history(&pool, FREE, None).await;
        assert_eq!(unthinned.kept_by, None);
        assert_eq!(unthinned.versions.len(), 2);
    }

    /// A share and a rotation re-seal one text: History lists it once, dated
    /// when the text was written, and opens it from its newest copy, under
    /// the latest key. A version an accepted edit wrote names that agent; a
    /// re-seal of it is still the agent's version.
    #[tokio::test]
    async fn history_lists_a_text_once_and_names_the_agent_that_wrote_it() {
        let pool = both_plans().await;
        let written = ago(Duration::hours(6));
        save(&pool, FREE, "text", &written).await;
        reseal(&pool, FREE, "shared", "text", &ago(Duration::hours(5))).await;
        let accepted_at = ago(Duration::hours(4));
        save(&pool, FREE, "agent_edit", &accepted_at).await;
        proposal(&pool, "p_accepted", "accepted", "shared", &accepted_at).await;
        reseal(
            &pool,
            FREE,
            "rotated",
            "agent_edit",
            &ago(Duration::hours(3)),
        )
        .await;
        save(&pool, FREE, "head", &ago(Duration::hours(1))).await;

        let shown = history(&pool, FREE, Some(&RETENTION)).await.versions;
        let rows: Vec<(String, String, Option<String>)> = shown
            .iter()
            .map(|v| {
                (
                    short(FREE, &v.snapshot_id),
                    v.created_at.clone(),
                    v.author.as_ref().map(|a| a.pairing_id.clone()),
                )
            })
            .collect();
        assert_eq!(
            rows,
            [
                ("head".into(), ago(Duration::hours(1)), None),
                ("rotated".into(), accepted_at, Some(PAIRING.into())),
                ("shared".into(), written, None),
            ]
        );
    }
}
