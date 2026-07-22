//! Note domain operations — create, body patch, metadata patch, delete,
//! restore, purge. These own the multi-write orchestration and event emission
//! that previously lived inline in the HTTP note handlers.
//!
//! Every write that touches more than one row runs in a single transaction
//! ([`Engine::begin`]); the durable `events::insert` for an emitted event goes
//! in that same transaction, and the live fan-out fires only after commit (via
//! [`Engine::emit_committed`]).
//!
//! Reads live here too. They return `mondview_db` row types verbatim — the
//! engine defines no wire shapes, so each adapter projects rows into its own
//! transport format. Reads are always account-scoped by the db layer; a row
//! belonging to another account reads as absent, never as an error.

use mondview_core::{new_note_id, new_snapshot_id};
use mondview_db::{
    events,
    notes::{self, MetadataPatch, NoteFilter, NoteRow},
    ops::{self, OpRow},
    snapshots::{self, SnapshotRow},
    DbError,
};
use serde_json::{json, Value};

use crate::error::{EngineError, EngineResult};
use crate::input::{NoteCreateInput, NoteMetadataPatchInput, NotePatchInput, NoteQuery};
use crate::ops::{build_op_rows, OpProvenance};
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
        if input.initial_snapshot.ciphertext.is_empty() {
            return Err(EngineError::invalid_input(
                "initial_snapshot.ciphertext is required",
            ));
        }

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
            note_type: input.note_type.clone(),
            title_ciphertext: String::new(),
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
            ciphertext: input.initial_snapshot.ciphertext.clone(),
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
        notes::insert(&mut *tx, &note_row).await?;
        snapshots::insert(&mut *tx, &snapshot_row).await?;
        if !op_rows.is_empty() {
            ops::insert_batch(&mut *tx, &op_rows).await?;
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
        if input.snapshot.ciphertext.is_empty() {
            return Err(EngineError::invalid_input(
                "snapshot.ciphertext is required",
            ));
        }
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
        if head.snapshot_id != input.previous_snapshot_id {
            return Err(EngineError::conflict(
                "note has been updated since this edit started",
                Value::Null,
            ));
        }

        let snapshot_row = SnapshotRow {
            snapshot_id: input.snapshot.snapshot_id.clone(),
            note_id: note_id.to_string(),
            ciphertext: input.snapshot.ciphertext.clone(),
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
        events::insert(&mut *tx, account_id, "note.updated", &payload_str, &now).await?;
        tx.commit().await.map_err(DbError::from)?;

        self.emit_committed(account_id, payload_str).await;

        Ok(snapshot_row)
    }

    /// Apply a metadata patch (type/path/frontmatter/structure) with
    /// last-write-wins semantics. Emits `note.updated` **without** a
    /// `snapshot_id` (the body is unchanged). Returns the re-read note row.
    pub async fn patch_note_metadata(
        &self,
        account_id: &str,
        note_id: &str,
        input: NoteMetadataPatchInput,
        origin: Option<&str>,
    ) -> EngineResult<NoteRow> {
        // Validate inputs before touching the DB (tri-state: only a present
        // value is validated; an explicit null clears without validation).
        if let Some(Some(path)) = &input.path {
            validation::validate_path(Some(path))?;
        }
        if let Some(fm) = &input.frontmatter {
            validation::validate_frontmatter(fm)?;
        }
        if let Some(Some(s)) = &input.structure {
            validation::validate_structure(s)?;
        }

        let now = now_iso();

        // Ownership + alive check.
        let note = notes::get_by_id(&self.db, note_id, account_id)
            .await?
            .ok_or_else(|| EngineError::not_found("note not found"))?;
        if note.deleted_at.is_some() {
            return Err(EngineError::not_found("note not found"));
        }

        // Serialise optional JSON values to strings for the DB layer.
        let frontmatter_json: Option<String> = input.frontmatter.as_ref().map(|v| v.to_string());
        let structure_json: Option<Option<String>> = input
            .structure
            .as_ref()
            .map(|opt| opt.as_ref().map(|v| v.to_string()));

        let patch = MetadataPatch {
            note_type: input.note_type.clone(),
            path: input.path.as_ref().map(|opt| opt.as_deref()),
            frontmatter: frontmatter_json.as_deref(),
            structure: structure_json.as_ref().map(|opt| opt.as_deref()),
        };

        // No `snapshot_id` (the body is unchanged). `origin` lets the WS layer
        // skip echoing this write back to the tab that made it.
        let payload = json!({
            "type": "note.updated",
            "note_id": note_id,
            "origin": origin,
        });
        let payload_str = serde_json::to_string(&payload)?;

        let mut tx = self.begin().await?;
        notes::force_update_metadata(&mut *tx, note_id, account_id, &now, &patch).await?;
        events::insert(&mut *tx, account_id, "note.updated", &payload_str, &now).await?;
        tx.commit().await.map_err(DbError::from)?;

        self.emit_committed(account_id, payload_str).await;

        notes::get_by_id(&self.db, note_id, account_id)
            .await?
            .ok_or_else(|| EngineError::not_found("note not found"))
    }

    /// Soft-delete a note. Single write, no event. Returns `true` if a matching
    /// live row was tombstoned.
    pub async fn delete_note(&self, account_id: &str, note_id: &str) -> EngineResult<bool> {
        Ok(notes::soft_delete(&self.db, note_id, account_id, &now_iso()).await?)
    }

    /// Restore a soft-deleted note. Returns the restored row, or `NotFound` if
    /// no matching trashed row exists.
    pub async fn restore_note(&self, account_id: &str, note_id: &str) -> EngineResult<NoteRow> {
        let now = now_iso();
        if !notes::restore(&self.db, note_id, account_id, &now).await? {
            return Err(EngineError::not_found("note not found"));
        }
        notes::get_by_id(&self.db, note_id, account_id)
            .await?
            .ok_or_else(|| EngineError::not_found("note not found"))
    }

    /// Permanently delete a note (FK cascade drops its snapshots + ops).
    /// Returns `true` if a matching row was removed.
    pub async fn purge_note(&self, account_id: &str, note_id: &str) -> EngineResult<bool> {
        Ok(notes::purge(&self.db, note_id, account_id).await?)
    }

    /* ───────────────────────────── reads ───────────────────────────── */

    /// One note by id, or `None` when it doesn't exist or belongs to another
    /// account.
    ///
    /// Returns soft-deleted (tombstoned) notes too — callers that need to
    /// distinguish "missing" from "in the trash" branch on `deleted_at`
    /// themselves. Collapsing the two here would cost the MCP adapter its
    /// separate `note_not_found` / `note_deleted` agent-facing codes.
    pub async fn get_note(&self, account_id: &str, note_id: &str) -> EngineResult<Option<NoteRow>> {
        Ok(notes::get_by_id(&self.db, note_id, account_id).await?)
    }

    /// Every note for the account, newest-updated first.
    pub async fn list_notes(
        &self,
        account_id: &str,
        include_deleted: bool,
    ) -> EngineResult<Vec<NoteRow>> {
        Ok(notes::list_for_account(&self.db, account_id, include_deleted).await?)
    }

    /// Notes matching a composed filter. Takes the engine's owned [`NoteQuery`]
    /// and converts to the db layer's borrowed filter internally.
    pub async fn query_notes(
        &self,
        account_id: &str,
        query: &NoteQuery,
    ) -> EngineResult<Vec<NoteRow>> {
        let filter = NoteFilter {
            include_deleted: query.include_deleted,
            note_type: query.note_type.as_deref(),
            project: query.project.as_deref(),
            path_prefix: query.path_prefix.as_deref(),
            status: query.status.as_deref(),
            tags: &query.tags,
            referenced_by: query.referenced_by.as_deref(),
            order_by: query.order_by.as_deref(),
            order_direction: query.order_direction.as_deref(),
            limit: query.limit,
        };
        Ok(notes::list_filtered(&self.db, account_id, &filter).await?)
    }

    /// Batch-fetch notes by id. Ids belonging to another account are silently
    /// omitted, so the result may be shorter than `note_ids`.
    pub async fn get_notes_by_ids(
        &self,
        account_id: &str,
        note_ids: &[&str],
    ) -> EngineResult<Vec<NoteRow>> {
        Ok(notes::get_by_ids_for_account(&self.db, note_ids, account_id).await?)
    }

    /// Literal full-text search over routing-visible columns (paths, headings,
    /// frontmatter) — bodies are ciphertext, so this is metadata search.
    ///
    /// `limit` is taken as already resolved: the default and ceiling are
    /// transport policy, not domain policy, and the adapters genuinely differ
    /// (the UI pages at 20/max 100; the agent tool defaults to 10/max 50 with
    /// its own error code). Each adapter keeps its own clamp and query-length
    /// rule; this method owns only the account-scoped read.
    pub async fn search_notes(
        &self,
        account_id: &str,
        query: &str,
        limit: i64,
    ) -> EngineResult<Vec<NoteRow>> {
        Ok(notes::search(&self.db, account_id, query, limit).await?)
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

    /// The note's current head marker: the id of its most recent op, falling
    /// back to its head snapshot id, or `None` for a note with neither.
    ///
    /// This is the optimistic-concurrency token an agent echoes back to prove
    /// it read the current state. Both MCP call sites previously loaded the
    /// entire op history just to take the last entry; this reads one row.
    pub async fn note_head_marker(
        &self,
        account_id: &str,
        note_id: &str,
    ) -> EngineResult<Option<String>> {
        if let Some(op) = ops::get_latest(&self.db, note_id, account_id).await? {
            return Ok(Some(op.op_id));
        }
        Ok(
            snapshots::get_latest_for_note(&self.db, note_id, account_id)
                .await?
                .map(|s| s.snapshot_id),
        )
    }
}
