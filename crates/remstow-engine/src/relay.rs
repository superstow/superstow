//! Apply a sealed shared set, and collect proposals from it.
//!
//! A remote copy of the vault is a **mirror**: the desktop sends the whole
//! shared set, this module makes the database equal that set in one
//! transaction, and a folder that is absent from the set is deleted rather
//! than filtered. Absence is the guarantee; a leftover row would be a leak.
//!
//! Reads of the mirror are as-of the last successful apply. This module stores
//! that timestamp; the MCP adapter is what stamps it onto tool results.

use sha2::{Digest, Sha256};

use remstow_db::notes::NoteRow;
use remstow_db::proposals::ProposalRow;
use remstow_db::snapshots::SnapshotRow;
use remstow_db::{notes, proposals, relay, snapshots, DbError, NoteType};

use crate::error::{EngineError, EngineResult};
use crate::push::SealedNote;
use crate::Engine;

/// What [`Engine::apply_shared_set`] did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApplyOutcome {
    /// The digest matched the stored one; nothing was rewritten.
    Unchanged { as_of: String, digest: String },
    /// The set was applied in one transaction.
    Applied {
        as_of: String,
        digest: String,
        notes: usize,
    },
}

/// Canonical digest of a shared set: SHA-256 over sorted
/// `(note_id, snapshot_id)` pairs and the sorted shared-folder list. An
/// unchanged set is then a no-op rather than a rewrite, and a retry after a
/// network failure is safe.
///
/// The folders are part of the identity of the set, not metadata alongside it.
/// Sharing an empty folder changes no note, so a notes-only digest matched the
/// stored one, the apply short-circuited as `Unchanged`, and the newly shared
/// folder never landed -- the no-op optimisation swallowed the only change the
/// push carried.
pub fn shared_set_digest(notes: &[SealedNote], shared_folders: &[String]) -> String {
    let mut pairs: Vec<(&str, &str)> = notes
        .iter()
        .map(|n| (n.note_id.as_str(), n.snapshot_id.as_str()))
        .collect();
    pairs.sort_unstable();
    let mut hasher = Sha256::new();
    for (note_id, snapshot_id) in pairs {
        hasher.update(note_id.as_bytes());
        hasher.update([0xff]);
        hasher.update(snapshot_id.as_bytes());
        hasher.update([0x00]);
    }
    // A separator the note section cannot produce, so no rearrangement of
    // notes and folders can collide.
    hasher.update([0xfe, 0xfe]);
    let mut folders: Vec<&str> = shared_folders.iter().map(String::as_str).collect();
    folders.sort_unstable();
    folders.dedup();
    for folder in folders {
        hasher.update(folder.as_bytes());
        hasher.update([0x00]);
    }
    hex::encode(hasher.finalize())
}

impl Engine {
    /// Make this account's stored notes equal `notes`, atomically.
    ///
    /// A note id present in the database and absent from `notes` is purged
    /// (and its snapshots with it). That is how un-sharing is expressed: by
    /// absence from the set, not by a second message that can be lost.
    pub async fn apply_shared_set(
        &self,
        account_id: &str,
        notes: &[SealedNote],
        shared_folders: &[String],
        as_of: &str,
    ) -> EngineResult<ApplyOutcome> {
        let digest = shared_set_digest(notes, shared_folders);
        if let Some(state) = relay::get(&self.db, account_id).await? {
            if state.digest == digest {
                return Ok(ApplyOutcome::Unchanged {
                    as_of: state.as_of,
                    digest,
                });
            }
        }

        let incoming: std::collections::HashSet<&str> =
            notes.iter().map(|n| n.note_id.as_str()).collect();

        let mut tx = self.begin().await?;
        let existing = notes::list_ids(&mut *tx, account_id).await?;
        for note in notes {
            notes::replace(
                &mut *tx,
                &NoteRow {
                    note_id: note.note_id.clone(),
                    account_id: account_id.into(),
                    note_type: NoteType::new(&note.note_type),
                    path: note.path.clone(),
                    frontmatter: note.frontmatter.clone(),
                    structure: note.structure.clone(),
                    created_at: note.updated_at.clone(),
                    updated_at: note.updated_at.clone(),
                    deleted_at: None,
                    origin_pairing_id: None,
                    origin_model: None,
                    origin_prompt_hint: None,
                    origin_session_id: None,
                },
            )
            .await?;
            snapshots::insert(
                &mut *tx,
                &SnapshotRow {
                    snapshot_id: note.snapshot_id.clone(),
                    note_id: note.note_id.clone(),
                    payload: note.ciphertext.clone(),
                    nonce: String::new(),
                    associated_data: String::new(),
                    op_count: 0,
                    created_at: note.updated_at.clone(),
                },
            )
            .await?;
        }
        for id in &existing {
            if !incoming.contains(id.as_str()) {
                notes::purge(&mut *tx, id, account_id).await?;
            }
        }
        // Stored as sent. A mirror cannot derive this: an empty shared folder
        // holds no notes to infer from.
        let folders_json = serde_json::to_string(shared_folders).ok();
        relay::upsert(
            &mut *tx,
            account_id,
            as_of,
            &digest,
            folders_json.as_deref(),
        )
        .await?;
        tx.commit().await.map_err(DbError::from)?;

        Ok(ApplyOutcome::Applied {
            as_of: as_of.into(),
            digest,
            notes: notes.len(),
        })
    }

    /// When the stored shared set was last applied, if ever.
    pub async fn relay_as_of(&self, account_id: &str) -> EngineResult<Option<String>> {
        Ok(relay::get(&self.db, account_id).await?.map(|s| s.as_of))
    }

    /// How many live notes this account currently holds on the mirror.
    pub async fn shared_note_count(&self, account_id: &str) -> EngineResult<usize> {
        Ok(notes::list_ids(&self.db, account_id).await?.len())
    }

    /// Pending proposals waiting to be collected. Oldest first, so a desktop
    /// that crashes mid-pull re-reads the same prefix.
    pub async fn pending_relay_proposals(
        &self,
        account_id: &str,
    ) -> EngineResult<Vec<ProposalRow>> {
        Ok(proposals::list_pending(&self.db, account_id).await?)
    }

    /// Store a proposal collected from the relay, idempotently on its id.
    ///
    /// The row arrives sealed under the shared key and is stored exactly as
    /// received — it decrypts at read time, in the review surface, like every
    /// other proposal. The row's account must be the caller's: a proposal
    /// whose row claims another account is a corrupted relay response, not a
    /// queue entry. Returns whether a new row was written; `false` means the
    /// id was already here (a pull that crashed before acknowledging), which
    /// the caller still acknowledges upstream.
    pub async fn ingest_relay_proposal(
        &self,
        account_id: &str,
        row: ProposalRow,
    ) -> EngineResult<bool> {
        if row.account_id != account_id {
            return Err(EngineError::invalid_input(
                "a relay proposal claimed a different account",
            ));
        }
        if row.proposal_id.is_empty() || row.proposal_id.len() > 128 {
            return Err(EngineError::invalid_input(
                "proposal_id is missing or malformed",
            ));
        }
        if row.body_ciphertext.is_empty() {
            return Err(EngineError::invalid_input(
                "a proposal without a body is not a proposal",
            ));
        }
        if row.sealed_under() != Some(remstow_db::proposals::SealedUnder::Shared) {
            return Err(EngineError::invalid_input(
                "a relay proposal must arrive sealed under the shared key",
            ));
        }
        Ok(remstow_db::proposals::insert_idempotent(&self.db, &row).await?)
    }

    /// Record a relay pairing locally, so relayed proposals (which reference
    /// its id) satisfy the queue's foreign key and the pairing shows in the
    /// same list as every other pairing. Written at provision time, next to
    /// the row the relay holds; `REPLACE` makes re-provisioning idempotent.
    /// The material is the shared-key wrap exactly as it was registered: this
    /// row is a record, not a second credential.
    /// Delete everything the relay holds for an account: the pushed shared
    /// set (notes, whose snapshots and ops follow the foreign keys) and the
    /// proposals awaiting collection. "Stop using the relay and have its
    /// copy deleted" ends here — a copy that survives the pairing that
    /// carried it is a copy that outlives the user's decision.
    ///
    /// One transaction: a half-purged tenant file is a torn view, the same
    /// class of fault a half-applied push would be.
    pub async fn purge_pushed_data(&self, account_id: &str) -> EngineResult<()> {
        let mut tx = self.begin().await?;
        remstow_db::notes::purge_account(&mut *tx, account_id).await?;
        remstow_db::proposals::purge_account(&mut *tx, account_id).await?;
        relay::delete(&mut *tx, account_id).await?;
        tx.commit().await.map_err(DbError::from)?;
        Ok(())
    }

    pub async fn record_relay_pairing(
        &self,
        account_id: &str,
        row: remstow_db::pairings::PairingRow,
    ) -> EngineResult<()> {
        if row.account_id != account_id {
            return Err(EngineError::invalid_input(
                "a relay pairing claimed a different account",
            ));
        }
        remstow_db::pairings::insert_or_replace(&self.db, &row).await?;
        Ok(())
    }

    /// Remove collected proposals from the remote copy. Ids that do not belong
    /// to `account_id` are ignored, so a mixed list cannot drain another
    /// account. Acknowledgement is a separate call from the read, so a desktop
    /// that crashes between the two re-reads rather than losing.
    pub async fn acknowledge_proposals(
        &self,
        account_id: &str,
        ids: &[String],
    ) -> EngineResult<u64> {
        let mut tx = self.begin().await?;
        let mut deleted = 0u64;
        for id in ids {
            if proposals::delete_id(&mut *tx, account_id, id).await? {
                deleted += 1;
            }
        }
        tx.commit().await.map_err(DbError::from)?;
        Ok(deleted)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use remstow_db::{
        accounts::{self, AccountRow},
        pairings::{self, PairingRow},
        pool::test_pool,
        snapshots, AccountStatus, ProposalStatus,
    };

    use crate::push::SealedNote;

    const ACCOUNT: &str = "ACRN-APPLY-TEST-01";
    const OTHER: &str = "ACRN-APPLY-TEST-02";
    const NOW: &str = "2026-09-07T00:00:00Z";
    const LATER: &str = "2026-09-08T00:00:00Z";

    fn sealed(id: &str, path: &str, snap: &str, body: &str) -> SealedNote {
        SealedNote {
            note_id: id.into(),
            path: Some(path.into()),
            note_type: "capture".into(),
            frontmatter: "{}".into(),
            structure: None,
            updated_at: NOW.into(),
            snapshot_id: snap.into(),
            ciphertext: body.into(),
        }
    }

    async fn engine() -> Engine {
        let engine = Engine::without_sink(test_pool().await);
        for id in [ACCOUNT, OTHER] {
            accounts::insert(
                &engine.db,
                &AccountRow {
                    account_id: id.into(),
                    passphrase_hash: "h".into(),
                    kdf_params: "{}".into(),
                    status: AccountStatus::Active,
                    paid_through_at: None,
                    last_login_at: None,
                    polar_customer_id: None,
                    created_at: NOW.into(),
                },
            )
            .await
            .unwrap();
        }
        engine
    }

    /// The bug: sharing a folder that holds no notes changed no note, so a
    /// notes-only digest matched the stored one, the apply short-circuited as
    /// `Unchanged`, and the newly shared folder never reached the relay.
    #[test]
    fn sharing_a_folder_changes_the_digest_even_with_identical_notes() {
        let notes = [sealed("n1", "work/plan", "s1", "PLAN")];
        let before = shared_set_digest(&notes, &["work".to_string()]);
        let after = shared_set_digest(&notes, &["work".to_string(), "ideas".to_string()]);
        assert_ne!(
            before, after,
            "a newly shared folder must make the set look different, or the push is a no-op"
        );
    }

    #[test]
    fn the_folder_list_is_order_and_duplicate_independent() {
        let notes = [sealed("n1", "work/plan", "s1", "PLAN")];
        let a = shared_set_digest(&notes, &["ideas".to_string(), "work".to_string()]);
        let b = shared_set_digest(
            &notes,
            &["work".to_string(), "ideas".to_string(), "work".to_string()],
        );
        assert_eq!(a, b);
    }

    /// Notes and folders cannot be rearranged into each other's section.
    #[test]
    fn a_folder_named_like_a_note_id_does_not_collide() {
        let notes = [sealed("n1", "work/plan", "s1", "PLAN")];
        assert_ne!(
            shared_set_digest(&notes, &["s1".to_string()]),
            shared_set_digest(&notes, &["n1".to_string()]),
        );
    }

    #[tokio::test]
    async fn an_empty_shared_folder_is_still_reported_as_readable() {
        let engine = engine().await;
        // The repro: a folder shared with agents that has nothing in it yet.
        engine
            .apply_shared_set(ACCOUNT, &[], &["ideas".to_string()], NOW)
            .await
            .unwrap();

        let summary = engine
            .as_mirror_agent(ACCOUNT)
            .sharing_summary()
            .await
            .unwrap();
        assert_eq!(
            summary.readable_folders,
            vec!["ideas".to_string()],
            "an agent must be told about a folder it was given, even an empty one"
        );
    }

    #[tokio::test]
    async fn a_mirror_written_before_the_folder_list_falls_back_to_inference() {
        let engine = engine().await;
        engine
            .apply_shared_set(
                ACCOUNT,
                &[sealed("note_work", "work/plan", "snap_w", "PLAN")],
                &[],
                NOW,
            )
            .await
            .unwrap();
        // Simulate the pre-column state: state row present, folder list absent.
        remstow_db::relay::upsert(&engine.db, ACCOUNT, NOW, "d", None)
            .await
            .unwrap();

        let summary = engine
            .as_mirror_agent(ACCOUNT)
            .sharing_summary()
            .await
            .unwrap();
        assert_eq!(summary.readable_folders, vec!["work".to_string()]);
    }

    #[test]
    fn digest_is_order_independent() {
        let a = sealed("n1", "a", "s1", "x");
        let b = sealed("n2", "b", "s2", "y");
        assert_eq!(
            shared_set_digest(&[a.clone(), b.clone()], &[]),
            shared_set_digest(&[b, a], &[])
        );
    }

    #[tokio::test]
    async fn applying_a_set_makes_those_notes_the_whole_vault() {
        let engine = engine().await;
        engine
            .apply_shared_set(
                ACCOUNT,
                &[
                    sealed("note_shared", "work/plan", "snap_a", "CIPHER-PLAN"),
                    sealed("note_other", "work/log", "snap_b", "CIPHER-LOG"),
                ],
                &[],
                NOW,
            )
            .await
            .unwrap();

        let ids = notes::list_ids(&engine.db, ACCOUNT).await.unwrap();
        let mut ids = ids;
        ids.sort();
        assert_eq!(ids, ["note_other", "note_shared"]);
        let snap = snapshots::get_latest_for_note(&engine.db, "note_shared", ACCOUNT)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(snap.payload, "CIPHER-PLAN");
        assert_eq!(
            engine.relay_as_of(ACCOUNT).await.unwrap().as_deref(),
            Some(NOW)
        );
    }

    #[tokio::test]
    async fn a_folder_absent_from_the_next_set_is_gone() {
        let engine = engine().await;
        engine
            .apply_shared_set(
                ACCOUNT,
                &[
                    sealed("note_keep", "work/plan", "snap_a", "KEEP"),
                    sealed("note_drop", "work/salaries", "snap_b", "SECRET"),
                ],
                &[],
                NOW,
            )
            .await
            .unwrap();
        engine
            .apply_shared_set(
                ACCOUNT,
                &[sealed("note_keep", "work/plan", "snap_a2", "KEEP2")],
                &[],
                LATER,
            )
            .await
            .unwrap();

        let ids = notes::list_ids(&engine.db, ACCOUNT).await.unwrap();
        assert_eq!(ids, ["note_keep"]);
        assert!(
            snapshots::get_latest_for_note(&engine.db, "note_drop", ACCOUNT)
                .await
                .unwrap()
                .is_none(),
            "unshared ciphertext must not remain"
        );
        let keep = snapshots::get_latest_for_note(&engine.db, "note_keep", ACCOUNT)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(keep.payload, "KEEP2");
    }

    /// Disable/re-enable must not skip the next push. The digest describes
    /// the copy; once the copy is gone the digest has to go with it, or
    /// applying the same set is Unchanged against empty notes.
    #[tokio::test]
    async fn a_purged_copy_is_applied_again_not_skipped() {
        let engine = engine().await;
        let set = [sealed("note_a", "work/a", "snap_a", "BODY")];
        engine
            .apply_shared_set(ACCOUNT, &set, &[], NOW)
            .await
            .unwrap();
        engine.purge_pushed_data(ACCOUNT).await.unwrap();
        assert!(notes::list_ids(&engine.db, ACCOUNT)
            .await
            .unwrap()
            .is_empty());
        match engine
            .apply_shared_set(ACCOUNT, &set, &[], LATER)
            .await
            .unwrap()
        {
            ApplyOutcome::Applied { notes: 1, .. } => {}
            other => panic!("expected applied after purge, got {other:?}"),
        }
        assert_eq!(
            notes::list_ids(&engine.db, ACCOUNT).await.unwrap(),
            ["note_a"]
        );
    }

    #[tokio::test]
    async fn the_same_set_is_a_noop() {
        let engine = engine().await;
        let set = [sealed("note_a", "work/a", "snap_a", "BODY")];
        let first = engine
            .apply_shared_set(ACCOUNT, &set, &[], NOW)
            .await
            .unwrap();
        let second = engine
            .apply_shared_set(ACCOUNT, &set, &[], LATER)
            .await
            .unwrap();
        match (first, second) {
            (
                ApplyOutcome::Applied { digest, .. },
                ApplyOutcome::Unchanged { digest: d2, as_of },
            ) => {
                assert_eq!(digest, d2);
                assert_eq!(as_of, NOW, "a no-op must not move as_of");
            }
            other => panic!("expected applied then unchanged, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn apply_cannot_see_or_delete_another_account() {
        let engine = engine().await;
        engine
            .apply_shared_set(
                OTHER,
                &[sealed("note_private", "personal/diary", "snap_p", "DIARY")],
                &[],
                NOW,
            )
            .await
            .unwrap();
        engine
            .apply_shared_set(
                ACCOUNT,
                &[sealed("note_work", "work/plan", "snap_w", "PLAN")],
                &[],
                NOW,
            )
            .await
            .unwrap();
        // Empty set for ACCOUNT must not touch OTHER.
        engine
            .apply_shared_set(ACCOUNT, &[], &[], LATER)
            .await
            .unwrap();
        assert!(notes::list_ids(&engine.db, ACCOUNT)
            .await
            .unwrap()
            .is_empty());
        assert_eq!(
            notes::list_ids(&engine.db, OTHER).await.unwrap(),
            ["note_private"]
        );
    }

    #[tokio::test]
    async fn a_failure_mid_apply_leaves_the_previous_set() {
        let engine = engine().await;
        engine
            .apply_shared_set(
                ACCOUNT,
                &[sealed("note_keep", "work/plan", "snap_a", "KEEP")],
                &[],
                NOW,
            )
            .await
            .unwrap();

        // Abort the next apply after the first snapshot write. A leftover
        // partial set would be the torn view this transaction exists to prevent.
        sqlx::query(
            "CREATE TRIGGER fail_second AFTER INSERT ON snapshots \
             WHEN (SELECT count(*) FROM snapshots) >= 2 \
             BEGIN SELECT RAISE(ABORT, 'injected'); END;",
        )
        .execute(&engine.db)
        .await
        .unwrap();

        let err = engine
            .apply_shared_set(
                ACCOUNT,
                &[
                    sealed("note_keep", "work/plan", "snap_a2", "KEEP2"),
                    sealed("note_new", "work/new", "snap_n", "NEW"),
                ],
                &[],
                LATER,
            )
            .await;
        assert!(err.is_err(), "injected abort must surface");

        let ids = notes::list_ids(&engine.db, ACCOUNT).await.unwrap();
        assert_eq!(ids, ["note_keep"]);
        let snap = snapshots::get_latest_for_note(&engine.db, "note_keep", ACCOUNT)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(snap.payload, "KEEP");
        assert_eq!(
            engine.relay_as_of(ACCOUNT).await.unwrap().as_deref(),
            Some(NOW)
        );
    }

    async fn insert_pending(engine: &Engine, account: &str, id: &str, pairing: &str) {
        pairings::insert(
            &engine.db,
            &PairingRow {
                pairing_id: pairing.into(),
                account_id: account.into(),
                label: "p".into(),
                wrapped_content_key: Some("w".into()),
                pairing_key: Some("k".into()),
                bearer_token_hash: Some("h".into()),
                expires_at: None,
                created_at: NOW.into(),
                last_used_at: None,
                revoked_at: None,
                rate_limit_per_minute: None,
                auto_accept_hourly_cap: None,
            },
        )
        .await
        .ok();
        proposals::insert(
            &engine.db,
            &ProposalRow {
                proposal_id: id.into(),
                account_id: account.into(),
                target_note_id: None,
                path: None,
                pairing_id: pairing.into(),
                body_ciphertext: "c".into(),
                nonce: String::new(),
                associated_data: String::new(),
                status: ProposalStatus::Pending,
                resolution_reason_ciphertext: None,
                created_at: NOW.into(),
                resolved_at: None,
                hints_json: None,
                auto_accepted: false,
                note_type: None,
                frontmatter_json: None,
                schema_status: None,
                issues_json: None,
                model: None,
                prompt_hint: None,
                summary: None,
                session_id: None,
                base_snapshot_id: None,
                sealed_under: remstow_db::proposals::SEALED_UNDER_SHARED.into(),
            },
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn pull_does_not_lose_or_duplicate() {
        let engine = engine().await;
        insert_pending(&engine, ACCOUNT, "prop_a", "pair_a").await;
        insert_pending(&engine, ACCOUNT, "prop_b", "pair_a").await;

        let first = engine.pending_relay_proposals(ACCOUNT).await.unwrap();
        assert_eq!(first.len(), 2);

        engine
            .acknowledge_proposals(ACCOUNT, &["prop_a".into()])
            .await
            .unwrap();
        let after = engine.pending_relay_proposals(ACCOUNT).await.unwrap();
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].proposal_id, "prop_b");

        // Acknowledging again is a no-op, not a resurrection.
        engine
            .acknowledge_proposals(ACCOUNT, &["prop_a".into()])
            .await
            .unwrap();
        assert_eq!(
            engine.pending_relay_proposals(ACCOUNT).await.unwrap().len(),
            1
        );
    }

    #[tokio::test]
    async fn acknowledge_cannot_delete_another_account_proposal() {
        let engine = engine().await;
        insert_pending(&engine, ACCOUNT, "prop_mine", "pair_mine").await;
        insert_pending(&engine, OTHER, "prop_theirs", "pair_theirs").await;

        engine
            .acknowledge_proposals(ACCOUNT, &["prop_theirs".into(), "prop_mine".into()])
            .await
            .unwrap();

        assert!(engine
            .pending_relay_proposals(ACCOUNT)
            .await
            .unwrap()
            .is_empty());
        assert_eq!(
            engine.pending_relay_proposals(OTHER).await.unwrap()[0].proposal_id,
            "prop_theirs"
        );
    }
}
