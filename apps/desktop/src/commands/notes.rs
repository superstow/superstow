//! Note bodies, which live in files.
//!
//! The markdown file is the note. Everything the index holds about a body is a
//! record of what the file said last time mondview looked, kept so that a later
//! change can be diffed against it, and rebuildable by rescanning if it is
//! lost. Reads come from the file, because anything else would mean showing the
//! user something other than what is on their disk.
//!
//! Bodies are no longer sealed at rest. That sealing was inherited from the
//! hosted app, where the server held the notes and the client had to encrypt
//! before upload; on a machine the user already controls it mostly duplicated
//! full-disk encryption while making the notes unreadable to every other tool.
//! Sealing still happens at the boundary that needs it, on the way to a relay.
//!
//! **Identifiers are minted here, never accepted from the webview.** The
//! associated-data builders concatenate their inputs without delimiters, so they
//! can collide on variable-length values; they are safe only because every id
//! minted by the crypto crate is fixed-length. A caller-supplied string reaching
//! one would reintroduce that collision.

use std::path::Path;

use mondview_core::{new_note_id, new_snapshot_id};
use mondview_db::NoteType;
use mondview_engine::{
    Engine, InitialSnapshotInput, NoteCreateInput, NotePatchInput, PatchSnapshotInput,
};
use mondview_files::{Frontmatter, NoteFile};
use serde::{Deserialize, Serialize};

use crate::commands::CommandError;
use crate::keyholder::KeyHolder;

/// The lock still decides whether note content may cross the boundary.
///
/// It no longer decides whether the content is *readable* -- the files are
/// plaintext on a disk the user controls, and anything running as them can read
/// them. What locking means now is that this app will not show or change your
/// notes until you unlock it, which is a smaller promise than the one sealing
/// made, and worth stating plainly rather than implying the old one.
fn require_unlocked(keys: &KeyHolder) -> Result<(), CommandError> {
    if keys.is_unlocked() {
        Ok(())
    } else {
        Err(CommandError::Locked)
    }
}

/// A note body plus the coordinates needed to write the next revision. Field
/// names match the frontend's `DecryptedSnapshot`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DecryptedSnapshot {
    pub note_id: String,
    pub snapshot_id: String,
    pub op_count: i64,
    pub body: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateNoteInput {
    #[serde(rename = "type")]
    pub note_type: String,
    /// The body to write, or `null` for the empty note a fresh composer creates
    /// before its first save.
    pub body: Option<String>,
    pub path: Option<String>,
    /// The note type's default frontmatter, which the explorer supplies on
    /// create. Dropping it meant a new typed note came back with none.
    pub frontmatter: Option<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchBodyInput {
    pub body: String,
    pub previous_snapshot_id: String,
    pub op_count: i64,
}

/// Where a note lives, according to the index.
///
/// A note without a path cannot exist once files are the truth: a note is a
/// file, and a file has a name. Notes created without one are given one.
async fn note_path_for(
    engine: &Engine,
    account_id: &str,
    note_id: &str,
) -> Result<String, CommandError> {
    let row = engine
        .get_note(account_id, note_id)
        .await?
        .ok_or_else(|| CommandError::not_found("note not found"))?;
    row.path
        .ok_or_else(|| CommandError::not_found("note has no path on disk"))
}

/// A path no note occupies yet, by appending a counter.
///
/// Silently overwriting a file that is already there would be the worst
/// possible failure in a directory the user keeps their own work in.
fn free_note_path(root: &Path, desired: &str) -> String {
    if !mondview_files::note_exists(root, desired) {
        return desired.to_string();
    }
    for n in 2..10_000 {
        let candidate = format!("{desired} {n}");
        if !mondview_files::note_exists(root, &candidate) {
            return candidate;
        }
    }
    format!("{desired} {}", new_note_id())
}

/// Build the frontmatter a new note starts with: its type, then whatever the
/// caller supplied.
fn initial_frontmatter(note_type: &str, supplied: Option<&serde_json::Value>) -> Frontmatter {
    let mut fm = Frontmatter::default();
    fm.set("type", serde_json::Value::String(note_type.to_string()));
    if let Some(serde_json::Value::Object(map)) = supplied {
        for (key, value) in map {
            if key == "type" {
                continue;
            }
            fm.set(key, value.clone());
        }
    }
    fm
}

/// Write a brand new note file, choosing a free path, and report where it went.
///
/// Shared with the proposal-accept path: a note an agent creates is a file like
/// any other, and the collision handling must not be written twice.
pub fn write_new_note_file(
    root: &Path,
    desired: Option<&str>,
    note_type: &str,
    body: &str,
) -> Result<String, CommandError> {
    let desired = desired
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .unwrap_or("Untitled");
    let path = free_note_path(root, desired);
    let file = NoteFile {
        frontmatter: initial_frontmatter(note_type, None),
        body: body.to_string(),
    };
    mondview_files::write_note(root, &path, &file)
        .map_err(|e| CommandError::invalid_input(format!("could not write the note: {e}")))?;
    Ok(path)
}

/// Replace an existing note's body on disk, keeping its frontmatter.
///
/// Read-modify-write, so an accepted edit costs the user nothing that mondview
/// does not model: a nested block another tool wrote is still there afterwards.
pub async fn write_body_to_file(
    engine: &Engine,
    root: &Path,
    account_id: &str,
    note_id: &str,
    body: &str,
) -> Result<(), CommandError> {
    let path = note_path_for(engine, account_id, note_id).await?;
    let mut file = mondview_files::read_note(root, &path).unwrap_or_default();
    file.body = body.to_string();
    mondview_files::write_note(root, &path, &file)
        .map_err(|e| CommandError::invalid_input(format!("could not write the note: {e}")))
}

/// Read a note's body from disk.
///
/// The file is the answer. A missing file is reported as such rather than
/// falling back to the index, because the index is a record of what the file
/// used to say and showing that as the note would be a quiet lie.
pub async fn read_body(
    engine: &Engine,
    keys: &KeyHolder,
    root: &Path,
    account_id: &str,
    note_id: &str,
) -> Result<DecryptedSnapshot, CommandError> {
    require_unlocked(keys)?;
    let path = note_path_for(engine, account_id, note_id).await?;
    let snapshot = engine
        .get_head_snapshot(account_id, note_id)
        .await?
        .ok_or_else(|| CommandError::not_found("note has no snapshot"))?;

    let file = mondview_files::read_note(root, &path)
        .map_err(|e| CommandError::not_found(format!("note file is missing: {e}")))?;

    Ok(DecryptedSnapshot {
        note_id: note_id.to_string(),
        snapshot_id: snapshot.snapshot_id,
        op_count: snapshot.op_count,
        body: file.body,
    })
}

/// Like [`read_body`], but a note whose file does not exist yet reads back
/// empty rather than failing -- the composer creates the note before it has
/// written anything to it.
pub async fn read_composer_body(
    engine: &Engine,
    keys: &KeyHolder,
    root: &Path,
    account_id: &str,
    note_id: &str,
) -> Result<DecryptedSnapshot, CommandError> {
    require_unlocked(keys)?;
    let path = note_path_for(engine, account_id, note_id).await?;
    let snapshot = engine
        .get_head_snapshot(account_id, note_id)
        .await?
        .ok_or_else(|| CommandError::not_found("note has no snapshot"))?;

    let body = match mondview_files::read_note(root, &path) {
        Ok(file) => file.body,
        Err(_) if snapshot.op_count == 0 => String::new(),
        Err(e) => {
            return Err(CommandError::not_found(format!(
                "note file is missing: {e}"
            )))
        }
    };

    Ok(DecryptedSnapshot {
        note_id: note_id.to_string(),
        snapshot_id: snapshot.snapshot_id,
        op_count: snapshot.op_count,
        body,
    })
}

/// Create a note: write the file, then index it.
///
/// The file first, deliberately. If indexing fails the user still has their
/// note, and a rescan finds it; the other order would lose the content and keep
/// the bookkeeping.
pub async fn create_note(
    engine: &Engine,
    keys: &KeyHolder,
    root: &Path,
    account_id: &str,
    input: CreateNoteInput,
) -> Result<crate::commands::vault::NoteMetadata, CommandError> {
    require_unlocked(keys)?;
    let note_id = new_note_id();
    let snapshot_id = new_snapshot_id();
    let body = input.body.clone().unwrap_or_default();

    let desired = input
        .path
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .unwrap_or("Untitled");
    let path = free_note_path(root, desired);

    let frontmatter = initial_frontmatter(&input.note_type, input.frontmatter.as_ref());
    let file = NoteFile {
        frontmatter,
        body: body.clone(),
    };
    mondview_files::write_note(root, &path, &file)
        .map_err(|e| CommandError::invalid_input(format!("could not write the note: {e}")))?;

    let row = engine
        .create_note(
            account_id,
            NoteCreateInput {
                note_id: Some(note_id.clone()),
                note_type: NoteType(input.note_type),
                initial_snapshot: InitialSnapshotInput {
                    snapshot_id: Some(snapshot_id),
                    // The body as the index last saw it. Not sealed, and not
                    // the source of truth: the file is. Kept so a later change
                    // has something to be compared against. Omitted when empty,
                    // which the engine reads as a placeholder rather than as a
                    // seal that produced nothing.
                    ciphertext: Some(body).filter(|b| !b.is_empty()),
                    nonce: String::new(),
                    associated_data: String::new(),
                    op_count: 0,
                },
                initial_ops: vec![],
            },
        )
        .await?;

    let row = engine
        .patch_note_metadata(
            account_id,
            &row.note_id,
            mondview_engine::NoteMetadataPatchInput {
                path: Some(Some(path)),
                // Mirrored from the file, so the index says what the disk says.
                frontmatter: Some(serde_json::Value::Object(file.frontmatter.to_json())),
                note_type: None,
                structure: None,
            },
            None,
        )
        .await?;

    Ok(crate::commands::vault::NoteMetadata::from(&row))
}

/// Write a new body into the note's file, then record it in the index.
pub async fn patch_body(
    engine: &Engine,
    keys: &KeyHolder,
    root: &Path,
    account_id: &str,
    note_id: &str,
    input: PatchBodyInput,
) -> Result<DecryptedSnapshot, CommandError> {
    require_unlocked(keys)?;
    let path = note_path_for(engine, account_id, note_id).await?;

    // Read-modify-write, so that frontmatter mondview does not model -- a
    // nested plugin block, a comment -- survives an edit to the body.
    let mut file = mondview_files::read_note(root, &path).unwrap_or_default();
    file.body = input.body.clone();
    mondview_files::write_note(root, &path, &file)
        .map_err(|e| CommandError::invalid_input(format!("could not write the note: {e}")))?;

    let snapshot_id = new_snapshot_id();
    let row = engine
        .patch_note(
            account_id,
            note_id,
            NotePatchInput {
                snapshot: PatchSnapshotInput {
                    snapshot_id,
                    ciphertext: input.body.clone(),
                    nonce: String::new(),
                    associated_data: String::new(),
                    op_count: input.op_count,
                },
                ops: vec![],
                previous_snapshot_id: input.previous_snapshot_id,
            },
            None,
        )
        .await?;

    Ok(DecryptedSnapshot {
        note_id: note_id.to_string(),
        snapshot_id: row.snapshot_id,
        op_count: row.op_count,
        body: input.body,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use mondview_db::pool::test_pool;

    /// A vault with one account and a directory to keep notes in.
    async fn fixture() -> (Engine, KeyHolder, String, tempfile::TempDir) {
        let engine = Engine::without_sink(test_pool().await);
        let account = crate::test_support::new_account(&engine).await;
        let keys = KeyHolder::new();
        keys.adopt(zeroize::Zeroizing::new([1u8; 32]));
        (
            engine,
            keys,
            account,
            tempfile::tempdir().expect("temp dir"),
        )
    }

    fn create(note_type: &str, path: &str, body: Option<&str>) -> CreateNoteInput {
        CreateNoteInput {
            note_type: note_type.to_string(),
            body: body.map(str::to_string),
            path: Some(path.to_string()),
            frontmatter: None,
        }
    }

    /// The point of the whole rearchitecture. What ends up on disk is a
    /// markdown file at the path the user sees, readable by anything.
    #[tokio::test]
    async fn what_lands_on_disk_is_markdown_another_editor_can_read() {
        let (engine, keys, account, dir) = fixture().await;

        create_note(
            &engine,
            &keys,
            dir.path(),
            &account,
            create("capture", "inbox/a thought", Some("Body text.\n")),
        )
        .await
        .expect("create");

        let on_disk = std::fs::read_to_string(dir.path().join("inbox/a thought.md")).expect("file");
        assert_eq!(on_disk, "---\ntype: capture\n---\nBody text.\n");
    }

    #[tokio::test]
    async fn a_body_round_trips_through_the_file() {
        let (engine, keys, account, dir) = fixture().await;
        let meta = create_note(
            &engine,
            &keys,
            dir.path(),
            &account,
            create("capture", "a", Some("hello")),
        )
        .await
        .unwrap();

        let read = read_body(&engine, &keys, dir.path(), &account, &meta.note_id)
            .await
            .unwrap();

        assert_eq!(read.body, "hello");
        assert_eq!(read.note_id, meta.note_id);
    }

    #[tokio::test]
    async fn creating_a_note_returns_its_metadata_including_applied_frontmatter() {
        let (engine, keys, account, dir) = fixture().await;
        let input = CreateNoteInput {
            note_type: "decision".into(),
            body: Some("Body".into()),
            path: Some("decisions/pick".into()),
            frontmatter: Some(serde_json::json!({ "status": "accepted" })),
        };

        let meta = create_note(&engine, &keys, dir.path(), &account, input)
            .await
            .unwrap();

        assert_eq!(meta.path.as_deref(), Some("decisions/pick"));
        assert_eq!(meta.note_type, "decision");
        assert_eq!(meta.frontmatter["status"], serde_json::json!("accepted"));
        // And the same frontmatter is in the file, not only in the index.
        let on_disk = std::fs::read_to_string(dir.path().join("decisions/pick.md")).unwrap();
        assert!(on_disk.contains("status: accepted"), "{on_disk}");
    }

    #[tokio::test]
    async fn a_note_created_with_no_body_reads_back_empty() {
        let (engine, keys, account, dir) = fixture().await;
        let meta = create_note(
            &engine,
            &keys,
            dir.path(),
            &account,
            create("capture", "draft", None),
        )
        .await
        .unwrap();

        let read = read_composer_body(&engine, &keys, dir.path(), &account, &meta.note_id)
            .await
            .unwrap();

        assert_eq!(read.body, "");
    }

    #[tokio::test]
    async fn patching_replaces_the_body_on_disk_and_reads_back() {
        let (engine, keys, account, dir) = fixture().await;
        let meta = create_note(
            &engine,
            &keys,
            dir.path(),
            &account,
            create("capture", "a", Some("first")),
        )
        .await
        .unwrap();
        let head = read_body(&engine, &keys, dir.path(), &account, &meta.note_id)
            .await
            .unwrap();

        let patched = patch_body(
            &engine,
            &keys,
            dir.path(),
            &account,
            &meta.note_id,
            PatchBodyInput {
                body: "second".into(),
                previous_snapshot_id: head.snapshot_id,
                op_count: 0,
            },
        )
        .await
        .unwrap();

        assert_eq!(patched.body, "second");
        let on_disk = std::fs::read_to_string(dir.path().join("a.md")).unwrap();
        assert!(on_disk.ends_with("second"), "{on_disk}");
        assert_eq!(
            read_body(&engine, &keys, dir.path(), &account, &meta.note_id)
                .await
                .unwrap()
                .body,
            "second"
        );
    }

    /// Editing a body must not cost the user frontmatter mondview does not
    /// model. A vault is full of keys another tool put there.
    #[tokio::test]
    async fn patching_a_body_keeps_frontmatter_mondview_does_not_understand() {
        let (engine, keys, account, dir) = fixture().await;
        let meta = create_note(
            &engine,
            &keys,
            dir.path(),
            &account,
            create("capture", "a", Some("first")),
        )
        .await
        .unwrap();
        // Something another tool wrote, that this app has no model for.
        let path = dir.path().join("a.md");
        std::fs::write(
            &path,
            "---\ntype: capture\nplugin:\n  nested: 1\n# a comment\n---\nfirst",
        )
        .unwrap();
        let head = read_body(&engine, &keys, dir.path(), &account, &meta.note_id)
            .await
            .unwrap();

        patch_body(
            &engine,
            &keys,
            dir.path(),
            &account,
            &meta.note_id,
            PatchBodyInput {
                body: "second".into(),
                previous_snapshot_id: head.snapshot_id,
                op_count: 0,
            },
        )
        .await
        .unwrap();

        let on_disk = std::fs::read_to_string(&path).unwrap();
        assert!(on_disk.contains("plugin:\n  nested: 1"), "{on_disk}");
        assert!(on_disk.contains("# a comment"), "{on_disk}");
        assert!(on_disk.ends_with("second"), "{on_disk}");
    }

    /// The vault may be a directory the user already keeps work in, so a new
    /// note must never land on top of a file that is already there.
    #[tokio::test]
    async fn a_new_note_never_overwrites_a_file_that_is_already_there() {
        let (engine, keys, account, dir) = fixture().await;
        std::fs::write(dir.path().join("a.md"), "someone else's note").unwrap();

        let meta = create_note(
            &engine,
            &keys,
            dir.path(),
            &account,
            create("capture", "a", Some("mine")),
        )
        .await
        .unwrap();

        assert_eq!(
            std::fs::read_to_string(dir.path().join("a.md")).unwrap(),
            "someone else's note"
        );
        assert_eq!(meta.path.as_deref(), Some("a 2"));
        assert!(dir.path().join("a 2.md").is_file());
    }

    /// If the file is gone, say so. The index still holds the body as it was
    /// last seen, and serving that would show the user a note they deleted.
    #[tokio::test]
    async fn a_note_whose_file_was_deleted_is_reported_not_served_from_the_index() {
        let (engine, keys, account, dir) = fixture().await;
        let meta = create_note(
            &engine,
            &keys,
            dir.path(),
            &account,
            create("capture", "a", Some("gone")),
        )
        .await
        .unwrap();
        std::fs::remove_file(dir.path().join("a.md")).unwrap();

        let err = read_body(&engine, &keys, dir.path(), &account, &meta.note_id).await;

        assert!(err.is_err(), "served a body for a file that is not there");
    }
}
