//! Pass-through vault operations: everything that moves no note body.
//!
//! These carry no ciphertext, so unlike the note-body commands they need no key
//! and work while the vault is locked. That asymmetry is deliberate: the
//! explorer can show a tree, and a note can be filed or trashed, without the
//! vault being open — the same thing the web client does, where these routes
//! never touched the content key either.
//!
//! Every function here is a thin projection of an engine method. The engine owns
//! the domain rules; this layer only names things the way the frontend does.

use mondview_db::notes::NoteRow;
use mondview_engine::{Engine, NoteMetadataPatchInput};
use serde::{Deserialize, Serialize};

use crate::commands::CommandError;

/// A note's routing-visible metadata. Plaintext by design — paths, types and
/// frontmatter are what the explorer, search and filters run on.
///
/// **Field names are the wire contract, and the contract is
/// `crates/mondview-server/src/wire.rs`.** The frontend types in
/// `apps/web/src/lib/api/types.ts` are snake_case because the HTTP server is, so
/// a `rename_all = "camelCase"` here would hand the explorer notes whose
/// `note_id` is `undefined`. Do not add one; the test below pins the key set.
#[derive(Debug, Serialize)]
pub struct NoteMetadata {
    pub note_id: String,
    #[serde(rename = "type")]
    pub note_type: String,
    pub path: Option<String>,
    pub frontmatter: serde_json::Value,
    /// Section structure, as the editor writes it back. Absent here meant the
    /// `@`-reference picker saw no sections on desktop.
    pub structure: Option<serde_json::Value>,
    pub created_at: String,
    pub updated_at: String,
    pub deleted_at: Option<String>,
}

impl From<&NoteRow> for NoteMetadata {
    fn from(row: &NoteRow) -> Self {
        // A row that somehow holds unparseable JSON yields an empty object (or
        // null structure) rather than failing the whole list: one bad note must
        // not make the explorer unusable.
        Self {
            note_id: row.note_id.clone(),
            note_type: row.note_type.0.clone(),
            path: row.path.clone(),
            frontmatter: serde_json::from_str(&row.frontmatter)
                .unwrap_or_else(|_| serde_json::json!({})),
            structure: row
                .structure
                .as_deref()
                .and_then(|s| serde_json::from_str(s).ok()),
            created_at: row.created_at.clone(),
            updated_at: row.updated_at.clone(),
            deleted_at: row.deleted_at.clone(),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateMetadataInput {
    /// Tri-state, matching the engine: absent leaves the path alone, `null`
    /// unfiles the note, a value moves it.
    #[serde(default, deserialize_with = "deser_opt_nullable")]
    pub path: Option<Option<String>>,
    #[serde(default)]
    pub frontmatter: Option<serde_json::Value>,
    /// Section structure. The editor patches this after every edit; dropping it
    /// meant structure never persisted on desktop.
    #[serde(default)]
    pub structure: Option<serde_json::Value>,
    #[serde(default, rename = "type")]
    pub note_type: Option<String>,
}

/// Distinguishes "field absent" from "field explicitly null" — plain serde
/// collapses both to `None`.
fn deser_opt_nullable<'de, D, T>(de: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(de).map(Some)
}

pub async fn list_notes(
    engine: &Engine,
    account_id: &str,
    include_deleted: bool,
) -> Result<Vec<NoteMetadata>, CommandError> {
    let rows = engine.list_notes(account_id, include_deleted).await?;
    Ok(rows.iter().map(NoteMetadata::from).collect())
}

pub async fn update_metadata(
    engine: &Engine,
    root: &std::path::Path,
    account_id: &str,
    note_id: &str,
    input: UpdateMetadataInput,
) -> Result<NoteMetadata, CommandError> {
    // Metadata is a property of the file, so the file moves first and the
    // index follows. Renaming a note is renaming the user's file; if that
    // cannot be done the index must not claim otherwise.
    let before = engine.get_note(account_id, note_id).await?;
    let old_path = before.as_ref().and_then(|r| r.path.clone());

    if let (Some(old), Some(Some(new_path))) = (old_path.as_deref(), input.path.as_ref()) {
        if old != new_path {
            mondview_files::rename_note(root, old, new_path).map_err(|e| {
                CommandError::invalid_input(format!("could not move the note: {e}"))
            })?;
        }
    }

    // Frontmatter the app models is mirrored into the file; anything it does
    // not model stays exactly where it was.
    if let Some(serde_json::Value::Object(fields)) = input.frontmatter.as_ref() {
        let path = input
            .path
            .as_ref()
            .and_then(|p| p.clone())
            .or(old_path.clone());
        if let Some(path) = path {
            if let Ok(mut file) = mondview_files::read_note(root, &path) {
                file.frontmatter.apply_json(fields);
                mondview_files::write_note(root, &path, &file).map_err(|e| {
                    CommandError::invalid_input(format!("could not write the note: {e}"))
                })?;
            }
        }
    }

    let row = engine
        .patch_note_metadata(
            account_id,
            note_id,
            NoteMetadataPatchInput {
                note_type: input.note_type.map(mondview_db::NoteType),
                path: input.path,
                frontmatter: input.frontmatter,
                structure: input.structure.map(Some),
            },
            None,
        )
        .await?;
    Ok(NoteMetadata::from(&row))
}

/// Soft-delete: the note moves to the trash and is recoverable.
pub async fn delete_note(
    engine: &Engine,
    root: &std::path::Path,
    account_id: &str,
    note_id: &str,
) -> Result<bool, CommandError> {
    // Into the sidecar trash, not unlinked. A note that turns out to have
    // mattered is recoverable with a file manager and no knowledge of this app.
    if let Some(path) = engine
        .get_note(account_id, note_id)
        .await?
        .and_then(|r| r.path)
    {
        let _ = mondview_files::trash_note(root, &path);
    }
    Ok(engine.delete_note(account_id, note_id).await?)
}

pub async fn restore_note(
    engine: &Engine,
    account_id: &str,
    note_id: &str,
) -> Result<NoteMetadata, CommandError> {
    let row = engine.restore_note(account_id, note_id).await?;
    Ok(NoteMetadata::from(&row))
}

/// Permanent. Cascades to the note's snapshots and ops.
pub async fn purge_note(
    engine: &Engine,
    account_id: &str,
    note_id: &str,
) -> Result<bool, CommandError> {
    Ok(engine.purge_note(account_id, note_id).await?)
}

/// A declared folder. snake_case for the same reason as `NoteMetadata` — see
/// its doc comment.
#[derive(Debug, Serialize)]
pub struct Folder {
    pub folder_path: String,
    pub deleted_at: Option<String>,
}

pub async fn list_folders(
    engine: &Engine,
    account_id: &str,
    include_deleted: bool,
) -> Result<Vec<Folder>, CommandError> {
    let rows = engine.list_folders(account_id, include_deleted).await?;
    Ok(rows
        .into_iter()
        .map(|f| Folder {
            folder_path: f.folder_path,
            deleted_at: f.deleted_at,
        })
        .collect())
}

pub async fn create_folder(
    engine: &Engine,
    account_id: &str,
    folder_path: &str,
) -> Result<Folder, CommandError> {
    engine.upsert_folder(account_id, folder_path).await?;
    // Echo the created folder so the caller can update its tree without a
    // refetch — the shape the web client's `dirs.create` returns.
    Ok(Folder {
        folder_path: folder_path.to_string(),
        deleted_at: None,
    })
}

pub async fn delete_folder(
    engine: &Engine,
    account_id: &str,
    folder_path: &str,
) -> Result<(), CommandError> {
    Ok(engine.delete_folder(account_id, folder_path).await?)
}

/// Move a folder, carrying every note under it.
///
/// The engine owns the atomicity and the conflict guard — the rename of every
/// note path and the marker move happen in one transaction, and an occupied
/// destination is refused rather than merged. This is a pass-through so that
/// guarantee cannot drift between the desktop and the server.
pub async fn move_folder(
    engine: &Engine,
    account_id: &str,
    from: &str,
    to: &str,
) -> Result<Folder, CommandError> {
    engine.move_folder(account_id, from, to).await?;
    // Echo the destination, the shape the web client's `dirs.move` returns.
    Ok(Folder {
        folder_path: to.to_string(),
        deleted_at: None,
    })
}

/// Restore a trashed folder and every trashed note under it.
pub async fn restore_folder(
    engine: &Engine,
    account_id: &str,
    folder_path: &str,
) -> Result<Folder, CommandError> {
    let row = engine.restore_folder(account_id, folder_path).await?;
    Ok(Folder {
        folder_path: row.folder_path,
        deleted_at: row.deleted_at,
    })
}

/// Permanently remove a trashed folder marker. Notes inside stay in the trash,
/// to be purged individually or by the retention sweep.
pub async fn purge_folder(
    engine: &Engine,
    account_id: &str,
    folder_path: &str,
) -> Result<bool, CommandError> {
    Ok(engine.purge_folder(account_id, folder_path).await?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use mondview_db::pool::test_pool;

    async fn fixture() -> (Engine, String, tempfile::TempDir) {
        let engine = Engine::without_sink(test_pool().await);
        let account = crate::test_support::new_account(&engine).await;
        (engine, account, tempfile::tempdir().expect("temp dir"))
    }

    /// Pins the wire shape against `crates/mondview-server/src/wire.rs`.
    ///
    /// The desktop adapter and the HTTP server are two independent definitions
    /// of one contract, and the frontend types match the server. A
    /// `rename_all = "camelCase"` on these structs shipped notes and folders
    /// whose ids were `undefined` in the UI — the whole explorer, silently. Key
    /// sets are asserted rather than eyeballed so the drift cannot recur.
    #[test]
    fn note_metadata_keys_match_the_server_wire() {
        let row = NoteRow {
            note_id: "n1".into(),
            account_id: "a".into(),
            note_type: mondview_db::NoteType("capture".into()),
            path: Some("captures/x".into()),
            frontmatter: "{}".into(),
            structure: None,
            created_at: "2026-01-01T00:00:00Z".into(),
            updated_at: "2026-01-01T00:00:00Z".into(),
            deleted_at: None,
            origin_pairing_id: None,
            origin_model: None,
            origin_prompt_hint: None,
            origin_session_id: None,
        };
        let value = serde_json::to_value(NoteMetadata::from(&row)).unwrap();
        let mut keys: Vec<&str> = value
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "created_at",
                "deleted_at",
                "frontmatter",
                "note_id",
                "path",
                "structure",
                "type",
                "updated_at",
            ]
        );
    }

    #[test]
    fn folder_keys_match_the_server_wire() {
        let value = serde_json::to_value(Folder {
            folder_path: "projects".into(),
            deleted_at: None,
        })
        .unwrap();
        let mut keys: Vec<&str> = value
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(keys, ["deleted_at", "folder_path"]);
    }

    /// A placeholder needs no key, which is what lets these run locked.
    /// Put a note at `path`, so a folder move has something to carry.
    async fn file_note(
        engine: &Engine,
        root: &std::path::Path,
        account: &str,
        note_id: &str,
        path: &str,
    ) {
        update_metadata(
            engine,
            root,
            account,
            note_id,
            UpdateMetadataInput {
                path: Some(Some(path.to_string())),
                frontmatter: None,
                structure: None,
                note_type: None,
            },
        )
        .await
        .expect("file the note");
    }

    async fn seed_note(engine: &Engine, account: &str) -> String {
        let row = engine
            .create_note(
                account,
                mondview_engine::NoteCreateInput {
                    note_id: None,
                    note_type: mondview_db::NoteType("capture".into()),
                    initial_snapshot: mondview_engine::InitialSnapshotInput {
                        snapshot_id: None,
                        ciphertext: None,
                        nonce: String::new(),
                        associated_data: String::new(),
                        op_count: 0,
                    },
                    initial_ops: vec![],
                },
            )
            .await
            .expect("create");
        row.note_id
    }

    #[tokio::test]
    async fn filing_a_note_moves_it_and_unfiling_clears_the_path() {
        let (engine, account, dir) = fixture().await;
        let note_id = seed_note(&engine, &account).await;

        let filed = update_metadata(
            &engine,
            dir.path(),
            &account,
            &note_id,
            UpdateMetadataInput {
                path: Some(Some("captures/today".into())),
                frontmatter: None,
                structure: None,
                note_type: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(filed.path.as_deref(), Some("captures/today"));

        // An explicit null unfiles; an absent field would leave it alone.
        let unfiled = update_metadata(
            &engine,
            dir.path(),
            &account,
            &note_id,
            UpdateMetadataInput {
                path: Some(None),
                frontmatter: None,
                structure: None,
                note_type: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(unfiled.path, None);
    }

    /// The editor patches `structure` after every edit; dropping the field meant
    /// section structure never persisted and the `@`-reference picker saw none.
    #[tokio::test]
    async fn patching_structure_persists_it() {
        let (engine, account, dir) = fixture().await;
        let note_id = seed_note(&engine, &account).await;

        let updated = update_metadata(
            &engine,
            dir.path(),
            &account,
            &note_id,
            UpdateMetadataInput {
                path: None,
                frontmatter: None,
                // The engine validates this shape: a section needs an id, a
                // heading and a paragraphs array.
                structure: Some(serde_json::json!({
                    "sections": [{
                        "id": "s1",
                        "heading": "Findings",
                        "paragraphs": []
                    }]
                })),
                note_type: None,
            },
        )
        .await
        .unwrap();

        assert_eq!(
            updated.structure.as_ref().unwrap()["sections"][0]["heading"],
            "Findings"
        );

        // And it survives a re-read, not just the echo.
        let listed = list_notes(&engine, &account, false).await.unwrap();
        assert_eq!(
            listed[0].structure.as_ref().unwrap()["sections"][0]["heading"],
            "Findings"
        );
    }

    #[tokio::test]
    async fn trashing_hides_a_note_from_the_default_list_and_restoring_brings_it_back() {
        let (engine, account, dir) = fixture().await;
        let note_id = seed_note(&engine, &account).await;

        assert!(delete_note(&engine, dir.path(), &account, &note_id)
            .await
            .unwrap());
        let live = list_notes(&engine, &account, false).await.unwrap();
        assert!(live.is_empty(), "a trashed note is not live");

        let with_trash = list_notes(&engine, &account, true).await.unwrap();
        assert_eq!(with_trash.len(), 1);
        assert!(with_trash[0].deleted_at.is_some());

        restore_note(&engine, &account, &note_id).await.unwrap();
        assert_eq!(list_notes(&engine, &account, false).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn purging_is_permanent() {
        let (engine, account, dir) = fixture().await;
        let note_id = seed_note(&engine, &account).await;
        delete_note(&engine, dir.path(), &account, &note_id)
            .await
            .unwrap();

        assert!(purge_note(&engine, &account, &note_id).await.unwrap());
        let all = list_notes(&engine, &account, true).await.unwrap();
        assert!(all.is_empty(), "a purged note is gone from the trash too");
    }

    #[tokio::test]
    async fn a_declared_folder_survives_having_no_notes_in_it() {
        let (engine, account, _dir) = fixture().await;
        create_folder(&engine, &account, "projects").await.unwrap();

        let folders = list_folders(&engine, &account, false).await.unwrap();
        assert_eq!(folders.len(), 1);
        assert_eq!(folders[0].folder_path, "projects");

        delete_folder(&engine, &account, "projects").await.unwrap();
        assert!(list_folders(&engine, &account, false)
            .await
            .unwrap()
            .is_empty());
    }
    /// A move carries the notes with it. The engine does this in one
    /// transaction; the point of asserting it here is that the pass-through
    /// does not quietly lose the cascade.
    #[tokio::test]
    async fn moving_a_folder_carries_its_notes() {
        let (engine, account, dir) = fixture().await;
        create_folder(&engine, &account, "projects").await.unwrap();
        let note_id = seed_note(&engine, &account).await;
        file_note(&engine, dir.path(), &account, &note_id, "projects/one.md").await;

        let moved = move_folder(&engine, &account, "projects", "archive")
            .await
            .unwrap();
        assert_eq!(moved.folder_path, "archive");

        let notes = list_notes(&engine, &account, false).await.unwrap();
        assert_eq!(notes[0].path.as_deref(), Some("archive/one.md"));
    }

    /// The conflict guard is a correctness property, not a nicety: merging into
    /// an occupied path would silently interleave two trees.
    #[tokio::test]
    async fn moving_onto_an_occupied_path_is_refused() {
        let (engine, account, _dir) = fixture().await;
        create_folder(&engine, &account, "a").await.unwrap();
        create_folder(&engine, &account, "b").await.unwrap();

        assert!(
            matches!(
                move_folder(&engine, &account, "a", "b").await,
                Err(CommandError::Conflict { .. })
            ),
            "an occupied destination must conflict, not merge"
        );
    }

    #[tokio::test]
    async fn a_folder_cannot_be_moved_into_its_own_subtree() {
        let (engine, account, _dir) = fixture().await;
        create_folder(&engine, &account, "a").await.unwrap();
        assert!(move_folder(&engine, &account, "a", "a/b").await.is_err());
    }

    #[tokio::test]
    async fn restoring_a_folder_brings_back_its_notes() {
        let (engine, account, dir) = fixture().await;
        create_folder(&engine, &account, "projects").await.unwrap();
        let note_id = seed_note(&engine, &account).await;
        file_note(&engine, dir.path(), &account, &note_id, "projects/one.md").await;
        delete_folder(&engine, &account, "projects").await.unwrap();
        assert!(list_notes(&engine, &account, false)
            .await
            .unwrap()
            .is_empty());

        let restored = restore_folder(&engine, &account, "projects").await.unwrap();
        assert_eq!(restored.folder_path, "projects");
        assert!(restored.deleted_at.is_none(), "a restored folder is live");
        assert_eq!(
            list_notes(&engine, &account, false).await.unwrap().len(),
            1,
            "the cascade must bring the notes back too"
        );
    }

    #[tokio::test]
    async fn purging_a_folder_removes_the_marker_and_is_idempotent() {
        let (engine, account, _dir) = fixture().await;
        create_folder(&engine, &account, "projects").await.unwrap();
        delete_folder(&engine, &account, "projects").await.unwrap();

        assert!(purge_folder(&engine, &account, "projects").await.unwrap());
        // Nothing left to purge reads as false, not an error.
        assert!(!purge_folder(&engine, &account, "projects").await.unwrap());
        assert!(list_folders(&engine, &account, true)
            .await
            .unwrap()
            .is_empty());
    }
}
