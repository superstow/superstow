//! Sealed metadata: what the web app writes instead of plaintext paths.
//!
//! The browser seals a note's path, frontmatter and structure into one blob,
//! and keeps its declared folders and access rules in sealed documents. The
//! engine stores those blobs, versions them, and never opens them. Folder
//! moves, deletes and restores are planned in the browser and arrive here as
//! one batch of per-note changes, applied in a single transaction or not at
//! all.

use serde::Deserialize;
use serde_json::json;
use superstow_db::{
    notes,
    sealed::{self, DocName, NoteChange, SealedNoteRow, VaultDocRow},
    snapshots::{self, SnapshotRow},
    types::Access,
};

use crate::events::EventBatch;
use crate::moves::{self, MoveSettleInput};
use crate::{
    error::{EngineError, EngineResult},
    now_iso, Engine,
};

/// How far one rotation may move the shared key version forward.
const MAX_KEY_STEP: i64 = 1 << 20;

/// The largest sealed metadata blob accepted, in bytes of its encoded form.
/// Frontmatter is capped per value elsewhere; this bounds the whole record so
/// one note cannot be used to store anything else.
pub const MAX_META_BYTES: usize = 512 * 1024;
/// The largest sealed document. The folder list and the rules for a personal
/// vault are a few kilobytes; this leaves a lot of room and still bounds it.
pub const MAX_DOC_BYTES: usize = 4 * 1024 * 1024;
/// The most notes one batch may change. A folder move touches every note under
/// it; this is far beyond a personal vault's largest folder.
pub const MAX_BATCH_NOTES: usize = 10_000;
/// The largest re-sealed note body, matching what a body write accepts.
pub const MAX_SNAPSHOT_BYTES: usize = 8 * 1024 * 1024;

/// Why a write that would seal under the shared key is refused while a
/// revoked bridge still holds it.
pub(crate) const ROTATE_FIRST: &str =
    "a disconnected bridge still holds the shared key; rotate it first";

/// The refusal for a write while a revoked bridge still holds the shared key:
/// a conflict whose details say a rotation is owed.
fn rotation_owed(message: &str) -> EngineError {
    EngineError::conflict(message, json!({ "rotation_owed": true }))
}

/// Refuse with `message` (see [`rotation_owed`]) while a revoked bridge still
/// holds the account's current shared key: nothing new may be sealed under it
/// until the key rotates.
pub(crate) async fn ensure_rotation_not_owed(
    conn: &mut sqlx::SqliteConnection,
    account_id: &str,
    message: &str,
) -> EngineResult<()> {
    if superstow_db::bridges::rotation_owed(conn, account_id).await? {
        return Err(rotation_owed(message));
    }
    Ok(())
}

/// One note's change inside a batch, or on its own.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NoteChangeInput {
    pub note_id: String,
    pub expected_version: i64,
    #[serde(default)]
    pub meta: Option<String>,
    #[serde(default)]
    pub access: Option<Access>,
    /// `true` trashes the note, `false` restores it.
    #[serde(default)]
    pub trashed: Option<bool>,
    /// Delete the note for good. Cannot be combined with any other change.
    #[serde(default)]
    pub purge: bool,
    /// The key the note is sealed under after this change: 0 the content key,
    /// n shared key version n. Changing it re-seals the note, so `meta` and
    /// (unless the note has no body yet) `snapshot` must come with it.
    #[serde(default)]
    pub seal_key: Option<i64>,
    /// The note's body, which becomes the new head: the text it has, re-sealed,
    /// or a new one (`edited`).
    #[serde(default)]
    pub snapshot: Option<BatchSnapshotInput>,
    /// With `access`: whether this write confirms the level. Absent means it
    /// does. `false` keeps a bridge-created note held for the user while its
    /// level is corrected: the browser moved it out of a trusted level and
    /// the user has yet to keep or remove it.
    #[serde(default)]
    pub level_confirmed: Option<bool>,
}

/// A note's body, sealed under the key the note has after the change.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BatchSnapshotInput {
    pub snapshot_id: String,
    pub payload: String,
    /// The head the body was read from. A body edit that landed in between
    /// makes the write stale, rather than overwriting the edit.
    pub previous_snapshot_id: String,
    /// The text is not the head's: a move rewrote the links in it. A version of
    /// its own, charged as any save is. Absent, it is the head's re-sealed, and
    /// held to its size.
    #[serde(default)]
    pub edited: bool,
}

/// Moving the account to its next shared key, after a bridge is revoked.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RotationInput {
    /// Must be the account's current version plus one.
    pub shared_key_version: i64,
    /// The new key sealed to each bridge that remains. Every active bridge
    /// must be here, or it would be left holding a key that opens nothing.
    pub wraps: Vec<BridgeWrapInput>,
    /// Proposals the browser saw waiting. It keeps a sealed list of those, and takes
    /// any other under an older key for a bridge kept on it, so it has to see them all.
    #[serde(default)]
    pub pending_proposals: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BridgeWrapInput {
    pub pairing_id: String,
    pub wrapped_shared_key: String,
}

/// One sealed document's new contents.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DocWriteInput {
    pub name: DocName,
    pub payload: String,
    /// `0` creates the document; anything else must match its current version.
    pub expected_version: i64,
}

/// A document the batch was planned against but does not rewrite. Its version
/// must still match, or the batch is stale like any other.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DocCheckInput {
    pub name: DocName,
    pub expected_version: i64,
}

/// Several changes that stand or fall together.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BatchInput {
    #[serde(default)]
    pub notes: Vec<NoteChangeInput>,
    #[serde(default)]
    pub docs: Vec<DocWriteInput>,
    /// Documents read but not written. An access level computed from the
    /// rules names the rules' version here, so a tab holding stale rules
    /// cannot write levels the current rules would not give.
    #[serde(default)]
    pub doc_checks: Vec<DocCheckInput>,
    #[serde(default)]
    pub rotation: Option<RotationInput>,
    /// The agent's move this batch carries out, or takes back. Settled in the
    /// same transaction, so a move is applied once and never by halves.
    #[serde(default)]
    pub settle_move: Option<MoveSettleInput>,
}

/// What a batch wrote: each note's new version (absent for a purge) and each
/// document's.
#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct BatchResult {
    pub notes: Vec<(String, Option<i64>)>,
    pub docs: Vec<(DocName, i64)>,
}

/// A sealed blob as the client sends it: non-empty, bounded, and nothing but
/// the base64url alphabet the envelope is encoded in. The engine cannot check
/// that it decrypts, only that it could be an envelope at all.
pub(crate) fn validate_sealed(field: &str, value: &str, max: usize) -> EngineResult<()> {
    if value.is_empty() {
        return Err(EngineError::invalid_input(format!(
            "{field} must not be empty"
        )));
    }
    if value.len() > max {
        return Err(EngineError::invalid_input(format!(
            "{field} exceeds {max} bytes"
        )));
    }
    let base64ish = value
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'+' | b'/' | b'='));
    if !base64ish {
        return Err(EngineError::invalid_input(format!(
            "{field} is not an encoded envelope"
        )));
    }
    Ok(())
}

/// Check a note's sealed metadata blob before storing it.
pub(crate) fn validate_meta(meta: &str) -> EngineResult<()> {
    validate_sealed("meta", meta, MAX_META_BYTES)
}

/// Check a sealed note body before storing it. Storage use is counted with
/// SQLite's `length()`, which counts characters and stops at a NUL: holding
/// every body to the encoded alphabet makes that count its size in bytes.
pub(crate) fn validate_body(field: &str, body: &str) -> EngineResult<()> {
    validate_sealed(field, body, MAX_SNAPSHOT_BYTES)
}

fn validate_change(change: &NoteChangeInput) -> EngineResult<()> {
    crate::validation::validate_client_id(&change.note_id, "note_id")?;
    if change.expected_version < 0 {
        return Err(EngineError::invalid_input(
            "expected_version must not be negative",
        ));
    }
    if let Some(meta) = &change.meta {
        validate_meta(meta)?;
    }
    if let Some(snap) = &change.snapshot {
        crate::validation::validate_client_id(&snap.snapshot_id, "snapshot_id")?;
        validate_body("snapshot.payload", &snap.payload)?;
        if change.seal_key.is_none() && !snap.edited {
            return Err(EngineError::invalid_input(
                "a re-sealed body must name its key",
            ));
        }
    }
    if let Some(key) = change.seal_key {
        if key < 0 {
            return Err(EngineError::invalid_input("seal_key must not be negative"));
        }
        if change.meta.is_none() {
            return Err(EngineError::invalid_input(
                "changing a note's key re-seals its metadata too",
            ));
        }
    }
    let changes_something = change.meta.is_some()
        || change.access.is_some()
        || change.trashed.is_some()
        || change.seal_key.is_some()
        || change.snapshot.is_some();
    if change.purge && changes_something {
        return Err(EngineError::invalid_input(
            "a purge cannot also change the note",
        ));
    }
    if !change.purge && !changes_something {
        return Err(EngineError::invalid_input("the change changes nothing"));
    }
    Ok(())
}

impl Engine {
    /// Every note on the account, as sealed rows. Trashed ones too when asked.
    pub async fn list_sealed_notes(
        &self,
        account_id: &str,
        include_deleted: bool,
    ) -> EngineResult<Vec<SealedNoteRow>> {
        Ok(sealed::list_notes(&self.db, account_id, include_deleted).await?)
    }

    pub async fn get_sealed_note(
        &self,
        account_id: &str,
        note_id: &str,
    ) -> EngineResult<Option<SealedNoteRow>> {
        Ok(sealed::get_note(&self.db, account_id, note_id).await?)
    }

    /// Apply a batch in one transaction. Any stale version, missing note or
    /// stale document rolls the whole batch back and reports which ones, so the
    /// browser can re-read and re-plan. Emits one `vault.changed` event.
    pub async fn apply_batch(
        &self,
        account_id: &str,
        batch: BatchInput,
        origin: Option<&str>,
    ) -> EngineResult<BatchResult> {
        if batch.notes.is_empty() && batch.docs.is_empty() && batch.rotation.is_none() {
            return Err(EngineError::invalid_input("the batch is empty"));
        }
        if batch.notes.len() > MAX_BATCH_NOTES {
            return Err(EngineError::invalid_input(format!(
                "a batch changes at most {MAX_BATCH_NOTES} notes"
            )));
        }
        let mut seen = std::collections::HashSet::new();
        for change in &batch.notes {
            validate_change(change)?;
            if !seen.insert(change.note_id.as_str()) {
                return Err(EngineError::invalid_input(format!(
                    "note {} appears twice in the batch",
                    change.note_id
                )));
            }
        }
        let mut seen_docs = std::collections::HashSet::new();
        for doc in &batch.docs {
            validate_sealed("payload", &doc.payload, MAX_DOC_BYTES)?;
            if doc.expected_version < 0 {
                return Err(EngineError::invalid_input(
                    "expected_version must not be negative",
                ));
            }
            if !seen_docs.insert(doc.name) {
                return Err(EngineError::invalid_input(format!(
                    "document {} appears twice in the batch",
                    doc.name.as_str()
                )));
            }
        }

        if batch.settle_move.is_some() && batch.rotation.is_some() {
            return Err(EngineError::invalid_input(
                "a rotation cannot also settle a move",
            ));
        }
        let now = now_iso();
        let payload = serde_json::to_string(&json!({
            "type": "vault.changed",
            "origin": origin,
        }))?;

        let mut tx = self.begin().await?;
        // A revoked bridge holds the current shared key: nothing new may be
        // sealed under it until the key rotates (this batch may be that).
        // Not `ensure_rotation_not_owed`: here an owed rotation refuses only
        // a batch that seals under the shared key, and the cheap owed check
        // runs before the batch scan.
        if batch.rotation.is_none()
            && superstow_db::bridges::rotation_owed(&mut *tx, account_id).await?
            && seals_under_shared_key(&mut tx, account_id, &batch).await?
        {
            return Err(rotation_owed(ROTATE_FIRST));
        }
        // First, so that a move another tab settled is told apart from a vault
        // that merely changed: reading again and retrying would move it twice.
        let settled = match &batch.settle_move {
            Some(input) => {
                Some(moves::settle(&mut tx, account_id, input, &batch.notes, &now).await?)
            }
            None => None,
        };
        // Charged: only what new metadata and new text add over what they
        // replace. A move that rewrites links or gives a longer path adds some, so a full
        // account can be refused one. Re-sealed heads and documents are not charged, so it
        // can still un-share and rotate; each is bounded instead. A re-seal carries the
        // head's text and nothing more (see `reseal_fits`). Documents are a
        // closed set of four, each within MAX_DOC_BYTES, and they count towards
        // usage: the most an account can hold past its limit this way is four
        // documents, and once past it every charged write is refused. A
        // rotation is not charged at all: it must always be able to finish.
        if batch.rotation.is_none() {
            let changed: Vec<&str> = batch
                .notes
                .iter()
                .filter(|c| c.meta.is_some() && !c.purge)
                .map(|c| c.note_id.as_str())
                .collect();
            let before =
                superstow_db::billing::meta_bytes_of(&mut *tx, account_id, &changed).await?;
            let after: i64 = batch
                .notes
                .iter()
                .filter_map(|c| c.meta.as_ref())
                .map(|m| m.len() as i64)
                .sum();
            let mut growth = after - before;
            for change in &batch.notes {
                let Some(snap) = change.snapshot.as_ref().filter(|s| s.edited) else {
                    continue;
                };
                let head =
                    snapshots::get_latest_for_note(&mut *tx, &change.note_id, account_id).await?;
                growth += snap.payload.len() as i64 - head.map_or(0, |h| h.payload.len() as i64);
            }
            self.check_storage(&mut tx, account_id, growth).await?;
        }
        let mut result = BatchResult::default();
        let mut stale_notes = Vec::new();
        for change in &batch.notes {
            if change.purge {
                let gone = sealed::purge_note(
                    &mut *tx,
                    account_id,
                    &change.note_id,
                    change.expected_version,
                )
                .await?;
                if gone {
                    result.notes.push((change.note_id.clone(), None));
                } else {
                    stale_notes.push(change.note_id.clone());
                }
                continue;
            }
            let note_change = NoteChange {
                meta: change.meta.as_deref(),
                access: change.access,
                trashed: change.trashed,
                seal_key: change.seal_key,
            };
            let applied = if batch.rotation.is_some() {
                sealed::reseal_note(
                    &mut *tx,
                    account_id,
                    &change.note_id,
                    change.expected_version,
                    &note_change,
                    &now,
                )
                .await?
            } else {
                sealed::update_note(
                    &mut *tx,
                    account_id,
                    &change.note_id,
                    change.expected_version,
                    &note_change,
                    &now,
                )
                .await?
            };
            // The browser setting a level is the browser confirming it: it
            // resolved the level from the sealed path and the rules. Unless it
            // says the note is still held for the user.
            if applied.is_some() && change.access.is_some() {
                let confirmed = change.level_confirmed.unwrap_or(true);
                sealed::set_level_confirmed(&mut *tx, account_id, &change.note_id, confirmed)
                    .await?;
            }
            match applied {
                Some(v) => result.notes.push((change.note_id.clone(), Some(v))),
                None => {
                    stale_notes.push(change.note_id.clone());
                    continue;
                }
            }
            if change.seal_key.is_some() || change.snapshot.is_some() {
                let head =
                    snapshots::get_latest_for_note(&mut *tx, &change.note_id, account_id).await?;
                match (&change.snapshot, head) {
                    (Some(snap), Some(head)) if head.snapshot_id == snap.previous_snapshot_id => {
                        let row = SnapshotRow {
                            snapshot_id: snap.snapshot_id.clone(),
                            note_id: change.note_id.clone(),
                            payload: snap.payload.clone(),
                            nonce: String::new(),
                            associated_data: String::new(),
                            op_count: head.op_count + i64::from(snap.edited),
                            created_at: now.clone(),
                        };
                        if snap.edited {
                            snapshots::insert(&mut *tx, &row).await?;
                            notes::touch_updated_at(&mut *tx, &change.note_id, account_id, &now)
                                .await?;
                            continue;
                        }
                        if !reseal_fits(&head, &snap.snapshot_id, &snap.payload) {
                            return Err(EngineError::invalid_input(format!(
                                "the re-sealed body of {} is larger than the text it re-seals",
                                change.note_id
                            )));
                        }
                        // Stamped with the note's new key by the insert itself,
                        // and marked as the head's text, so a proposal that read
                        // it is not taken for stale.
                        snapshots::insert_reseal(&mut *tx, &row, &head.snapshot_id).await?;
                    }
                    // A placeholder with no body has nothing to re-seal.
                    (None, Some(head)) if head.payload.is_empty() => {}
                    (None, None) => {}
                    _ => stale_notes.push(change.note_id.clone()),
                }
            }
        }
        let mut stale_docs = Vec::new();
        for check in &batch.doc_checks {
            if !sealed::doc_version_is(&mut *tx, account_id, check.name, check.expected_version)
                .await?
            {
                stale_docs.push(check.name.as_str());
            }
        }
        for doc in &batch.docs {
            match sealed::put_doc(
                &mut *tx,
                account_id,
                doc.name,
                &doc.payload,
                doc.expected_version,
                &now,
            )
            .await?
            {
                Some(v) => result.docs.push((doc.name, v)),
                None => stale_docs.push(doc.name.as_str()),
            }
        }
        if !stale_notes.is_empty() || !stale_docs.is_empty() {
            // Dropping the transaction rolls every write above back.
            drop(tx);
            return Err(EngineError::conflict(
                "the vault changed since it was read",
                json!({ "notes": stale_notes, "docs": stale_docs }),
            ));
        }
        // After the stale check: a stale note was not re-sealed, and the rotation
        // would refuse it as left behind (400) where a read again (409) is owed.
        if let Some(rotation) = &batch.rotation {
            if let Err(e) = self.apply_rotation(&mut tx, account_id, rotation).await {
                drop(tx);
                return Err(e);
            }
        }
        let touched: Vec<&str> = batch
            .notes
            .iter()
            .filter(|c| !c.purge)
            .map(|c| c.note_id.as_str())
            .collect();
        let mismatched = sealed::keys_out_of_step(&mut tx, account_id, &touched).await?;
        if !mismatched.is_empty() {
            drop(tx);
            return Err(EngineError::invalid_input(format!(
                "notes sealed under the wrong key for their level: {}",
                mismatched.join(", ")
            )));
        }
        let mut events = EventBatch::default();
        events
            .record(&mut tx, account_id, "vault.changed", payload, &now)
            .await?;
        for change in &batch.notes {
            let Some(snap) = change.snapshot.as_ref().filter(|s| s.edited) else {
                continue;
            };
            let payload = updated_event(&change.note_id, &snap.snapshot_id, origin)?;
            events
                .record(&mut tx, account_id, "note.updated", payload, &now)
                .await?;
        }
        if let Some(settled) = settled {
            events
                .record(
                    &mut tx,
                    account_id,
                    settled.event_type,
                    settled.payload,
                    &now,
                )
                .await?;
        }
        self.commit_and_emit(tx, account_id, events).await?;
        Ok(result)
    }

    /// Move to a later shared key: every active bridge gets its new wrap, and no
    /// live note may stay sealed under an older shared key. Usually the next one.
    /// A browser that has seen a later version than this server holds moves past
    /// it in one step: stepping through the versions between would seal notes
    /// under keys a disconnected bridge may hold. A bounded step, so that one
    /// request cannot spend the versions.
    async fn apply_rotation(
        &self,
        tx: &mut sqlx::Transaction<'static, sqlx::Sqlite>,
        account_id: &str,
        rotation: &RotationInput,
    ) -> EngineResult<()> {
        let current = superstow_db::bridges::shared_key_version(&mut **tx, account_id).await?;
        if rotation.shared_key_version <= current
            || rotation.shared_key_version > i64::from(u32::MAX)
            || rotation.shared_key_version > current + MAX_KEY_STEP
        {
            return Err(EngineError::conflict(
                "the shared key changed since it was read",
                json!({ "shared_key_version": current }),
            ));
        }
        let active = superstow_db::bridges::active_bridge_ids(&mut **tx, account_id).await?;
        let mut given: Vec<&str> = rotation
            .wraps
            .iter()
            .map(|w| w.pairing_id.as_str())
            .collect();
        given.sort_unstable();
        let mut expected: Vec<&str> = active.iter().map(String::as_str).collect();
        expected.sort_unstable();
        if given != expected {
            return Err(EngineError::conflict(
                "the bridges changed since they were read",
                json!({ "bridges": active }),
            ));
        }
        let waiting =
            superstow_db::bridges::pending_under_key(&mut **tx, account_id, current).await?;
        if !waiting
            .iter()
            .all(|id| rotation.pending_proposals.contains(id))
        {
            return Err(EngineError::conflict(
                "a proposal arrived since they were read",
                json!({}),
            ));
        }
        for wrap in &rotation.wraps {
            if wrap.wrapped_shared_key.is_empty() || wrap.wrapped_shared_key.len() > 4096 {
                return Err(EngineError::invalid_input(
                    "wrapped_shared_key is malformed",
                ));
            }
            superstow_db::bridges::replace_wrap(
                &mut **tx,
                account_id,
                &wrap.pairing_id,
                &wrap.wrapped_shared_key,
                rotation.shared_key_version,
            )
            .await?;
        }
        superstow_db::bridges::move_shared_key_version(
            &mut **tx,
            account_id,
            current,
            rotation.shared_key_version,
        )
        .await?;
        let left =
            sealed::count_shared_not_under(&mut **tx, account_id, rotation.shared_key_version)
                .await?;
        if left > 0 {
            return Err(EngineError::invalid_input(format!(
                "{left} shared notes were not re-sealed under the new key"
            )));
        }
        Ok(())
    }

    pub async fn list_vault_docs(&self, account_id: &str) -> EngineResult<Vec<VaultDocRow>> {
        Ok(sealed::list_docs(&self.db, account_id).await?)
    }
}

/// Whether a re-sealed body is no larger than the head it re-seals. The same
/// text under another key is the same size, except that the snapshot's
/// associated data, which the envelope carries, names the snapshot: a longer id
/// makes room for exactly its extra bytes, and a shorter one takes it back. So
/// however many times a note is re-sealed, its head stays within the id's bound
/// of the text it was written with. Compared in decoded bytes, so base64's
/// rounding cannot creep upwards either.
fn reseal_fits(head: &SnapshotRow, snapshot_id: &str, payload: &str) -> bool {
    fn decoded_len(b64: &str) -> i64 {
        (b64.trim_end_matches('=').len() as i64 * 3) / 4
    }
    let room = snapshot_id.len() as i64 - head.snapshot_id.len() as i64;
    decoded_len(payload) <= decoded_len(&head.payload) + room
}

/// Refuse a body sealed under a key other than the note's current one, or under
/// a shared key a revoked bridge still holds. A body that names no key is held to
/// the note's own.
pub(crate) async fn require_seal_key(
    tx: &mut sqlx::Transaction<'static, sqlx::Sqlite>,
    account_id: &str,
    note_id: &str,
    claimed: Option<i64>,
) -> EngineResult<()> {
    let current = sealed::get_note(&mut **tx, account_id, note_id)
        .await?
        .map_or(0, |n| n.seal_key);
    if claimed.is_some_and(|claimed| claimed != current) {
        return Err(EngineError::conflict(
            "the note was re-sealed since it was read; read it again",
            json!({ "seal_key": current }),
        ));
    }
    if current > 0 {
        ensure_rotation_not_owed(tx, account_id, ROTATE_FIRST).await?;
    }
    Ok(())
}

/// What the account's other tabs hear when a note's text is saved.
pub(crate) fn updated_event(
    note_id: &str,
    snapshot_id: &str,
    origin: Option<&str>,
) -> EngineResult<String> {
    Ok(serde_json::to_string(&json!({
        "type": "note.updated",
        "note_id": note_id,
        "snapshot_id": snapshot_id,
        "origin": origin,
    }))?)
}

/// Whether a batch writes anything a holder of the shared key can read: a head
/// or metadata on a shared key, or the rules bridges read. Metadata names no key
/// of its own, so its row's counts. An un-share names key 0, and a level or trash
/// change seals nothing, so what takes sharing away is not caught here.
async fn seals_under_shared_key(
    tx: &mut sqlx::Transaction<'static, sqlx::Sqlite>,
    account_id: &str,
    batch: &BatchInput,
) -> EngineResult<bool> {
    if batch.docs.iter().any(|d| d.name == DocName::SharedRules) {
        return Ok(true);
    }
    for change in &batch.notes {
        let shared = match change.seal_key {
            Some(key) => key > 0,
            None if (change.meta.is_some() || change.snapshot.is_some()) && !change.purge => {
                sealed::get_note(&mut **tx, account_id, &change.note_id)
                    .await?
                    .is_some_and(|n| n.seal_key > 0)
            }
            None => false,
        };
        if shared {
            return Ok(true);
        }
    }
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::input::{InitialSnapshotInput, NoteCreateInput};
    use superstow_db::{
        accounts::{self, AccountRow},
        pool::test_pool,
        AccountStatus,
    };

    const ACCOUNT: &str = "ACRN-SEAL-TEST-0001";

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
                created_at: "2026-10-10T00:00:00Z".into(),
            },
        )
        .await
        .unwrap();
        engine
    }

    async fn create(engine: &Engine, id: &str, meta: &str) {
        engine
            .create_note(
                ACCOUNT,
                NoteCreateInput {
                    note_id: Some(id.into()),
                    meta: Some(meta.into()),
                    access: None,
                    rules_version: None,
                    seal_key: None,
                    initial_snapshot: InitialSnapshotInput {
                        snapshot_id: None,
                        payload: None,
                        nonce: String::new(),
                        associated_data: String::new(),
                        op_count: 0,
                    },
                    initial_ops: vec![],
                },
            )
            .await
            .unwrap();
    }

    fn change(id: &str, version: i64) -> NoteChangeInput {
        NoteChangeInput {
            note_id: id.into(),
            expected_version: version,
            meta: None,
            access: None,
            trashed: None,
            purge: false,
            seal_key: None,
            snapshot: None,
            level_confirmed: None,
        }
    }

    /// Share a note the way the browser does: a new level, and its metadata
    /// re-sealed under shared key version 1. The fixture notes are
    /// placeholders, so there is no body to re-seal.
    fn shared(c: NoteChangeInput) -> NoteChangeInput {
        NoteChangeInput {
            access: Some(Access::Shared),
            seal_key: Some(1),
            meta: Some("c2hhcmVk".into()),
            ..c
        }
    }

    #[tokio::test]
    async fn sharing_without_re_sealing_is_refused() {
        let engine = fixture().await;
        create(&engine, "note_a", "YQ").await;
        let batch = BatchInput {
            notes: vec![NoteChangeInput {
                access: Some(Access::Shared),
                ..change("note_a", 1)
            }],
            ..Default::default()
        };
        let err = engine.apply_batch(ACCOUNT, batch, None).await.unwrap_err();
        assert!(matches!(err, EngineError::InvalidInput(_)), "{err:?}");
        let a = engine
            .get_sealed_note(ACCOUNT, "note_a")
            .await
            .unwrap()
            .unwrap();
        assert_eq!((a.access.as_str(), a.seal_key), ("private", 0));
    }

    #[tokio::test]
    async fn a_note_created_with_meta_starts_sealed_at_version_one() {
        let engine = fixture().await;
        create(&engine, "note_a", "c2VhbGVk").await;
        let row = engine
            .get_sealed_note(ACCOUNT, "note_a")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.meta.as_deref(), Some("c2VhbGVk"));
        assert_eq!(row.meta_version, 1);
        assert_eq!(row.access, "private");
    }

    /// A folder move is many notes and the folder list together. If any one of
    /// them was changed by another tab, none of the batch may land: half a moved
    /// folder is worse than a refused one.
    #[tokio::test]
    async fn one_stale_note_rolls_the_whole_batch_back() {
        let engine = fixture().await;
        create(&engine, "note_a", "YQ").await;
        create(&engine, "note_b", "Yg").await;

        let batch = BatchInput {
            doc_checks: vec![],
            rotation: None,
            settle_move: None,
            notes: vec![
                NoteChangeInput {
                    meta: Some("bW92ZWQ".into()),
                    ..change("note_a", 1)
                },
                // Stale: note_b is at version 1.
                NoteChangeInput {
                    meta: Some("bW92ZWQ".into()),
                    ..change("note_b", 0)
                },
            ],
            docs: vec![DocWriteInput {
                name: DocName::Folders,
                payload: "Zm9sZGVycw".into(),
                expected_version: 0,
            }],
        };
        let err = engine.apply_batch(ACCOUNT, batch, None).await.unwrap_err();
        match err {
            EngineError::Conflict { details, .. } => {
                assert_eq!(details["notes"], json!(["note_b"]));
            }
            other => panic!("expected a conflict, got {other:?}"),
        }
        let a = engine
            .get_sealed_note(ACCOUNT, "note_a")
            .await
            .unwrap()
            .unwrap();
        assert_eq!((a.meta.as_deref(), a.meta_version), (Some("YQ"), 1));
        assert!(engine.list_vault_docs(ACCOUNT).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_batch_applies_changes_purges_and_documents_together() {
        let engine = fixture().await;
        create(&engine, "note_a", "YQ").await;
        create(&engine, "note_b", "Yg").await;
        let batch = BatchInput {
            doc_checks: vec![],
            rotation: None,
            settle_move: None,
            notes: vec![
                NoteChangeInput {
                    trashed: Some(true),
                    ..shared(change("note_a", 1))
                },
                NoteChangeInput {
                    purge: true,
                    ..change("note_b", 1)
                },
            ],
            docs: vec![DocWriteInput {
                name: DocName::AccessRules,
                payload: "cnVsZXM".into(),
                expected_version: 0,
            }],
        };
        let result = engine.apply_batch(ACCOUNT, batch, None).await.unwrap();
        assert_eq!(
            result.notes,
            vec![
                ("note_a".to_string(), Some(2)),
                ("note_b".to_string(), None)
            ]
        );
        assert_eq!(result.docs, vec![(DocName::AccessRules, 1)]);
        let a = engine
            .get_sealed_note(ACCOUNT, "note_a")
            .await
            .unwrap()
            .unwrap();
        assert!(a.deleted_at.is_some());
        assert_eq!(a.access, "shared");
        assert!(engine
            .get_sealed_note(ACCOUNT, "note_b")
            .await
            .unwrap()
            .is_none());
    }

    /// Levels computed from stale rules must not land: the batch names the
    /// rules' version it read, and a newer version refuses the whole batch.
    #[tokio::test]
    async fn a_batch_planned_against_stale_rules_is_refused() {
        let engine = fixture().await;
        create(&engine, "note_a", "YQ").await;
        let rules = |v: i64| DocWriteInput {
            name: DocName::AccessRules,
            payload: "cnVsZXM".into(),
            expected_version: v,
        };
        engine
            .apply_batch(
                ACCOUNT,
                BatchInput {
                    doc_checks: vec![],
                    rotation: None,
                    settle_move: None,
                    notes: vec![],
                    docs: vec![rules(0)],
                },
                None,
            )
            .await
            .unwrap();
        let widen = |checked: i64| BatchInput {
            notes: vec![shared(change("note_a", 1))],
            docs: vec![],
            rotation: None,
            settle_move: None,
            doc_checks: vec![DocCheckInput {
                name: DocName::AccessRules,
                expected_version: checked,
            }],
        };
        let err = engine
            .apply_batch(ACCOUNT, widen(0), None)
            .await
            .unwrap_err();
        assert!(matches!(err, EngineError::Conflict { .. }));
        let a = engine
            .get_sealed_note(ACCOUNT, "note_a")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(a.access, "private");
        engine.apply_batch(ACCOUNT, widen(1), None).await.unwrap();
    }

    #[tokio::test]
    async fn malformed_batches_are_refused_before_anything_is_written() {
        let engine = fixture().await;
        create(&engine, "note_a", "YQ").await;
        let cases = vec![
            BatchInput::default(),
            BatchInput {
                doc_checks: vec![],
                rotation: None,
                settle_move: None,
                notes: vec![change("note_a", 1)],
                docs: vec![],
            },
            BatchInput {
                doc_checks: vec![],
                rotation: None,
                settle_move: None,
                notes: vec![NoteChangeInput {
                    purge: true,
                    trashed: Some(true),
                    ..change("note_a", 1)
                }],
                docs: vec![],
            },
            BatchInput {
                doc_checks: vec![],
                rotation: None,
                settle_move: None,
                notes: vec![
                    NoteChangeInput {
                        trashed: Some(true),
                        ..change("note_a", 1)
                    },
                    NoteChangeInput {
                        trashed: Some(false),
                        ..change("note_a", 1)
                    },
                ],
                docs: vec![],
            },
            BatchInput {
                doc_checks: vec![],
                rotation: None,
                settle_move: None,
                notes: vec![NoteChangeInput {
                    meta: Some("not base64 <script>".into()),
                    ..change("note_a", 1)
                }],
                docs: vec![],
            },
        ];
        for batch in cases {
            let err = engine.apply_batch(ACCOUNT, batch, None).await.unwrap_err();
            assert!(matches!(err, EngineError::InvalidInput(_)), "{err:?}");
        }
        let a = engine
            .get_sealed_note(ACCOUNT, "note_a")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(a.meta_version, 1);
    }
}
