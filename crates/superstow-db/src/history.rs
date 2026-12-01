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
//! keeps its newest snapshot: the same text under the latest key it was sealed
//! with. Its older snapshots go once they are past the keep-everything window.
//! `body_of` is only ever compared as an id, never followed to read the row it
//! names, so removing the snapshot a re-seal names loses nothing.
//!
//! Never removed, whatever their age:
//! - each note's head (its newest snapshot, as `head_first!` picks it);
//! - the snapshot a pending proposal was written against (`base_snapshot_id`),
//!   which an accept and the review list read to tell whether the note moved;
//! - for an accepted proposal that can still be undone (nothing written to the
//!   note after it), its base, and the snapshot just before the one the accept
//!   wrote, which is the head an undo puts back.
//!
//! A version whose snapshot is protected counts as kept, so its newest
//! snapshot stays too. Snapshots younger than the keep-everything window are
//! never removed.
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
/// short batches; the guard on each delete re-checks the head, the pending
/// proposals' bases and the keep-everything window in the same statement, so a
/// write that lands between the read and the delete cannot lose a version it
/// needs.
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
}

/// An accepted proposal that can still be undone: nothing was written to its
/// note after it.
#[derive(Debug, FromRow)]
struct Undoable {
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
    let undoable: Vec<Undoable> = sqlx::query_as(
        "SELECT p.target_note_id, p.resolved_at, p.base_snapshot_id FROM proposals p \
         WHERE p.account_id = ? AND p.status = 'accepted' \
           AND p.target_note_id IS NOT NULL AND p.resolved_at IS NOT NULL \
           AND NOT EXISTS (SELECT 1 FROM snapshots s WHERE s.note_id = p.target_note_id \
                             AND s.created_at > p.resolved_at)",
    )
    .bind(account_id)
    .fetch_all(pool)
    .await?;
    let mut protected: HashSet<String> = pending_bases.into_iter().map(|(id,)| id).collect();
    protected.extend(undoable.iter().filter_map(|u| u.base_snapshot_id.clone()));
    let mut undo_points: HashMap<&str, Vec<&str>> = HashMap::new();
    for u in &undoable {
        undo_points
            .entry(u.target_note_id.as_str())
            .or_default()
            .push(u.resolved_at.as_str());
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

        let sql = format!(
            "SELECT note_id, snapshot_id, created_at, COALESCE(body_of, snapshot_id) AS body \
             FROM snapshots WHERE note_id IN ({}) ORDER BY note_id, created_at, rowid",
            placeholders(notes.len())
        );
        let mut query = sqlx::query_as::<_, SnapshotTime>(&sql);
        for (note_id,) in &notes {
            query = query.bind(note_id);
        }
        let rows = query.fetch_all(pool).await?;

        let mut doomed: Vec<&str> = Vec::new();
        for one_note in rows.chunk_by(|a, b| a.note_id == b.note_id) {
            let undo = undo_points
                .get(one_note[0].note_id.as_str())
                .map_or(&[][..], Vec::as_slice);
            doomed.extend(to_remove(one_note, &protected, undo, rule));
        }
        for batch in doomed.chunks(DELETE_BATCH) {
            removed += delete_batch(pool, account_id, batch, keep_all_since).await?;
        }
    }
    Ok(removed)
}

/// Delete `ids` from `account_id`'s notes, except a note's head, a pending
/// proposal's base and anything written since `keep_all_since`, checked in the
/// same statement as the delete.
async fn delete_batch(
    pool: &DbPool,
    account_id: &str,
    ids: &[&str],
    keep_all_since: &str,
) -> Result<u64, DbError> {
    let sql = format!(
        concat!(
            "DELETE FROM snapshots WHERE snapshot_id IN ({}) \
               AND created_at < ? \
               AND note_id IN (SELECT note_id FROM notes WHERE account_id = ?) \
               AND snapshot_id NOT IN (SELECT base_snapshot_id FROM proposals \
                                       WHERE account_id = ? AND status = 'pending' \
                                         AND base_snapshot_id IS NOT NULL) \
               AND rowid IS NOT (SELECT s2.rowid FROM snapshots s2 \
                                 WHERE s2.note_id = snapshots.note_id ",
            head_first!("s2"),
            ")"
        ),
        placeholders(ids.len())
    );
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

/// One version of a note: every snapshot with one body id.
struct Version {
    /// When its text was first stored: the oldest of its snapshots. `None`
    /// when one of them has a time that does not parse.
    first_at: Option<OffsetDateTime>,
    /// Its newest snapshot, by position in the note's rows.
    newest: usize,
    /// One of its snapshots must stay, so the version is kept.
    pinned: bool,
}

/// Which of one note's snapshots go. `rows` are that note's snapshots, oldest
/// first in the order `head_first!` reads backwards, so the last is the head.
/// `undo_points` are the `resolved_at` of accepted proposals on this note that
/// can still be undone.
fn to_remove<'a>(
    rows: &'a [SnapshotTime],
    protected: &HashSet<String>,
    undo_points: &[&str],
    rule: &Rule<'_>,
) -> Vec<&'a str> {
    let Some(head) = rows.len().checked_sub(1) else {
        return Vec::new();
    };
    let times: Vec<Option<OffsetDateTime>> = rows.iter().map(|r| parse(&r.created_at)).collect();

    // Pinned: the head, a referenced snapshot, and the snapshot an undo would
    // make the head again (the newest written before the accept's own).
    let mut pinned = vec![false; rows.len()];
    pinned[head] = true;
    for resolved_at in undo_points {
        // Text order, as `head_first!` and the undo's own check read times.
        if let Some(i) = rows
            .iter()
            .rposition(|r| r.created_at.as_str() < *resolved_at)
        {
            pinned[i] = true;
        }
    }
    for (i, row) in rows.iter().enumerate() {
        pinned[i] |= protected.contains(&row.snapshot_id);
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
        // The last of its UTC day.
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

    async fn proposal(pool: &DbPool, id: &str, status: &str, base: &str, resolved_at: &str) {
        sqlx::query(
            "INSERT INTO proposals (proposal_id, account_id, target_note_id, pairing_id, \
                                    body_ciphertext, status, created_at, resolved_at, \
                                    base_snapshot_id) \
             VALUES (?, ?, ?, ?, 'p', ?, ?, ?, ?)",
        )
        .bind(id)
        .bind(FREE)
        .bind(note_of(FREE))
        .bind(PAIRING)
        .bind(status)
        .bind(ago(Duration::days(200)))
        .bind((status != "pending").then_some(resolved_at))
        .bind(snapshot_id(FREE, base))
        .execute(pool)
        .await
        .unwrap();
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
    /// under the latest key, and drops the copies under older keys.
    #[tokio::test]
    async fn a_kept_version_keeps_its_newest_re_seal() {
        let pool = both_plans().await;
        save(&pool, FREE, "text", &ago(Duration::days(3))).await;
        reseal(&pool, FREE, "shared", "text", &ago(Duration::days(2))).await;
        reseal(&pool, FREE, "rotated", "shared", &ago(Duration::hours(30))).await;
        save(&pool, FREE, "head", &ago(Duration::hours(1))).await;

        assert_eq!(run(&pool).await, 2);
        assert_eq!(left(&pool, FREE).await, ["rotated", "head"]);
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

        assert_eq!(run(&pool).await, 3);
        assert_eq!(
            left(&pool, FREE).await,
            ["own_session_shared", "burst1", "head"]
        );
    }

    /// A head that is a re-seal keeps its version: the older copies of its
    /// text go, the head stays.
    #[tokio::test]
    async fn a_re_sealed_head_drops_only_the_older_copies_of_its_text() {
        let pool = both_plans().await;
        save(&pool, FREE, "text", &ago(Duration::days(10))).await;
        reseal(&pool, FREE, "head", "text", &ago(Duration::days(9))).await;
        assert_eq!(run(&pool).await, 1);
        assert_eq!(left(&pool, FREE).await, ["head"]);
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
}
