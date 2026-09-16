//! Auto-accept commit — the trusted-folder bypass where an agent proposal is
//! materialised and recorded as `Accepted` in one shot (no prior pending row).
//!
//! The caller (the MCP server) holds the content key, seals all ciphertext
//! server-side under the correct associated data, mints the note/snapshot/op
//! ids, and builds the `ProposalRow` (and, for a new note, the `NoteRow` — it
//! owns the provenance placement and the frontmatter deferral). The engine
//! persists everything **verbatim** — it never re-mints an id, so the ciphertext
//! stays bound to the AD the reader will reconstruct — and owns the transaction
//! and event emission. This is what lets the engine serve the MCP write path
//! while staying ciphertext-shaped.

use remstow_db::{
    events, folder_settings, notes,
    notes::NoteRow,
    ops, pairings,
    proposals::{self, ProposalRow},
    snapshots,
    snapshots::SnapshotRow,
    DbError,
};
use serde_json::{json, Value};
use time::{format_description::well_known::Rfc3339, Duration, OffsetDateTime};

use crate::error::{EngineError, EngineResult};
use crate::input::MaterializedSnapshotInput;
use crate::ops::{build_op_rows, OpInput, OwnedOpProvenance};
use crate::Engine;

/// Fallback ceiling on auto-accepted proposals per pairing per rolling hour,
/// used when a pairing has no explicit `auto_accept_hourly_cap`. A pairing may
/// set its own (tunable in Settings); a negative stored value is treated as
/// unset.
pub const DEFAULT_AUTO_ACCEPT_HOURLY_CAP: i64 = 240;

/// The caller's schema verdict for a proposal.
///
/// Validating frontmatter needs the proposal body and the account's type
/// registry, which live in the adapter — so the verdict arrives as a parameter
/// rather than being computed here. That split is **deliberate and permanent**,
/// not a placeholder: the engine owns what needs the database (folder trust,
/// the rolling budget), the caller owns what needs the body and the registry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SchemaVerdict {
    /// No hard violation — clean, warnings-only, or not schema-validated at all
    /// (edits are not validated, so they always arrive as `Clean`).
    Clean,
    /// A hard violation. Never auto-accepted: the proposal falls back to the
    /// review queue so the user resolves it in triage.
    HardIssue,
}

/// The materialisation an auto-accept commits, sealed by the caller.
pub enum AutoAcceptCommit {
    /// Edit an existing note: the accepted ops (stamped with the proposal's
    /// provenance) plus a fresh head snapshot.
    Edit {
        note_id: String,
        ops: Vec<OpInput>,
        provenance: OwnedOpProvenance,
        snapshot: MaterializedSnapshotInput,
    },
    /// Create a new note: a caller-built `NoteRow` (carrying its `origin_*`
    /// provenance, path, and the deferred `"{}"` frontmatter) plus its initial
    /// snapshot.
    NewNote {
        note: NoteRow,
        snapshot: MaterializedSnapshotInput,
    },
}

impl Engine {
    /// Commit an already-decided auto-accept in one transaction: materialise the
    /// change, insert the `Accepted` proposal row, and emit `proposal.resolved`
    /// then `note.updated`; fan both out after commit. `resolved_event` projects
    /// the persisted proposal row into the caller-shaped `proposal.resolved`
    /// payload (the proposal DTO is a transport concern, mirroring the HTTP
    /// accept path); the engine builds the simple `note.updated` itself. Persists
    /// all caller-provided ids verbatim — never mints — so sealed ciphertext
    /// stays bound to its associated data.
    ///
    /// The `account_id` param is authoritative: the passed rows must carry the
    /// same account (they always do — the caller sets both from the authenticated
    /// pairing) and are rejected otherwise, so a caller can never write a row into
    /// another account through this seam.
    pub async fn commit_auto_accepted<F>(
        &self,
        account_id: &str,
        proposal: ProposalRow,
        commit: AutoAcceptCommit,
        resolved_event: F,
        now: &str,
    ) -> EngineResult<()>
    where
        F: FnOnce(&ProposalRow) -> Value,
    {
        if proposal.account_id != account_id {
            return Err(EngineError::not_authorized(
                "proposal account does not match the scoped account",
            ));
        }

        let mut tx = self.begin().await?;

        let (note_id, snapshot_id) = match commit {
            AutoAcceptCommit::Edit {
                note_id,
                ops,
                provenance,
                snapshot,
            } => {
                let op_rows =
                    build_op_rows(&ops, &note_id, account_id, now, &provenance.as_provenance());
                ops::insert_batch(&mut *tx, &op_rows).await?;
                let snapshot_row = new_snapshot_row(&note_id, snapshot, now);
                snapshots::insert(&mut *tx, &snapshot_row).await?;
                notes::touch_updated_at(&mut *tx, &note_id, account_id, now).await?;
                (note_id, snapshot_row.snapshot_id)
            }
            AutoAcceptCommit::NewNote { note, snapshot } => {
                if note.account_id != account_id {
                    return Err(EngineError::not_authorized(
                        "note account does not match the scoped account",
                    ));
                }
                let note_id = note.note_id.clone();
                notes::insert(&mut *tx, &note).await?;
                let snapshot_row = new_snapshot_row(&note_id, snapshot, now);
                snapshots::insert(&mut *tx, &snapshot_row).await?;
                (note_id, snapshot_row.snapshot_id)
            }
        };

        // The proposal is already resolved (Accepted, auto_accepted); insert it
        // directly rather than flipping a pending row.
        proposals::insert(&mut *tx, &proposal).await?;

        // proposal.resolved (projected from the row by the caller) then
        // note.updated (engine-shaped), both durable in this transaction; fanned
        // out after commit in order.
        let resolved_str = serde_json::to_string(&resolved_event(&proposal))?;
        events::insert(
            &mut *tx,
            account_id,
            "proposal.resolved",
            &resolved_str,
            now,
        )
        .await?;

        let note_event = json!({
            "type": "note.updated",
            "note_id": note_id,
            "snapshot_id": snapshot_id,
            "origin": null,
        });
        let note_str = serde_json::to_string(&note_event)?;
        events::insert(&mut *tx, account_id, "note.updated", &note_str, now).await?;

        tx.commit().await.map_err(DbError::from)?;

        self.emit_committed(account_id, resolved_str).await;
        self.emit_committed(account_id, note_str).await;
        Ok(())
    }

    /// Decide whether an agent proposal may bypass the review queue.
    ///
    /// Three independent gates, all of which must hold: the destination folder
    /// is **trusted**, the pairing is **under its rolling-hour budget**, and the
    /// proposal carries **no hard schema issue**. Any failure falls the proposal
    /// back to the normal pending queue — a hard new-note violation is never
    /// committed unreviewed; the user resolves it in triage.
    ///
    /// `path` is the destination the trust decision anchors to (the target
    /// note's path for an edit, the proposed path for a new note). `None` means
    /// unfiled, which is never trusted. `schema` is the caller's verdict — see
    /// [`SchemaVerdict`] for why validation stays with the adapter.
    ///
    /// Preserved from the MCP adapter verbatim: the trust check runs
    /// unconditionally, the budget queries run **only** when the folder is
    /// trusted (short-circuit), and a failed cap lookup falls back to the
    /// default rather than failing the request.
    ///
    /// Note the budget is checked before the commit rather than inside it, so a
    /// burst of concurrent proposals can each observe the same count and
    /// collectively overshoot the cap. That TOCTOU window predates this move and
    /// is preserved; closing it needs the count and the commit in one
    /// transaction.
    pub async fn auto_accept_decision(
        &self,
        account_id: &str,
        pairing_id: &str,
        path: Option<&str>,
        schema: SchemaVerdict,
    ) -> EngineResult<bool> {
        let folder_trusted = folder_settings::is_path_trusted(&self.db, account_id, path).await?;

        let under_budget = if folder_trusted {
            // `expect`, not `unwrap_or_default`: an empty `since` would make
            // `resolved_at >= ""` match every row ever, silently turning the
            // rolling-hour cap into a lifetime one. Rfc3339 formatting of a
            // valid OffsetDateTime is infallible (same reasoning as `now_iso`).
            let since = (OffsetDateTime::now_utc() - Duration::hours(1))
                .format(&Rfc3339)
                .expect("Rfc3339 formatting is infallible");
            let used = proposals::count_auto_accepted_since(&self.db, pairing_id, &since).await?;
            // Account-scoped lookup (the adapter used the unscoped read), which
            // adds an outcome the adapter could not produce: the pairing is not
            // this account's. Keep the three cases distinct — collapsing them
            // the way `.ok().flatten()` does would treat non-ownership as
            // "no cap configured" and hand back the DEFAULT, letting a caller
            // that supplied a foreign `pairing_id` both reset the rolling
            // budget and override a deliberately tightened cap (including the
            // `0` that means "never auto-accept").
            let cap = match pairings::get_by_id(&self.db, pairing_id, account_id).await {
                Ok(Some(p)) => p
                    .auto_accept_hourly_cap
                    .filter(|n| *n >= 0)
                    .unwrap_or(DEFAULT_AUTO_ACCEPT_HOURLY_CAP),
                // Not this account's pairing: it has no budget here at all.
                Ok(None) => return Ok(false),
                // A db failure falls back to the default, as the adapter did —
                // a flaky read must not block an otherwise-legitimate proposal.
                Err(_) => DEFAULT_AUTO_ACCEPT_HOURLY_CAP,
            };
            used < cap
        } else {
            false
        };

        Ok(folder_trusted && under_budget && schema == SchemaVerdict::Clean)
    }
}

/// Build a head `SnapshotRow` from a caller-sealed snapshot. Nonce and AD live
/// inside the ciphertext envelope, so those columns are empty; `op_count` is 0
/// for a materialised snapshot. The `snapshot_id` is used verbatim.
fn new_snapshot_row(note_id: &str, snapshot: MaterializedSnapshotInput, now: &str) -> SnapshotRow {
    SnapshotRow {
        snapshot_id: snapshot.snapshot_id,
        note_id: note_id.to_string(),
        payload: snapshot.payload,
        nonce: String::new(),
        associated_data: String::new(),
        op_count: 0,
        created_at: now.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use remstow_core::{
        ad_for_snapshot, decrypt_envelope, encrypt_envelope, new_note_id, new_proposal_id,
        new_snapshot_id,
    };
    use remstow_db::folder_settings::RuleKind;
    use remstow_db::{
        accounts::{self, AccountRow},
        pairings::{self, PairingRow},
        pool::test_pool,
        AccountStatus, NoteType, ProposalStatus,
    };

    /// The crux crypto guard: the engine must persist the caller's `note_id` and
    /// `snapshot_id` VERBATIM. If it re-minted either (e.g. by routing through the
    /// note-create minting path), the stored ciphertext would no longer decrypt
    /// under the AD the reader reconstructs — with no compile error. Here we seal
    /// under `ad_for_snapshot(note_id, snapshot_id)`, commit, re-read, and assert
    /// the ids are unchanged and the body round-trips.
    #[tokio::test]
    async fn new_note_commit_persists_ids_verbatim_and_round_trips() {
        let engine = Engine::without_sink(test_pool().await);
        let now = "2026-07-16T00:00:00Z";
        let account_id = "ACRN-AUTO-ACPT-TEST-0001";
        accounts::insert(
            &engine.db,
            &AccountRow {
                account_id: account_id.into(),
                passphrase_hash: "h".into(),
                kdf_params: "{}".into(),
                status: AccountStatus::Active,
                paid_through_at: None,
                last_login_at: None,
                polar_customer_id: None,
                created_at: now.into(),
            },
        )
        .await
        .unwrap();
        let pairing_id = "pair-auto-accept";
        pairings::insert(
            &engine.db,
            &PairingRow {
                pairing_id: pairing_id.into(),
                account_id: account_id.into(),
                label: "t".into(),
                wrapped_content_key: None,
                pairing_key: None,
                bearer_token_hash: None,
                created_at: now.into(),
                last_used_at: None,
                revoked_at: None,
                expires_at: None,
                rate_limit_per_minute: None,
                auto_accept_hourly_cap: None,
            },
        )
        .await
        .unwrap();

        // MCP mints the ids, THEN seals under the snapshot AD.
        let note_id = new_note_id();
        let snapshot_id = new_snapshot_id();
        let proposal_id = new_proposal_id();
        let content_key = [7u8; 32];
        let ad = ad_for_snapshot(&note_id, &snapshot_id);
        let ciphertext = encrypt_envelope(b"streamed capture body", &content_key, &ad).unwrap();

        let note = NoteRow {
            note_id: note_id.clone(),
            account_id: account_id.into(),
            note_type: NoteType::capture(),
            path: Some("captures/2026-07".into()),
            frontmatter: "{}".into(), // deferral: proposed frontmatter not materialised
            structure: None,
            created_at: now.into(),
            updated_at: now.into(),
            deleted_at: None,
            origin_pairing_id: Some(pairing_id.into()),
            origin_model: Some("claude-opus-4-8".into()),
            origin_prompt_hint: Some("log the sync".into()),
            origin_session_id: Some("run-7f3a".into()),
        };
        let proposal = ProposalRow {
            proposal_id: proposal_id.clone(),
            account_id: account_id.into(),
            target_note_id: None,
            path: None,
            pairing_id: pairing_id.into(),
            body_ciphertext: "sealed-body".into(),
            nonce: String::new(),
            associated_data: String::new(),
            status: ProposalStatus::Accepted,
            resolution_reason_ciphertext: None,
            created_at: now.into(),
            resolved_at: Some(now.into()),
            hints_json: None,
            auto_accepted: true,
            note_type: Some("capture".into()),
            frontmatter_json: None,
            schema_status: None,
            issues_json: None,
            model: None,
            prompt_hint: None,
            summary: None,
            session_id: None,
            base_snapshot_id: None,
            sealed_under: remstow_db::proposals::SEALED_UNDER_CONTENT.into(),
        };

        engine
            .commit_auto_accepted(
                account_id,
                proposal,
                AutoAcceptCommit::NewNote {
                    note,
                    snapshot: MaterializedSnapshotInput {
                        snapshot_id: snapshot_id.clone(),
                        payload: ciphertext,
                    },
                },
                |row| json!({ "type": "proposal.resolved", "proposal": { "proposal_id": row.proposal_id } }),
                now,
            )
            .await
            .unwrap();

        // Re-read the head snapshot: ids must be verbatim, body must round-trip.
        let snap = snapshots::get_latest_for_note(&engine.db, &note_id, account_id)
            .await
            .unwrap()
            .expect("snapshot committed");
        assert_eq!(
            snap.snapshot_id, snapshot_id,
            "snapshot_id persisted verbatim"
        );
        let plaintext = decrypt_envelope(
            &snap.payload,
            &content_key,
            &ad_for_snapshot(&note_id, &snap.snapshot_id),
        )
        .expect("round-trips under the reconstructed AD");
        assert_eq!(plaintext, b"streamed capture body");

        // The note carries agent origin; the proposal committed Accepted.
        let note = notes::get_by_id(&engine.db, &note_id, account_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(note.origin_pairing_id.as_deref(), Some(pairing_id));
        assert_eq!(note.frontmatter, "{}");
        let prop = proposals::get_by_id(&engine.db, &proposal_id, account_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(prop.status, ProposalStatus::Accepted);
        assert!(prop.auto_accepted);
    }

    /// Set up an account + pairing and return `(engine, account_id, pairing_id)`.
    async fn decision_fixture(cap: Option<i64>) -> (Engine, String, String) {
        let engine = Engine::without_sink(test_pool().await);
        let now = "2026-07-21T00:00:00Z";
        let account_id = "ACRN-AUTO-DEC-TEST-0001".to_string();
        accounts::insert(
            &engine.db,
            &AccountRow {
                account_id: account_id.clone(),
                passphrase_hash: "h".into(),
                kdf_params: "{}".into(),
                status: AccountStatus::Active,
                paid_through_at: None,
                last_login_at: None,
                polar_customer_id: None,
                created_at: now.into(),
            },
        )
        .await
        .unwrap();
        let pairing_id = "pair-decision".to_string();
        pairings::insert(
            &engine.db,
            &PairingRow {
                pairing_id: pairing_id.clone(),
                account_id: account_id.clone(),
                label: "t".into(),
                wrapped_content_key: None,
                pairing_key: None,
                bearer_token_hash: None,
                created_at: now.into(),
                last_used_at: None,
                revoked_at: None,
                expires_at: None,
                rate_limit_per_minute: None,
                auto_accept_hourly_cap: cap,
            },
        )
        .await
        .unwrap();
        // NB `pairings::insert` does not persist the limit columns — they are
        // only settable via `update_limits`, which is how Settings writes them.
        if let Some(cap) = cap {
            pairings::update_limits(&engine.db, &pairing_id, &account_id, 60, cap)
                .await
                .unwrap();
        }
        (engine, account_id, pairing_id)
    }

    #[tokio::test]
    async fn decision_requires_a_trusted_folder() {
        let (engine, account, pairing) = decision_fixture(None).await;
        // Nothing trusted yet.
        assert!(!engine
            .auto_accept_decision(&account, &pairing, Some("captures"), SchemaVerdict::Clean)
            .await
            .unwrap());
        // Unfiled is never trusted, even with trusted folders configured.
        // Shared first: trusting a folder no agent can see is refused, since
        // auto-accept applies to proposals and none can arrive.
        engine
            .set_folder_agent_readable(&account, "captures", Some(true), RuleKind::Folder)
            .await
            .unwrap();
        engine
            .upsert_folder_setting(&account, "captures", true, RuleKind::Folder)
            .await
            .unwrap();
        assert!(!engine
            .auto_accept_decision(&account, &pairing, None, SchemaVerdict::Clean)
            .await
            .unwrap());
        // Trusted destination now passes.
        assert!(engine
            .auto_accept_decision(&account, &pairing, Some("captures"), SchemaVerdict::Clean)
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn a_hard_schema_issue_blocks_an_otherwise_trusted_proposal() {
        let (engine, account, pairing) = decision_fixture(None).await;
        // Shared first: trusting a folder no agent can see is refused, since
        // auto-accept applies to proposals and none can arrive.
        engine
            .set_folder_agent_readable(&account, "captures", Some(true), RuleKind::Folder)
            .await
            .unwrap();
        engine
            .upsert_folder_setting(&account, "captures", true, RuleKind::Folder)
            .await
            .unwrap();
        assert!(engine
            .auto_accept_decision(&account, &pairing, Some("captures"), SchemaVerdict::Clean)
            .await
            .unwrap());
        // Same inputs, hard issue -> falls back to the review queue.
        assert!(!engine
            .auto_accept_decision(
                &account,
                &pairing,
                Some("captures"),
                SchemaVerdict::HardIssue
            )
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn the_per_pairing_cap_bounds_the_rolling_hour() {
        // Cap of 1: the first auto-accept is allowed, the second is not.
        let (engine, account, pairing) = decision_fixture(Some(1)).await;
        // Shared first: trusting a folder no agent can see is refused, since
        // auto-accept applies to proposals and none can arrive.
        engine
            .set_folder_agent_readable(&account, "captures", Some(true), RuleKind::Folder)
            .await
            .unwrap();
        engine
            .upsert_folder_setting(&account, "captures", true, RuleKind::Folder)
            .await
            .unwrap();
        assert!(engine
            .auto_accept_decision(&account, &pairing, Some("captures"), SchemaVerdict::Clean)
            .await
            .unwrap());

        // Record one auto-accepted proposal inside the window.
        let now = OffsetDateTime::now_utc().format(&Rfc3339).unwrap();
        proposals::insert(
            &engine.db,
            &ProposalRow {
                proposal_id: new_proposal_id(),
                account_id: account.clone(),
                target_note_id: None,
                path: None,
                pairing_id: pairing.clone(),
                body_ciphertext: "c".into(),
                nonce: String::new(),
                associated_data: String::new(),
                status: ProposalStatus::Accepted,
                resolution_reason_ciphertext: None,
                created_at: now.clone(),
                resolved_at: Some(now),
                hints_json: None,
                auto_accepted: true,
                note_type: Some("capture".into()),
                frontmatter_json: None,
                schema_status: None,
                issues_json: None,
                model: None,
                prompt_hint: None,
                summary: None,
                session_id: None,
                base_snapshot_id: None,
                sealed_under: remstow_db::proposals::SEALED_UNDER_CONTENT.into(),
            },
        )
        .await
        .unwrap();

        assert!(!engine
            .auto_accept_decision(&account, &pairing, Some("captures"), SchemaVerdict::Clean)
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn a_negative_cap_is_treated_as_unset() {
        // A negative stored cap must fall back to the default, not block
        // everything (which a naive `used < cap` would do).
        let (engine, account, pairing) = decision_fixture(Some(-1)).await;
        // Shared first: trusting a folder no agent can see is refused, since
        // auto-accept applies to proposals and none can arrive.
        engine
            .set_folder_agent_readable(&account, "captures", Some(true), RuleKind::Folder)
            .await
            .unwrap();
        engine
            .upsert_folder_setting(&account, "captures", true, RuleKind::Folder)
            .await
            .unwrap();
        assert!(engine
            .auto_accept_decision(&account, &pairing, Some("captures"), SchemaVerdict::Clean)
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn a_foreign_pairing_is_denied_rather_than_given_the_default_cap() {
        // Regression guard: the account-scoped cap lookup adds an outcome the
        // adapter never had (pairing not owned by this account). Treating that
        // as "no cap configured" would fall back to the default and fail OPEN.
        let (engine, account, _pairing) = decision_fixture(None).await;
        // Shared first: trusting a folder no agent can see is refused, since
        // auto-accept applies to proposals and none can arrive.
        engine
            .set_folder_agent_readable(&account, "captures", Some(true), RuleKind::Folder)
            .await
            .unwrap();
        engine
            .upsert_folder_setting(&account, "captures", true, RuleKind::Folder)
            .await
            .unwrap();
        assert!(!engine
            .auto_accept_decision(
                &account,
                "pair-not-mine",
                Some("captures"),
                SchemaVerdict::Clean
            )
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn a_zero_cap_never_auto_accepts() {
        // 0 is the strictest setting the UI allows and must block everything,
        // even with nothing yet auto-accepted in the window.
        let (engine, account, pairing) = decision_fixture(Some(0)).await;
        // Shared first: trusting a folder no agent can see is refused, since
        // auto-accept applies to proposals and none can arrive.
        engine
            .set_folder_agent_readable(&account, "captures", Some(true), RuleKind::Folder)
            .await
            .unwrap();
        engine
            .upsert_folder_setting(&account, "captures", true, RuleKind::Folder)
            .await
            .unwrap();
        assert!(!engine
            .auto_accept_decision(&account, &pairing, Some("captures"), SchemaVerdict::Clean)
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn the_budget_window_is_rolling_not_lifetime() {
        // Without this, nothing distinguishes an hourly cap from a lifetime one:
        // every other test stamps `resolved_at` at "now". An auto-accept from two
        // hours ago must have aged out of the window and stop counting.
        let (engine, account, pairing) = decision_fixture(Some(1)).await;
        // Shared first: trusting a folder no agent can see is refused, since
        // auto-accept applies to proposals and none can arrive.
        engine
            .set_folder_agent_readable(&account, "captures", Some(true), RuleKind::Folder)
            .await
            .unwrap();
        engine
            .upsert_folder_setting(&account, "captures", true, RuleKind::Folder)
            .await
            .unwrap();
        let two_hours_ago = (OffsetDateTime::now_utc() - Duration::hours(2))
            .format(&Rfc3339)
            .unwrap();
        proposals::insert(
            &engine.db,
            &ProposalRow {
                proposal_id: new_proposal_id(),
                account_id: account.clone(),
                target_note_id: None,
                path: None,
                pairing_id: pairing.clone(),
                body_ciphertext: "c".into(),
                nonce: String::new(),
                associated_data: String::new(),
                status: ProposalStatus::Accepted,
                resolution_reason_ciphertext: None,
                created_at: two_hours_ago.clone(),
                resolved_at: Some(two_hours_ago),
                hints_json: None,
                auto_accepted: true,
                note_type: Some("capture".into()),
                frontmatter_json: None,
                schema_status: None,
                issues_json: None,
                model: None,
                prompt_hint: None,
                summary: None,
                session_id: None,
                base_snapshot_id: None,
                sealed_under: remstow_db::proposals::SEALED_UNDER_CONTENT.into(),
            },
        )
        .await
        .unwrap();

        // Cap is 1 and one auto-accept exists, but it is outside the hour.
        assert!(engine
            .auto_accept_decision(&account, &pairing, Some("captures"), SchemaVerdict::Clean)
            .await
            .unwrap());
    }
}
