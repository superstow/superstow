//! Note domain operations — create, body patch, metadata patch, delete,
//! restore, purge. These own the multi-write orchestration and event emission
//! that previously lived inline in the HTTP note handlers.
//!
//! Every write that touches more than one row runs in a single transaction
//! ([`Engine::begin`]); the durable `events::insert` for an emitted event goes
//! in that same transaction, and the live fan-out fires only after commit (via
//! [`Engine::emit_committed`]).
//!
//! Reads live here too. They return `remstow_db` row types verbatim — the
//! engine defines no wire shapes, so each adapter projects rows into its own
//! transport format. Reads are always account-scoped by the db layer; a row
//! belonging to another account reads as absent, never as an error.

use remstow_core::{new_note_id, new_snapshot_id};
use remstow_db::{
    events, folder_settings,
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

/// Frontmatter keys whose value is a single note id. Mirrors the db layer's
/// reverse-lookup `SCALAR_REF_KEYS`; the `related` array is walked alongside.
const OUTBOUND_REF_KEYS: [&str; 3] = ["project", "parent", "supersedes"];

/// How a note is related to the one asked about.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RelationKind {
    /// The subject note points at this one via a frontmatter ref.
    Links,
    /// This note points at the subject.
    Backlinks,
}

/// A related note plus which direction the edge runs. A read model over
/// `NoteRow` — adapters project their own brief/wire shape.
#[derive(Debug, Clone)]
pub struct RelatedNote {
    pub note: NoteRow,
    pub relation: RelationKind,
}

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

        if let Some(meta) = &input.meta {
            crate::sealed::validate_meta(meta)?;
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
        if input.seal_key.is_some_and(|k| k > 0)
            && remstow_db::bridges::rotation_owed(&mut *tx, account_id).await?
        {
            return Err(EngineError::conflict(
                "a disconnected bridge still holds the shared key; rotate it first",
                json!({ "rotation_owed": true }),
            ));
        }
        if let Some(version) = input.rules_version {
            let current = remstow_db::sealed::doc_version_is(
                &mut *tx,
                account_id,
                remstow_db::sealed::DocName::AccessRules,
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
            remstow_db::sealed::update_note(
                &mut *tx,
                account_id,
                &note_id,
                0,
                &remstow_db::sealed::NoteChange {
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
            let wrong = crate::sealed::keys_out_of_step(&mut tx, account_id, &[&note_id]).await?;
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
        let event_id =
            events::insert(&mut *tx, account_id, "note.updated", &payload_str, &now).await?;
        tx.commit().await.map_err(DbError::from)?;

        self.emit_committed(account_id, vec![(event_id, payload_str)])
            .await;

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
        // A note's own sharing/trust rule is keyed on its path, so a path change
        // has to carry it. In the same transaction: a rule that briefly pointed
        // at the old path would be a note that is briefly unprotected.
        //
        // Unfiling drops the rule instead of moving it. An unfiled note has no
        // key to hang one on, and a rule kept aside would silently re-grant the
        // moment the note was filed anywhere at all.
        if let (Some(old_path), Some(new_path)) = (note.path.as_deref(), input.path.as_ref()) {
            match new_path {
                Some(new_path) => {
                    folder_settings::move_file_rule(&mut tx, account_id, old_path, new_path, &now)
                        .await?;
                }
                None => {
                    folder_settings::delete_file_rule(&mut *tx, account_id, old_path).await?;
                }
            }
        }
        let event_id =
            events::insert(&mut *tx, account_id, "note.updated", &payload_str, &now).await?;
        tx.commit().await.map_err(DbError::from)?;

        self.emit_committed(account_id, vec![(event_id, payload_str)])
            .await;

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

    /// Notes related to `note_id` through plaintext frontmatter refs: `Links`
    /// (the subject's own outbound refs, resolved) and `Backlinks` (notes
    /// pointing at it). There is no body-derived or semantic graph here.
    ///
    /// `limit` is taken already resolved — its default and ceiling are transport
    /// policy, like `search_notes`. It bounds the backlinks query in SQL and
    /// then caps the combined result.
    ///
    /// Ported verbatim, INCLUDING a known wart: links are collected unbounded
    /// and the cap is applied to the concatenation at the end, so a subject with
    /// many outbound refs can crowd its backlinks out entirely. Fixing that
    /// changes results, so it is deliberately left for its own commit.
    ///
    /// A subject note that is missing, unparseable, or another account's simply
    /// contributes no links — never an error.
    pub async fn related_notes(
        &self,
        account_id: &str,
        note_id: &str,
        include_links: bool,
        include_backlinks: bool,
        limit: i64,
    ) -> EngineResult<Vec<RelatedNote>> {
        let cap = limit.max(0) as usize;
        if cap == 0 {
            return Ok(Vec::new());
        }

        let mut links: Vec<NoteRow> = Vec::new();
        if include_links {
            let subject = notes::get_by_ids_for_account(&self.db, &[note_id], account_id).await?;
            if let Some(row) = subject.first() {
                // A malformed frontmatter yields no links rather than failing
                // the whole read.
                if let Ok(fm) = serde_json::from_str::<Value>(&row.frontmatter) {
                    let mut ids: Vec<String> = Vec::new();
                    for key in OUTBOUND_REF_KEYS {
                        if let Some(id) = fm.get(key).and_then(|v| v.as_str()) {
                            ids.push(id.to_string());
                        }
                    }
                    if let Some(arr) = fm.get("related").and_then(|v| v.as_array()) {
                        ids.extend(arr.iter().filter_map(|v| v.as_str().map(str::to_string)));
                    }
                    // Never fetch more than could be returned: a note listing
                    // hundreds of refs would otherwise load them all to drop
                    // most of them.
                    ids.truncate(cap);
                    let refs: Vec<&str> = ids.iter().map(String::as_str).collect();
                    if !refs.is_empty() {
                        links = notes::get_by_ids_for_account(&self.db, &refs, account_id).await?;
                    }
                }
            }
        }

        let mut backlinks: Vec<NoteRow> = Vec::new();
        if include_backlinks {
            // Bounded in SQL so a heavily-referenced note doesn't load its whole
            // backlink set just to truncate it.
            let filter = NoteFilter {
                referenced_by: Some(note_id),
                limit: Some(limit),
                ..Default::default()
            };
            backlinks = notes::list_filtered(&self.db, account_id, &filter).await?;
        }

        // `limit` bounds the combined result, so the two kinds share it. Each
        // side is guaranteed half, and whatever the other side does not use is
        // available to it — so asking for both never returns zero of one kind
        // just because the other had plenty. Appending then truncating silently
        // dropped every backlink whenever a note had `limit` outbound refs.
        let take_links = links.len().min(cap - backlinks.len().min(cap / 2));
        let take_backlinks = backlinks.len().min(cap - take_links);

        let mut related: Vec<RelatedNote> = Vec::with_capacity(take_links + take_backlinks);
        related.extend(links.into_iter().take(take_links).map(|note| RelatedNote {
            note,
            relation: RelationKind::Links,
        }));
        related.extend(
            backlinks
                .into_iter()
                .take(take_backlinks)
                .map(|note| RelatedNote {
                    note,
                    relation: RelationKind::Backlinks,
                }),
        );
        Ok(related)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use remstow_core::new_note_id;
    use remstow_db::{
        accounts::{self, AccountRow},
        pool::test_pool,
        AccountStatus,
    };

    const ACCOUNT: &str = "ACRN-RELATED-TEST-0001";
    const NOW: &str = "2026-07-21T10:00:00Z";

    async fn fixture() -> Engine {
        let engine = Engine::without_sink(test_pool().await);
        accounts::insert(
            &engine.db,
            &AccountRow {
                account_id: ACCOUNT.into(),
                passphrase_hash: "h".into(),
                kdf_params: "{}".into(),
                status: AccountStatus::Active,
                paid_through_at: None,
                last_login_at: None,
                created_at: NOW.into(),
            },
        )
        .await
        .unwrap();
        engine
    }

    async fn add_note(engine: &Engine, id: &str, frontmatter: &str) {
        notes::insert(
            &engine.db,
            &NoteRow {
                note_id: id.into(),
                account_id: ACCOUNT.into(),
                path: Some("captures/x".into()),
                frontmatter: frontmatter.into(),
                structure: None,
                created_at: NOW.into(),
                updated_at: NOW.into(),
                deleted_at: None,
                origin_pairing_id: None,
                origin_model: None,
                origin_prompt_hint: None,
                origin_session_id: None,
            },
        )
        .await
        .unwrap();
    }

    /// `limit` bounds the combined result, so the two relation kinds have to
    /// share it. Appending all links and then truncating meant a note with more
    /// outbound refs than `limit` reported **zero** backlinks, silently, however
    /// many it actually had.
    #[tokio::test]
    async fn links_do_not_starve_backlinks_under_a_shared_limit() {
        let engine = fixture().await;
        let subject = new_note_id();

        // 8 outbound refs...
        let mut refs = Vec::new();
        for _ in 0..8 {
            let id = new_note_id();
            add_note(&engine, &id, "{}").await;
            refs.push(id);
        }
        let related_json = serde_json::to_string(&refs).unwrap();
        add_note(
            &engine,
            &subject,
            &format!(r#"{{"related":{related_json}}}"#),
        )
        .await;

        // ...and 8 notes pointing back at it.
        for _ in 0..8 {
            let id = new_note_id();
            add_note(&engine, &id, &format!(r#"{{"project":"{subject}"}}"#)).await;
        }

        let out = engine
            .related_notes(ACCOUNT, &subject, true, true, 6)
            .await
            .unwrap();

        assert_eq!(out.len(), 6, "the combined limit is still respected");
        let backlinks = out
            .iter()
            .filter(|r| r.relation == RelationKind::Backlinks)
            .count();
        assert!(
            backlinks > 0,
            "backlinks must not be starved by a note with many outbound refs"
        );
        assert!(
            out.iter().any(|r| r.relation == RelationKind::Links),
            "and links must still be represented"
        );
    }

    #[tokio::test]
    async fn resolves_outbound_refs_and_backlinks() {
        let engine = fixture().await;
        let subject = new_note_id();
        let project = new_note_id();
        let sibling = new_note_id();
        add_note(&engine, &project, "{}").await;
        add_note(&engine, &subject, &format!(r#"{{"project":"{project}"}}"#)).await;
        // `sibling` points AT the subject -> a backlink.
        add_note(&engine, &sibling, &format!(r#"{{"parent":"{subject}"}}"#)).await;

        let out = engine
            .related_notes(ACCOUNT, &subject, true, true, 10)
            .await
            .unwrap();
        let links: Vec<&RelatedNote> = out
            .iter()
            .filter(|r| r.relation == RelationKind::Links)
            .collect();
        let backlinks: Vec<&RelatedNote> = out
            .iter()
            .filter(|r| r.relation == RelationKind::Backlinks)
            .collect();
        assert_eq!(links.len(), 1);
        assert_eq!(links[0].note.note_id, project);
        assert_eq!(backlinks.len(), 1);
        assert_eq!(backlinks[0].note.note_id, sibling);
    }

    #[tokio::test]
    async fn each_direction_can_be_excluded() {
        let engine = fixture().await;
        let subject = new_note_id();
        let project = new_note_id();
        add_note(&engine, &project, "{}").await;
        add_note(&engine, &subject, &format!(r#"{{"project":"{project}"}}"#)).await;

        let links_only = engine
            .related_notes(ACCOUNT, &subject, true, false, 10)
            .await
            .unwrap();
        assert!(links_only.iter().all(|r| r.relation == RelationKind::Links));

        let backlinks_only = engine
            .related_notes(ACCOUNT, &subject, false, true, 10)
            .await
            .unwrap();
        assert!(backlinks_only
            .iter()
            .all(|r| r.relation == RelationKind::Backlinks));
    }

    #[tokio::test]
    async fn a_malformed_frontmatter_yields_no_links_not_an_error() {
        let engine = fixture().await;
        let subject = new_note_id();
        add_note(&engine, &subject, "{not json").await;
        let out = engine
            .related_notes(ACCOUNT, &subject, true, true, 10)
            .await
            .unwrap();
        assert!(out.is_empty());
    }

    #[tokio::test]
    async fn a_missing_or_foreign_subject_contributes_no_links() {
        let engine = fixture().await;
        let out = engine
            .related_notes(ACCOUNT, "note_does_not_exist", true, true, 10)
            .await
            .unwrap();
        assert!(out.is_empty());
    }

    #[tokio::test]
    async fn the_limit_caps_the_combined_result() {
        // This test was written to pin the pre-fix behaviour (links collected
        // unbounded, cap applied to the concatenation, backlinks crowded out) so
        // that fixing it would be a visible, deliberate change. This is that
        // change: the cap still bounds the combined result, but the two kinds
        // now share it.
        let engine = fixture().await;
        let subject = new_note_id();
        let a = new_note_id();
        let b = new_note_id();
        let backlinker = new_note_id();
        add_note(&engine, &a, "{}").await;
        add_note(&engine, &b, "{}").await;
        add_note(
            &engine,
            &subject,
            &format!(r#"{{"related":["{a}","{b}"]}}"#),
        )
        .await;
        add_note(
            &engine,
            &backlinker,
            &format!(r#"{{"parent":"{subject}"}}"#),
        )
        .await;

        let out = engine
            .related_notes(ACCOUNT, &subject, true, true, 2)
            .await
            .unwrap();
        assert_eq!(out.len(), 2, "the cap still bounds the combined result");
        // One of each: the two links no longer crowd the backlink out.
        assert_eq!(
            out.iter()
                .filter(|r| r.relation == RelationKind::Links)
                .count(),
            1
        );
        assert_eq!(
            out.iter()
                .filter(|r| r.relation == RelationKind::Backlinks)
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn vault_summary_counts_live_notes_and_reports_freshness() {
        let engine = fixture().await;
        let empty = engine.vault_summary(ACCOUNT).await.unwrap();
        assert_eq!(empty.total_notes, 0);
        assert_eq!(empty.pending_proposals, 0);
        assert!(empty.last_modified_at.is_none());
        assert_eq!(empty.vault_created_at, NOW);

        add_note(&engine, &new_note_id(), "{}").await;
        let one = engine.vault_summary(ACCOUNT).await.unwrap();
        assert_eq!(one.total_notes, 1);
        assert_eq!(one.last_modified_at.as_deref(), Some(NOW));
    }

    #[tokio::test]
    async fn vault_summary_rejects_an_unknown_account() {
        let engine = fixture().await;
        assert!(engine.vault_summary("ACRN-NOPE-0000").await.is_err());
    }
}
