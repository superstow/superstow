//! Note bodies, which live in files.
//!
//! The markdown file is the note. Everything the index holds about a body is a
//! record of what the file said last time remstow looked, kept so that a later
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

use remstow_core::{new_note_id, new_snapshot_id};
use remstow_db::NoteType;
use remstow_engine::{
    Engine, InitialSnapshotInput, NoteCreateInput, NotePatchInput, PatchSnapshotInput,
};
use remstow_files::{FileError, Frontmatter, NoteFile};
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
    /// Write regardless of what the file says now.
    ///
    /// Only ever set by a person who has been shown the conflict and chosen
    /// their own version. Never a default and never a retry: an automatic
    /// force would make the merge decorative.
    #[serde(default)]
    pub force: bool,
}

/// Where a note lives, according to the index.
///
/// A note without a path cannot exist once files are the truth: a note is a
/// file, and a file has a name. Notes created without one are given one.
pub(crate) async fn note_path_for(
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
    if !remstow_files::note_exists(root, desired) {
        return desired.to_string();
    }
    for n in 2..10_000 {
        let candidate = format!("{desired} {n}");
        if !remstow_files::note_exists(root, &candidate) {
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
/// any other, and the collision handling must not be written twice. The
/// supplied frontmatter goes on the FILE — the file is the truth, and an index
/// row carrying frontmatter the file lacks is rewritten out from under the
/// caller at the next reconcile. The file's frontmatter (as `to_json` sees it)
/// comes back, so the caller can mirror it into the index and the two agree
/// from the first moment.
pub fn write_new_note_file(
    root: &Path,
    desired: Option<&str>,
    note_type: &str,
    body: &str,
    stamp: Option<&str>,
    supplied_frontmatter: Option<&serde_json::Value>,
) -> Result<(String, serde_json::Value), CommandError> {
    let path = choose_note_path(root, desired);
    let mut file = NoteFile {
        frontmatter: initial_frontmatter(note_type, supplied_frontmatter),
        body: body.to_string(),
    };
    if let Some(note_id) = stamp {
        file.stamp_id(note_id);
    }
    remstow_files::write_note(root, &path, &file)
        .map_err(|e| CommandError::invalid_input(format!("could not write the note: {e}")))?;
    Ok((path, serde_json::Value::Object(file.frontmatter.to_json())))
}

/// Merge the given frontmatter keys over what a note's file holds, and return
/// the merged map. Keys the caller sets are updated; keys it never mentions —
/// including ones the app does not model — survive untouched, the same
/// read-modify-write principle the body write follows. (Not `apply_json`:
/// that one is replace semantics and would delete every key the rail did not
/// show.)
pub async fn apply_frontmatter_to_file(
    engine: &Engine,
    root: &Path,
    account_id: &str,
    note_id: &str,
    supplied: &serde_json::Value,
) -> Result<serde_json::Value, CommandError> {
    let path = note_path_for(engine, account_id, note_id).await?;
    let mut file = remstow_files::read_note(root, &path)
        .map_err(|e| CommandError::invalid_input(format!("could not read the note: {e}")))?;
    if let Some(map) = supplied.as_object() {
        for (key, value) in map {
            file.frontmatter.set(key, value.clone());
        }
    }
    remstow_files::write_note(root, &path, &file)
        .map_err(|e| CommandError::invalid_input(format!("could not write the note: {e}")))?;
    Ok(serde_json::Value::Object(file.frontmatter.to_json()))
}

/// Write a body into a note's file, reconciling it with whatever the file says
/// now, and return what was actually written.
///
/// The file may have moved on since the app last read it -- the user has
/// another editor open, a sync client delivered a change, a script ran. Three
/// versions exist at that point: what the index last recorded (the base), what
/// is being written (ours), and what the file says (theirs). Usually the two
/// changes are in different places and both survive. When they are not, this
/// refuses rather than picking a winner, and hands back all three so the choice
/// can be put to the person who made them.
///
/// Nothing is written in the conflict case. The file is left exactly as the
/// user last had it.
/// Write a body into the note's file with reconciliation but no base check.
///
/// Named because its callers mean something specific: an accepted proposal is
/// not based on a snapshot the caller read, so there is nothing to validate
/// against — staleness is the review flow's problem, not the write's. `force`
/// stays unreachable here; an automatic force would make the merge decorative.
pub async fn write_body_to_file(
    engine: &Engine,
    root: &Path,
    account_id: &str,
    note_id: &str,
    body: &str,
) -> Result<String, CommandError> {
    write_body_reconciled(engine, root, account_id, note_id, body, false, None).await
}

/// The body the index last recorded for a note, for callers comparing what the
/// file says against what was indexed. Empty when the note has no head yet.
pub(crate) async fn recorded_body(
    engine: &Engine,
    account_id: &str,
    note_id: &str,
) -> Result<String, CommandError> {
    Ok(engine
        .get_head_snapshot(account_id, note_id)
        .await?
        .map(|s| s.payload)
        .unwrap_or_default())
}

/// As [`write_body_to_file`], but `force` overwrites whatever the file says,
/// and `expected_base` — the snapshot id the caller's edit was made against —
/// is validated before anything touches the disk.
pub async fn write_body_reconciled(
    engine: &Engine,
    root: &Path,
    account_id: &str,
    note_id: &str,
    body: &str,
    force: bool,
    expected_base: Option<&str>,
) -> Result<String, CommandError> {
    let path = note_path_for(engine, account_id, note_id).await?;
    let head = engine.get_head_snapshot(account_id, note_id).await?;
    // What the index last recorded this note's body as, which is what both
    // changes were made against.
    let base = head.as_ref().map(|s| s.payload.clone()).unwrap_or_default();

    // Refuse a stale base BEFORE the merge, and before the file is touched:
    // writing first and failing second would leave the disk holding an edit
    // the index then refuses, diverging until a rescan papers over it.
    if !force {
        if let Some(expected) = expected_base {
            let stale = match &head {
                Some(h) => h.snapshot_id != expected,
                // No head at all cannot match a caller that edited against one.
                None => !expected.is_empty(),
            };
            if stale {
                return Err(CommandError::Conflict {
                    message: "the note changed since this edit started".to_string(),
                    details: serde_json::Value::Null,
                });
            }
        }
    }

    // Read-modify-write, so frontmatter the app does not model survives. A
    // file that has vanished under us is a conflict, not a blank page: saving
    // must not quietly resurrect what the user deleted, so the decision is
    // put to them (or `force` states it explicitly).
    let mut file = match remstow_files::read_note(root, &path) {
        Ok(file) => file,
        Err(FileError::Io { source, .. }) if source.kind() == std::io::ErrorKind::NotFound => {
            if force {
                NoteFile::default()
            } else {
                return Err(CommandError::Conflict {
                    message: format!("{path} is gone on disk; rescan to reconcile the vault"),
                    details: serde_json::Value::Null,
                });
            }
        }
        Err(e) => {
            return Err(CommandError::invalid_input(format!(
                "could not read the note: {e}"
            )))
        }
    };
    let on_disk = file.body.clone();

    let resolved = if force || on_disk == base {
        body.to_string()
    } else {
        match remstow_files::merge3(&base, body, &on_disk) {
            remstow_files::Merge::Clean(merged) => merged,
            remstow_files::Merge::Conflict { base, ours, theirs } => {
                return Err(CommandError::Conflict {
                    message: format!(
                        "{path} changed outside remstow in the same place as this edit"
                    ),
                    details: serde_json::json!({
                        "path": path,
                        "base": base,
                        "ours": ours,
                        "theirs": theirs,
                    }),
                });
            }
        }
    };

    file.body = resolved.clone();
    remstow_files::write_note(root, &path, &file)
        .map_err(|e| CommandError::invalid_input(format!("could not write the note: {e}")))?;
    Ok(resolved)
}

/// Attach a note's id to its file, so the note survives being renamed and
/// edited outside the app between one look and the next.
///
/// Called when a note first acquires something a path cannot carry: agent
/// provenance and the review history that goes with it. Notes nothing has
/// touched stay unbranded, which is most of a vault.
pub async fn stamp_note_id(
    engine: &Engine,
    root: &Path,
    account_id: &str,
    note_id: &str,
) -> Result<(), CommandError> {
    let path = note_path_for(engine, account_id, note_id).await?;
    let Ok(mut file) = remstow_files::read_note(root, &path) else {
        return Ok(()); // nothing on disk to stamp; a rescan will notice
    };
    if file.stamped_id().as_deref() == Some(note_id) {
        return Ok(());
    }
    file.stamp_id(note_id);
    remstow_files::write_note(root, &path, &file)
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

    let file = remstow_files::read_note(root, &path)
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

    let body = match remstow_files::read_note(root, &path) {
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

    let path = choose_note_path(root, input.path.as_deref());

    let frontmatter = initial_frontmatter(&input.note_type, input.frontmatter.as_ref());
    let file = NoteFile {
        frontmatter,
        body: body.clone(),
    };
    remstow_files::write_note(root, &path, &file)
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
                    payload: Some(body).filter(|b| !b.is_empty()),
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
            remstow_engine::NoteMetadataPatchInput {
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

/// Where a new note lands: the caller's path trimmed, or "Untitled", with a
/// numeric suffix when something already occupies the name. One copy, because
/// a composer-created note and an accepted proposal must collide the same way.
fn choose_note_path(root: &Path, desired: Option<&str>) -> String {
    let desired = desired
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .unwrap_or("Untitled");
    free_note_path(root, desired)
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
    let written = write_body_reconciled(
        engine,
        root,
        account_id,
        note_id,
        &input.body,
        input.force,
        Some(&input.previous_snapshot_id),
    )
    .await?;

    let snapshot_id = new_snapshot_id();
    let row = engine
        .patch_note(
            account_id,
            note_id,
            NotePatchInput {
                snapshot: PatchSnapshotInput {
                    snapshot_id,
                    // What is on disk now, which after a merge is not
                    // necessarily what the caller sent.
                    payload: written.clone(),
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
        body: written,
    })
}

/// Open the OS file manager at a note or folder.
///
/// Notes are files on the user's disk, so "show me this in my file manager" is
/// a reasonable thing to ask of a notes app. The path is resolved through the
/// same guard every other file operation uses, so a crafted path cannot point
/// the file manager outside the vault: `note_file_path` refuses any component
/// that is not a plain name, which rules out `..` and absolute paths.
///
/// A note reveals its containing folder rather than the file, because that is
/// what every file manager can do portably; selecting the file itself needs a
/// different invocation per manager and fails silently on the ones that do not
/// support it.
pub fn reveal_in_file_manager(
    root: &Path,
    note_path: Option<&str>,
    is_folder: bool,
) -> Result<(), CommandError> {
    let target = match note_path {
        // The vault root itself.
        None => root.to_path_buf(),
        Some(path) => {
            if is_folder {
                // A folder path is a directory under the root. Validate it the
                // same way a note path is, by borrowing the note guard and
                // discarding the extension it appends.
                let as_note = remstow_files::note_file_path(root, path)
                    .map_err(|e| CommandError::invalid_input(format!("bad folder path: {e}")))?;
                as_note.with_extension("")
            } else {
                let file = remstow_files::note_file_path(root, path)
                    .map_err(|e| CommandError::invalid_input(format!("bad note path: {e}")))?;
                file.parent().unwrap_or(root).to_path_buf()
            }
        }
    };
    if !target.exists() {
        return Err(CommandError::not_found("that folder is not on disk"));
    }
    open_in_file_manager(&target)
}

#[cfg(target_os = "linux")]
fn open_in_file_manager(target: &Path) -> Result<(), CommandError> {
    std::process::Command::new("xdg-open")
        .arg(target)
        .spawn()
        .map(|_| ())
        .map_err(|e| CommandError::internal(format!("could not open the file manager: {e}")))
}

#[cfg(target_os = "macos")]
fn open_in_file_manager(target: &Path) -> Result<(), CommandError> {
    std::process::Command::new("open")
        .arg(target)
        .spawn()
        .map(|_| ())
        .map_err(|e| CommandError::internal(format!("could not open the file manager: {e}")))
}

#[cfg(target_os = "windows")]
fn open_in_file_manager(target: &Path) -> Result<(), CommandError> {
    std::process::Command::new("explorer")
        .arg(target)
        .spawn()
        .map(|_| ())
        .map_err(|e| CommandError::internal(format!("could not open the file manager: {e}")))
}

#[cfg(test)]
mod tests {

    /// Reveal takes a path and spawns a process with it, so the guard matters
    /// more here than anywhere else in this module.
    #[test]
    fn reveal_refuses_a_path_that_climbs_out_of_the_vault() {
        let dir = tempfile::tempdir().unwrap();
        for bad in ["../outside", "../../etc", "/etc"] {
            let err = reveal_in_file_manager(dir.path(), Some(bad), true).unwrap_err();
            // Refused before anything is spawned. Either verdict is a refusal:
            // the guard rejects the shape, or the resolved path is not there.
            assert!(
                matches!(
                    err,
                    CommandError::InvalidInput { .. } | CommandError::NotFound { .. }
                ),
                "{bad} must be refused, got {err:?}"
            );
        }
    }

    #[test]
    fn reveal_refuses_a_folder_that_is_not_on_disk() {
        let dir = tempfile::tempdir().unwrap();
        let err = reveal_in_file_manager(dir.path(), Some("nope"), true).unwrap_err();
        assert!(matches!(err, CommandError::NotFound { .. }), "got {err:?}");
    }
    use super::*;
    use remstow_db::pool::test_pool;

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
                force: false,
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

    /// Editing a body must not cost the user frontmatter remstow does not
    /// model. A vault is full of keys another tool put there.
    #[tokio::test]
    async fn patching_a_body_keeps_frontmatter_remstow_does_not_understand() {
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
                force: false,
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

    /// The case the merge exists for: the note changed in another editor while
    /// this one was being edited here, in a different place. Both survive, and
    /// nobody is asked to choose.
    #[tokio::test]
    async fn an_edit_here_and_an_edit_elsewhere_both_survive() {
        let (engine, keys, account, dir) = fixture().await;
        let meta = create_note(
            &engine,
            &keys,
            dir.path(),
            &account,
            create(
                "capture",
                "a",
                Some("# Title\n\nfirst\n\n## Later\n\nsecond\n"),
            ),
        )
        .await
        .unwrap();
        let head = read_body(&engine, &keys, dir.path(), &account, &meta.note_id)
            .await
            .unwrap();

        // Somebody else edits the end of the note.
        std::fs::write(
            dir.path().join("a.md"),
            "---\ntype: capture\n---\n# Title\n\nfirst\n\n## Later\n\nsecond, edited elsewhere\n",
        )
        .unwrap();

        // Meanwhile this app writes a change to the beginning.
        let patched = patch_body(
            &engine,
            &keys,
            dir.path(),
            &account,
            &meta.note_id,
            PatchBodyInput {
                body: "# Title\n\nfirst, edited here\n\n## Later\n\nsecond\n".into(),
                previous_snapshot_id: head.snapshot_id,
                op_count: 0,
                force: false,
            },
        )
        .await
        .expect("should merge, not conflict");

        assert!(
            patched.body.contains("first, edited here"),
            "{}",
            patched.body
        );
        assert!(
            patched.body.contains("second, edited elsewhere"),
            "the other editor's change was lost: {}",
            patched.body
        );
        // And the file says the same thing as the app.
        let on_disk = std::fs::read_to_string(dir.path().join("a.md")).unwrap();
        assert!(on_disk.contains("first, edited here"), "{on_disk}");
        assert!(on_disk.contains("second, edited elsewhere"), "{on_disk}");
    }

    /// When the two changes are to the same place, refuse. Picking a winner
    /// silently destroys somebody's work, and the app cannot know whose.
    #[tokio::test]
    async fn two_edits_to_the_same_place_are_refused_and_the_file_is_left_alone() {
        let (engine, keys, account, dir) = fixture().await;
        let meta = create_note(
            &engine,
            &keys,
            dir.path(),
            &account,
            create("capture", "a", Some("one line\n")),
        )
        .await
        .unwrap();
        let head = read_body(&engine, &keys, dir.path(), &account, &meta.note_id)
            .await
            .unwrap();
        std::fs::write(dir.path().join("a.md"), "---\ntype: capture\n---\ntheirs\n").unwrap();

        let err = patch_body(
            &engine,
            &keys,
            dir.path(),
            &account,
            &meta.note_id,
            PatchBodyInput {
                body: "ours\n".into(),
                previous_snapshot_id: head.snapshot_id,
                op_count: 0,
                force: false,
            },
        )
        .await
        .expect_err("expected a conflict");

        match err {
            CommandError::Conflict { details, .. } => {
                assert_eq!(details["ours"], serde_json::json!("ours\n"));
                assert_eq!(details["theirs"], serde_json::json!("theirs\n"));
                assert_eq!(details["base"], serde_json::json!("one line\n"));
            }
            other => panic!("expected Conflict, got {other:?}"),
        }

        // Nothing was written: the user's file is exactly as they left it.
        assert_eq!(
            std::fs::read_to_string(dir.path().join("a.md")).unwrap(),
            "---\ntype: capture\n---\ntheirs\n"
        );
    }

    /// A conflict must never reach the file as markers, which would corrupt the
    /// note for every other editor that opens it.
    #[tokio::test]
    async fn a_conflict_never_writes_markers_into_the_note() {
        let (engine, keys, account, dir) = fixture().await;
        let meta = create_note(
            &engine,
            &keys,
            dir.path(),
            &account,
            create("capture", "a", Some("base\n")),
        )
        .await
        .unwrap();
        let head = read_body(&engine, &keys, dir.path(), &account, &meta.note_id)
            .await
            .unwrap();
        std::fs::write(dir.path().join("a.md"), "---\ntype: capture\n---\ntheirs\n").unwrap();

        let _ = patch_body(
            &engine,
            &keys,
            dir.path(),
            &account,
            &meta.note_id,
            PatchBodyInput {
                body: "ours\n".into(),
                previous_snapshot_id: head.snapshot_id,
                op_count: 0,
                force: false,
            },
        )
        .await;

        let on_disk = std::fs::read_to_string(dir.path().join("a.md")).unwrap();
        for marker in ["<<<<", "====", ">>>>"] {
            assert!(!on_disk.contains(marker), "{on_disk}");
        }
    }

    /// A person who has been shown the conflict and chosen their own version
    /// gets it, and nothing else does. The force is theirs to give.
    #[tokio::test]
    async fn a_forced_write_takes_the_callers_version() {
        let (engine, keys, account, dir) = fixture().await;
        let meta = create_note(
            &engine,
            &keys,
            dir.path(),
            &account,
            create("capture", "a", Some("base\n")),
        )
        .await
        .unwrap();
        let head = read_body(&engine, &keys, dir.path(), &account, &meta.note_id)
            .await
            .unwrap();
        std::fs::write(dir.path().join("a.md"), "---\ntype: capture\n---\ntheirs\n").unwrap();

        let patched = patch_body(
            &engine,
            &keys,
            dir.path(),
            &account,
            &meta.note_id,
            PatchBodyInput {
                body: "ours\n".into(),
                previous_snapshot_id: head.snapshot_id,
                op_count: 0,
                force: true,
            },
        )
        .await
        .expect("a forced write should not conflict");

        assert_eq!(patched.body, "ours\n");
        assert!(std::fs::read_to_string(dir.path().join("a.md"))
            .unwrap()
            .ends_with("ours\n"));
    }
}
