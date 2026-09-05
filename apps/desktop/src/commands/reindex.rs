//! Bringing the index up to date with the directory.
//!
//! The files are the vault; the index is a convenience built from them. So the
//! app has to cope with notes appearing on disk that it has never seen -- which
//! is exactly what happens the first time someone points it at a directory they
//! already keep notes in, and the reason that is the intended way in rather
//! than an import step.
//!
//! Add-only, deliberately. A note in the index whose file is missing is left
//! alone rather than removed: a scan that came up short because the directory
//! was not mounted, or was pointed somewhere wrong, would otherwise quietly
//! empty the vault. Noticing that a file has gone is change detection, it needs
//! to be able to tell "deleted" from "not there right now", and it is the next
//! phase's job.

use std::path::Path;

use mondview_core::{new_note_id, new_snapshot_id};
use mondview_db::NoteType;
use mondview_engine::{Engine, InitialSnapshotInput, NoteCreateInput, NoteMetadataPatchInput};
use serde::Serialize;

use crate::commands::CommandError;

/// What a reconcile did. Reported so a first run can say how many notes it
/// found rather than silently filling the explorer.
#[derive(Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReindexReport {
    /// Notes on disk that the index had never seen.
    pub added: usize,
    /// Notes already indexed, left untouched.
    pub known: usize,
}

/// The note type a file declares, defaulting to the catch-all.
fn declared_type(file: &mondview_files::NoteFile) -> String {
    file.frontmatter
        .get("type")
        .and_then(|v| v.as_str().map(str::to_string))
        .filter(|t| !t.trim().is_empty())
        .unwrap_or_else(|| "capture".to_string())
}

/// Index every note in the directory that is not indexed yet.
pub async fn reconcile(
    engine: &Engine,
    root: &Path,
    account_id: &str,
) -> Result<ReindexReport, CommandError> {
    let scanned = mondview_files::scan(root)
        .map_err(|e| CommandError::invalid_input(format!("could not read the vault: {e}")))?;

    let indexed: std::collections::HashSet<String> = engine
        .list_notes(account_id, true)
        .await?
        .into_iter()
        .filter_map(|row| row.path)
        .collect();

    let mut report = ReindexReport::default();
    for found in scanned {
        if indexed.contains(&found.note_path) {
            report.known += 1;
            continue;
        }

        let note_type = declared_type(&found.note);
        let row = engine
            .create_note(
                account_id,
                NoteCreateInput {
                    note_id: Some(new_note_id()),
                    note_type: NoteType(note_type),
                    initial_snapshot: InitialSnapshotInput {
                        snapshot_id: Some(new_snapshot_id()),
                        // What the file said when it was indexed. The file
                        // stays the source of truth; this is the record a later
                        // change gets compared against.
                        ciphertext: Some(found.note.body.clone()).filter(|b| !b.is_empty()),
                        nonce: String::new(),
                        associated_data: String::new(),
                        op_count: 0,
                    },
                    initial_ops: vec![],
                },
            )
            .await?;

        engine
            .patch_note_metadata(
                account_id,
                &row.note_id,
                NoteMetadataPatchInput {
                    path: Some(Some(found.note_path.clone())),
                    frontmatter: Some(serde_json::Value::Object(found.note.frontmatter.to_json())),
                    ..Default::default()
                },
                None,
            )
            .await?;
        report.added += 1;
    }

    Ok(report)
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

    fn put(root: &Path, rel: &str, text: &str) {
        let path = root.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    /// Point the app at a directory someone already keeps notes in and the
    /// notes are simply there. This is the adoption path, not an import.
    #[tokio::test]
    async fn notes_already_on_disk_become_the_vault() {
        let (engine, account, dir) = fixture().await;
        put(
            dir.path(),
            "Alpha.md",
            "---\ntype: project\nstatus: active\n---\nThe alpha project.\n",
        );
        put(dir.path(), "inbox/A thought.md", "just a thought\n");
        put(dir.path(), "picture.png", "not a note");

        let report = reconcile(&engine, dir.path(), &account).await.unwrap();

        assert_eq!(report, ReindexReport { added: 2, known: 0 });
        let notes = engine.list_notes(&account, false).await.unwrap();
        let mut paths: Vec<&str> = notes.iter().filter_map(|n| n.path.as_deref()).collect();
        paths.sort_unstable();
        assert_eq!(paths, ["Alpha", "inbox/A thought"]);
    }

    /// The type and frontmatter come from the file, so a typed note keeps its
    /// type instead of arriving as an untyped blob.
    #[tokio::test]
    async fn a_notes_type_and_frontmatter_come_from_its_frontmatter() {
        let (engine, account, dir) = fixture().await;
        put(
            dir.path(),
            "d.md",
            "---\ntype: decision\nstatus: accepted\n---\nBody\n",
        );

        reconcile(&engine, dir.path(), &account).await.unwrap();

        let note = &engine.list_notes(&account, false).await.unwrap()[0];
        assert_eq!(note.note_type.0, "decision");
        let fm: serde_json::Value = serde_json::from_str(&note.frontmatter).unwrap();
        assert_eq!(fm["status"], serde_json::json!("accepted"));
    }

    /// A file with no frontmatter at all is still a note.
    #[tokio::test]
    async fn a_plain_markdown_file_is_indexed_as_a_capture() {
        let (engine, account, dir) = fixture().await;
        put(dir.path(), "plain.md", "no frontmatter here\n");

        reconcile(&engine, dir.path(), &account).await.unwrap();

        assert_eq!(
            engine.list_notes(&account, false).await.unwrap()[0]
                .note_type
                .0,
            "capture"
        );
    }

    /// Running twice must not double the vault.
    #[tokio::test]
    async fn reconciling_twice_adds_nothing_the_second_time() {
        let (engine, account, dir) = fixture().await;
        put(dir.path(), "a.md", "body\n");

        reconcile(&engine, dir.path(), &account).await.unwrap();
        let second = reconcile(&engine, dir.path(), &account).await.unwrap();

        assert_eq!(second, ReindexReport { added: 0, known: 1 });
        assert_eq!(engine.list_notes(&account, false).await.unwrap().len(), 1);
    }

    /// A scan that comes up empty must not be read as "the user deleted
    /// everything". An unmounted drive and an emptied vault look identical from
    /// here, and only one of them is recoverable.
    #[tokio::test]
    async fn an_empty_directory_does_not_empty_the_index() {
        let (engine, account, dir) = fixture().await;
        put(dir.path(), "a.md", "body\n");
        reconcile(&engine, dir.path(), &account).await.unwrap();
        std::fs::remove_file(dir.path().join("a.md")).unwrap();

        let report = reconcile(&engine, dir.path(), &account).await.unwrap();

        assert_eq!(report, ReindexReport { added: 0, known: 0 });
        assert_eq!(
            engine.list_notes(&account, false).await.unwrap().len(),
            1,
            "index kept"
        );
    }
}
