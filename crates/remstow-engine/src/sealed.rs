//! Sealed metadata: what the web app writes instead of plaintext paths.
//!
//! The browser seals a note's path, frontmatter and structure into one blob,
//! and keeps its declared folders and access rules in sealed documents. The
//! engine stores those blobs, versions them, and never opens them. Folder
//! moves, deletes and restores are planned in the browser and arrive here as
//! one batch of per-note changes, applied in a single transaction or not at
//! all.
//!
//! The plaintext functions elsewhere in this crate (prefix cascades, search,
//! path-keyed rules) stay for the parked desktop app, whose notes are files on
//! its own disk. Nothing here calls them.

use remstow_db::{
    folder_settings::Access,
    sealed::{self, DocName, NoteChange, SealedNoteRow, VaultDocRow},
    DbError,
};
use serde::Deserialize;
use serde_json::json;

use crate::{
    error::{EngineError, EngineResult},
    now_iso, Engine,
};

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
fn validate_sealed(field: &str, value: &str, max: usize) -> EngineResult<()> {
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
    let changes_something =
        change.meta.is_some() || change.access.is_some() || change.trashed.is_some();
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
        if batch.notes.is_empty() && batch.docs.is_empty() {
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

        let now = now_iso();
        let payload = serde_json::to_string(&json!({
            "type": "vault.changed",
            "origin": origin,
        }))?;

        let mut tx = self.begin().await?;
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
            let applied = sealed::update_note(
                &mut *tx,
                account_id,
                &change.note_id,
                change.expected_version,
                &NoteChange {
                    meta: change.meta.as_deref(),
                    access: change.access,
                    trashed: change.trashed,
                },
                &now,
            )
            .await?;
            match applied {
                Some(v) => result.notes.push((change.note_id.clone(), Some(v))),
                None => stale_notes.push(change.note_id.clone()),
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
        remstow_db::events::insert(&mut *tx, account_id, "vault.changed", &payload, &now).await?;
        tx.commit().await.map_err(DbError::from)?;
        self.emit_committed(account_id, payload).await;
        Ok(result)
    }

    pub async fn list_vault_docs(&self, account_id: &str) -> EngineResult<Vec<VaultDocRow>> {
        Ok(sealed::list_docs(&self.db, account_id).await?)
    }

    /// Plaintext metadata still on rows written before sealing, for the
    /// browser's one-shot upgrade.
    pub async fn list_legacy_metadata(&self, account_id: &str) -> EngineResult<LegacyMetadata> {
        let notes = sealed::list_legacy_notes(&self.db, account_id).await?;
        let folders = remstow_db::folders::list_for_account(&self.db, account_id, true).await?;
        let rules = remstow_db::folder_settings::list_access_rules(&self.db, account_id).await?;
        Ok(LegacyMetadata {
            notes,
            folders,
            rules,
        })
    }

    /// Drop the plaintext folder markers and rules once the browser has sealed
    /// them into documents. Note rows clear their own plaintext when sealed.
    ///
    /// Refused while any note still holds plaintext: clearing the rules first
    /// would leave those notes' levels decided by nothing.
    pub async fn clear_legacy_metadata(&self, account_id: &str) -> EngineResult<()> {
        if !sealed::list_legacy_notes(&self.db, account_id)
            .await?
            .is_empty()
        {
            return Err(EngineError::conflict(
                "seal every note before clearing the rest",
                json!(null),
            ));
        }
        let mut tx = self.begin().await?;
        let folders = sqlx::query("DELETE FROM folders WHERE account_id = ?")
            .bind(account_id)
            .execute(&mut *tx)
            .await
            .map_err(DbError::from)?
            .rows_affected();
        let rules = sqlx::query("DELETE FROM folder_settings WHERE account_id = ?")
            .bind(account_id)
            .execute(&mut *tx)
            .await
            .map_err(DbError::from)?
            .rows_affected();
        tx.commit().await.map_err(DbError::from)?;
        // Only when something was actually cleared, so the call is not a way to
        // make the server rebuild its shared search index on demand. The index
        // is shared by every account, and terms from rows sealed before
        // secure delete was on may sit in older segments; merging drops them.
        if folders + rules > 0 {
            sqlx::query("INSERT INTO notes_fts(notes_fts) VALUES ('optimize')")
                .execute(&self.db)
                .await
                .map_err(DbError::from)?;
        }
        Ok(())
    }
}

/// Everything readable an account still holds from before sealing.
#[derive(Debug, Clone)]
pub struct LegacyMetadata {
    pub notes: Vec<remstow_db::sealed::LegacyNoteMeta>,
    pub folders: Vec<remstow_db::folders::FolderRow>,
    pub rules: Vec<remstow_db::folder_settings::AccessRule>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::input::{InitialSnapshotInput, NoteCreateInput};
    use remstow_db::{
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
        }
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
            notes: vec![
                NoteChangeInput {
                    trashed: Some(true),
                    access: Some(Access::Shared),
                    ..change("note_a", 1)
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
                    notes: vec![],
                    docs: vec![rules(0)],
                },
                None,
            )
            .await
            .unwrap();
        let widen = |checked: i64| BatchInput {
            notes: vec![NoteChangeInput {
                access: Some(Access::Shared),
                ..change("note_a", 1)
            }],
            docs: vec![],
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
                notes: vec![change("note_a", 1)],
                docs: vec![],
            },
            BatchInput {
                doc_checks: vec![],
                notes: vec![NoteChangeInput {
                    purge: true,
                    trashed: Some(true),
                    ..change("note_a", 1)
                }],
                docs: vec![],
            },
            BatchInput {
                doc_checks: vec![],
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
