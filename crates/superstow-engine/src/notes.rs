//! Note domain operations — create, body patch, metadata patch, delete,
//! restore, purge. These own the multi-write orchestration and event emission
//! that previously lived inline in the HTTP note handlers.
//!
//! Every write that touches more than one row runs in a single transaction
//! ([`Engine::begin`]); the durable insert for an emitted event goes in that
//! same transaction, and the live fan-out fires only after commit (via
//! `Engine::commit_and_emit`).
//!
//! Reads live here too. They return `superstow_db` row types verbatim — the
//! engine defines no wire shapes, so each adapter projects rows into its own
//! transport format. Reads are always account-scoped by the db layer; a row
//! belonging to another account reads as absent, never as an error.

use serde_json::{json, Value};
use superstow_crypto::{new_note_id, new_snapshot_id};
use superstow_db::{
    history::{self, NoteHistory},
    notes::{self, NoteRow},
    ops::{self, OpRow},
    snapshots::{self, SealedSnapshot, SnapshotRow},
    DbError,
};

use crate::error::{EngineError, EngineResult};
use crate::events::EventBatch;
use crate::input::{NoteCreateInput, NotePatchInput};
use crate::ops::{build_op_rows, validate_op_sizes, OpProvenance};
use crate::{now_iso, validation, Engine};

impl Engine {
    /// Create a note with its initial head snapshot and any initial ops, in one
    /// transaction. Emits **no** event (a fresh note has no subscribers to
    /// reconcile). Returns the persisted note row.
    pub async fn create_note(
        &self,
        account_id: &str,
        input: NoteCreateInput,
    ) -> EngineResult<NoteRow> {
        // An explicitly-absent ciphertext is a placeholder and is allowed; an
        // empty string is a caller that tried to seal and produced nothing.
        if input
            .initial_snapshot
            .payload
            .as_ref()
            .is_some_and(String::is_empty)
        {
            return Err(EngineError::invalid_input(
                "initial_snapshot.payload must not be empty (omit it for a placeholder)",
            ));
        }

        if let Some(payload) = &input.initial_snapshot.payload {
            crate::sealed::validate_body("initial_snapshot.payload", payload)?;
        }
        if let Some(meta) = &input.meta {
            crate::sealed::validate_meta(meta)?;
        }
        validate_op_sizes("initial_ops", &input.initial_ops)?;

        let now = now_iso();

        // Uniqueness of a client-supplied note_id is checked before the tx (a
        // plain read); an engine-minted id is unique by construction.
        let note_id = match &input.note_id {
            Some(id) => {
                validation::validate_client_id(id, "note_id")?;
                if notes::get_by_id(&self.db, id, account_id).await?.is_some() {
                    // Null details => no `details` key on the wire 409.
                    return Err(EngineError::conflict("note_id already in use", Value::Null));
                }
                id.clone()
            }
            None => new_note_id(),
        };

        let snapshot_id = match &input.initial_snapshot.snapshot_id {
            Some(id) => {
                validation::validate_client_id(id, "snapshot_id")?;
                id.clone()
            }
            None => new_snapshot_id(),
        };

        let note_row = NoteRow {
            note_id: note_id.clone(),
            account_id: account_id.to_string(),
            path: None,
            frontmatter: "{}".to_string(),
            structure: None,
            created_at: now.clone(),
            updated_at: now.clone(),
            deleted_at: None,
            // Human-created note: no agent origin.
            origin_pairing_id: None,
            origin_model: None,
            origin_prompt_hint: None,
            origin_session_id: None,
        };
        let snapshot_row = SnapshotRow {
            snapshot_id,
            note_id: note_id.clone(),
            payload: input.initial_snapshot.payload.clone().unwrap_or_default(),
            nonce: input.initial_snapshot.nonce.clone(),
            associated_data: input.initial_snapshot.associated_data.clone(),
            op_count: input.initial_snapshot.op_count,
            created_at: now.clone(),
        };
        let op_rows = build_op_rows(
            &input.initial_ops,
            &note_id,
            account_id,
            &now,
            &OpProvenance::default(),
        );

        let mut tx = self.begin().await?;
        let incoming =
            snapshot_row.payload.len() as i64 + input.meta.as_ref().map_or(0, |m| m.len() as i64);
        self.check_storage(&mut tx, account_id, incoming).await?;
        if input.seal_key.is_some_and(|k| k > 0) {
            crate::sealed::ensure_rotation_not_owed(
                &mut tx,
                account_id,
                crate::sealed::ROTATE_FIRST,
            )
            .await?;
        }
        if let Some(version) = input.rules_version {
            let current = superstow_db::sealed::doc_version_is(
                &mut *tx,
                account_id,
                superstow_db::sealed::DocName::AccessRules,
                version,
            )
            .await?;
            if !current {
                return Err(EngineError::conflict(
                    "the access rules changed since they were read",
                    json!({ "docs": ["access_rules"] }),
                ));
            }
        }
        notes::insert(&mut *tx, &note_row).await?;
        if input.meta.is_some() || input.access.is_some() || input.seal_key.is_some() {
            superstow_db::sealed::update_note(
                &mut *tx,
                account_id,
                &note_id,
                0,
                &superstow_db::sealed::NoteChange {
                    meta: input.meta.as_deref(),
                    access: input.access,
                    trashed: None,
                    seal_key: input.seal_key,
                },
                &now,
            )
            .await?;
        }
        snapshots::insert(&mut *tx, &snapshot_row).await?;
        if !op_rows.is_empty() {
            ops::insert_batch(&mut *tx, &op_rows).await?;
        }
        if input.access.is_some() || input.seal_key.is_some() {
            let wrong =
                superstow_db::sealed::keys_out_of_step(&mut tx, account_id, &[&note_id]).await?;
            if !wrong.is_empty() {
                return Err(EngineError::invalid_input(
                    "the note is sealed under the wrong key for its level",
                ));
            }
        }
        tx.commit().await.map_err(DbError::from)?;

        Ok(note_row)
    }

    /// Apply a body edit: a new head snapshot plus the ops that produced it,
    /// guarded by optimistic concurrency on `previous_snapshot_id`. Emits
    /// `note.updated` **with** the new `snapshot_id`. Returns the new snapshot.
    pub async fn patch_note(
        &self,
        account_id: &str,
        note_id: &str,
        input: NotePatchInput,
        origin: Option<&str>,
    ) -> EngineResult<SnapshotRow> {
        if input.snapshot.snapshot_id.is_empty() {
            return Err(EngineError::invalid_input(
                "snapshot.snapshot_id is required",
            ));
        }
        if input.snapshot.payload.is_empty() {
            return Err(EngineError::invalid_input("snapshot.payload is required"));
        }
        crate::sealed::validate_body("snapshot.payload", &input.snapshot.payload)?;
        validate_op_sizes("ops", &input.ops)?;
        if input.previous_snapshot_id.is_empty() {
            return Err(EngineError::invalid_input(
                "previous_snapshot_id is required",
            ));
        }

        let now = now_iso();

        // Open the transaction first so the ownership + conflict reads and the
        // dependent writes are one atomic unit (BEGIN IMMEDIATE takes the write
        // lock up front). A concurrent writer therefore can't land between the
        // head-snapshot check and this edit's insert. Early returns drop `tx`,
        // rolling back cleanly.
        let mut tx = self.begin().await?;

        // Ownership + alive check.
        let note = notes::get_by_id(&mut *tx, note_id, account_id)
            .await?
            .ok_or_else(|| EngineError::not_found("note not found"))?;
        if note.deleted_at.is_some() {
            return Err(EngineError::not_found("note not found"));
        }

        // Conflict detection: the head snapshot must be what the client based
        // its edit on. No details on this 409 (matches the pre-engine handler).
        let head = snapshots::get_latest_for_note(&mut *tx, note_id, account_id)
            .await?
            .ok_or_else(|| EngineError::not_found("note not found"))?;
        crate::sealed::require_seal_key(&mut tx, account_id, note_id, input.snapshot.seal_key)
            .await?;
        // Storage counts each note's current body, so an edit is charged only
        // for what it adds over the body it replaces: shortening a note always
        // goes through, even on a full account.
        let growth = input.snapshot.payload.len() as i64 - head.payload.len() as i64;
        self.check_storage(&mut tx, account_id, growth).await?;
        if head.snapshot_id != input.previous_snapshot_id {
            return Err(EngineError::conflict(
                "note has been updated since this edit started",
                Value::Null,
            ));
        }

        let snapshot_row = SnapshotRow {
            snapshot_id: input.snapshot.snapshot_id.clone(),
            note_id: note_id.to_string(),
            payload: input.snapshot.payload.clone(),
            nonce: input.snapshot.nonce.clone(),
            associated_data: input.snapshot.associated_data.clone(),
            op_count: input.snapshot.op_count,
            created_at: now.clone(),
        };
        let op_rows = build_op_rows(
            &input.ops,
            note_id,
            account_id,
            &now,
            &OpProvenance::default(),
        );

        let payload = json!({
            "type": "note.updated",
            "note_id": note_id,
            "snapshot_id": &input.snapshot.snapshot_id,
            "origin": origin,
        });
        let payload_str = serde_json::to_string(&payload)?;

        snapshots::insert(&mut *tx, &snapshot_row).await?;
        if !op_rows.is_empty() {
            ops::insert_batch(&mut *tx, &op_rows).await?;
        }
        notes::touch_updated_at(&mut *tx, note_id, account_id, &now).await?;
        let mut events = EventBatch::default();
        events
            .record(&mut tx, account_id, "note.updated", payload_str, &now)
            .await?;
        self.commit_and_emit(tx, account_id, events).await?;

        Ok(snapshot_row)
    }

    /* ───────────────────────────── reads ───────────────────────────── */

    /// Batch-fetch notes by id. Ids belonging to another account are silently
    /// omitted, so the result may be shorter than `note_ids`.
    pub(crate) async fn get_notes_by_ids(
        &self,
        account_id: &str,
        note_ids: &[&str],
    ) -> EngineResult<Vec<NoteRow>> {
        Ok(notes::get_by_ids_for_account(&self.db, note_ids, account_id).await?)
    }

    /// The head snapshot for a note, or `None` if it has none (or the note
    /// belongs to another account).
    pub async fn get_head_snapshot(
        &self,
        account_id: &str,
        note_id: &str,
    ) -> EngineResult<Option<SnapshotRow>> {
        Ok(snapshots::get_latest_for_note(&self.db, note_id, account_id).await?)
    }

    /// The note's versions as History lists them, newest first: what the
    /// history rule keeps for the account's plan, or every version on a
    /// server without plans. `None` for a note that is not the account's, or
    /// is in the trash.
    pub async fn note_history(
        &self,
        account_id: &str,
        note_id: &str,
    ) -> EngineResult<Option<NoteHistory>> {
        let retention = self
            .plan_limits
            .then_some(&crate::billing::HISTORY_RETENTION);
        Ok(history::list_versions(
            &self.db,
            account_id,
            note_id,
            retention,
            time::OffsetDateTime::now_utc(),
        )
        .await?)
    }

    /// One version of a live note, sealed, with the key it was sealed under,
    /// as History opens it. `None` when the note is not the account's, is in
    /// the trash, or has no such snapshot.
    pub async fn get_note_version(
        &self,
        account_id: &str,
        note_id: &str,
        snapshot_id: &str,
    ) -> EngineResult<Option<SealedSnapshot>> {
        Ok(snapshots::get_for_note(&self.db, account_id, note_id, snapshot_id).await?)
    }

    /// Ops for a note strictly newer than `since`, ascending. Pass `""` for the
    /// full history.
    pub async fn list_ops_since(
        &self,
        account_id: &str,
        note_id: &str,
        since: &str,
    ) -> EngineResult<Vec<OpRow>> {
        Ok(ops::list_since(&self.db, note_id, account_id, since).await?)
    }
}
