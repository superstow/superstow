//! Bringing the index up to date with the directory.
//!
//! The files are the vault; the index is a convenience built from them. So the
//! app has to cope with notes appearing on disk that it has never seen -- which
//! is exactly what happens the first time someone points it at a directory they
//! already keep notes in, and the reason that is the intended way in rather
//! than an import step.
//!
//! Four things can have happened to a note since the last look: it appeared,
//! it changed, it moved, or it went away. All four are handled here, and the
//! last one carefully.
//!
//! A file that is simply missing is ambiguous. Deleted, or on a drive that did
//! not mount, or in a folder a sync client has not finished writing? The three
//! are indistinguishable from here and only one is recoverable, so a scan that
//! finds an implausible number of notes gone removes none of them and says so.
//!
//! A change made outside the app is recorded as an op like any other, marked as
//! having come from outside. The history stays complete across edits made in
//! other editors, which is the point: the review loop is worth nothing if it
//! only knows about changes this app made itself.

use std::path::Path;

use mondview_core::{new_note_id, new_snapshot_id};
use mondview_db::NoteType;
use mondview_engine::{
    Engine, InitialSnapshotInput, NoteCreateInput, NoteMetadataPatchInput, NotePatchInput, OpInput,
    PatchSnapshotInput,
};
use serde::Serialize;

use crate::commands::CommandError;

/// What a reconcile did. Reported so a first run can say how many notes it
/// found rather than silently filling the explorer.
#[derive(Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReindexReport {
    /// Notes on disk that the index had never seen.
    pub added: usize,
    /// Notes whose file differs from what the index last recorded.
    pub changed: usize,
    /// Notes whose file moved, matched by content so the history follows it.
    pub moved: usize,
    /// Notes whose file is gone, and which were tombstoned for it.
    pub removed: usize,
    /// Notes already indexed and unchanged.
    pub known: usize,
    /// Notes the run could not bring into the index -- a frontmatter value
    /// the engine refuses, a file that changed hands mid-scan. One note
    /// failing must not stop the other 980 from arriving, so the error is
    /// logged, counted, and the rest of the vault imports around it.
    pub skipped: usize,
    /// True when files were missing but too many to believe. Nothing was
    /// removed, and the caller should say so rather than report a clean run.
    pub removals_withheld: bool,
}

/// Below this many notes, a vault is too small for a proportion to mean
/// anything, and losing all of them at once is plausible enough to allow.
const REMOVAL_FLOOR: usize = 5;

/// What one present-in-both note needed from the index during a reconcile.
/// `Changed` carries whether the note also moved: a rename-plus-edit is one
/// move AND one change, and both counters move for it.
enum StepOutcome {
    Known,
    Changed { moved: bool },
    Moved,
    Missing,
}

/// Above this share of the vault disappearing at once, assume the directory is
/// wrong rather than that the user deleted almost everything.
const REMOVAL_SHARE: f64 = 0.5;

/// Whether this many disappearances out of this many notes is believable.
fn removals_are_plausible(missing: usize, total: usize) -> bool {
    if missing == 0 {
        return true;
    }
    if total <= REMOVAL_FLOOR {
        return true;
    }
    (missing as f64) / (total as f64) <= REMOVAL_SHARE
}

/// The note type a file declares, defaulting to the catch-all.
/// Whether a file's frontmatter differs from what the index recorded. The
/// type is part of the frontmatter (`type:` key), so it is covered by the same
/// comparison.
fn metadata_diverged(row: &mondview_db::notes::NoteRow, file: &mondview_files::NoteFile) -> bool {
    let indexed: serde_json::Value =
        serde_json::from_str(&row.frontmatter).unwrap_or(serde_json::json!({}));
    indexed != serde_json::Value::Object(file.frontmatter.to_json())
}

fn declared_type(file: &mondview_files::NoteFile) -> String {
    file.frontmatter
        .get("type")
        .and_then(|v| v.as_str().map(str::to_string))
        .filter(|t| !t.trim().is_empty())
        .unwrap_or_else(|| "capture".to_string())
}

/// The op kind recorded for a change this app did not make.
pub const EXTERNAL_OP: &str = "external_edit";

/// Index a note that is on disk but not in the index.
async fn index_new_note(
    engine: &Engine,
    account_id: &str,
    found: &mondview_files::ScannedNote,
) -> Result<(), CommandError> {
    let row = engine
        .create_note(
            account_id,
            NoteCreateInput {
                note_id: Some(new_note_id()),
                note_type: NoteType(declared_type(&found.note)),
                initial_snapshot: InitialSnapshotInput {
                    snapshot_id: Some(new_snapshot_id()),
                    // What the file said when it was indexed. The file stays
                    // the source of truth; this is the record a later change
                    // gets compared against.
                    payload: Some(found.note.body.clone()).filter(|b| !b.is_empty()),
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
    Ok(())
}

/// Record a change made outside the app: an op saying so, then the new body as
/// the index's record of the file.
///
/// The diff is knowable even though the author is not -- the previous body is
/// right there -- so the history stays complete and undo keeps working across
/// an edit made in another editor. The op is marked as external rather than
/// attributed to an agent or to the user, because guessing which would be
/// worse than admitting the app does not know.
async fn record_external_change(
    engine: &Engine,
    account_id: &str,
    note_id: &str,
    found: &mondview_files::ScannedNote,
) -> Result<(), CommandError> {
    let previous = engine
        .get_head_snapshot(account_id, note_id)
        .await?
        .map(|s| (s.snapshot_id, s.op_count))
        .unwrap_or_default();

    engine
        .patch_note(
            account_id,
            note_id,
            NotePatchInput {
                snapshot: PatchSnapshotInput {
                    snapshot_id: new_snapshot_id(),
                    payload: found.note.body.clone(),
                    nonce: String::new(),
                    associated_data: String::new(),
                    op_count: previous.1,
                },
                ops: vec![OpInput {
                    kind: EXTERNAL_OP.into(),
                    // Plaintext, like the body it records. Sealing the history
                    // of a note that sits unsealed beside it would protect
                    // nothing.
                    payload_ciphertext: found.note.body.clone(),
                    nonce: String::new(),
                    associated_data: String::new(),
                }],
                previous_snapshot_id: previous.0,
            },
            None,
        )
        .await?;
    Ok(())
}

/// Bring the index in line with the directory.
pub async fn reconcile(
    engine: &Engine,
    root: &Path,
    account_id: &str,
) -> Result<ReindexReport, CommandError> {
    let scanned = mondview_files::scan(root)
        .map_err(|e| CommandError::invalid_input(format!("could not read the vault: {e}")))?;
    let mut on_disk: std::collections::BTreeMap<String, mondview_files::ScannedNote> = scanned
        .into_iter()
        .map(|n| (n.note_path.clone(), n))
        .collect();

    // Path -> the indexed row, so a present-in-both file can be compared on
    // every field the index derives from the file, not just the body.
    let mut indexed: std::collections::BTreeMap<String, mondview_db::notes::NoteRow> =
        std::collections::BTreeMap::new();
    for row in engine.list_notes(account_id, false).await? {
        if let Some(path) = row.path.clone() {
            indexed.insert(path, row);
        }
    }

    let mut report = ReindexReport::default();

    // Files carrying a stamped id, which is the only thing that survives being
    // renamed AND edited between one look and the next. Content matching cannot
    // do it -- the content is what changed -- and a path cannot do it either.
    let mut by_stamped_id: std::collections::BTreeMap<String, String> =
        std::collections::BTreeMap::new();
    for (path, found) in &on_disk {
        if let Some(id) = found.note.stamped_id() {
            by_stamped_id.insert(id, path.clone());
        }
    }

    // Notes present in both: unchanged, or changed outside the app.
    let mut missing: Vec<(String, String)> = Vec::new();
    for (path, row) in &indexed {
        let note_id = &row.note_id;
        // The stamp wins over the path. A note that was renamed keeps its
        // identity even if its body changed in the same breath.
        let at = by_stamped_id
            .get(note_id)
            .cloned()
            .filter(|p| on_disk.contains_key(p))
            .unwrap_or_else(|| path.clone());

        // One note's failure is that note's failure: log it, count it, and
        // let the rest of the vault through. An abort here would silently
        // drop every note the scan visits after this one -- the whole import
        // hostage to a single file's frontmatter.
        let step = async {
            // A rename is applied first, then the renamed file is compared
            // like any other: a note that was both moved and edited outside
            // the app is one move AND one change, not a move that swallows
            // the edit.
            if &at != path {
                engine
                    .patch_note_metadata(
                        account_id,
                        note_id,
                        NoteMetadataPatchInput {
                            path: Some(Some(at.clone())),
                            ..Default::default()
                        },
                        None,
                    )
                    .await?;
            }
            match on_disk.remove(&at) {
                Some(found) => {
                    let moved = &at != path;
                    let body_changed =
                        crate::commands::notes::recorded_body(engine, account_id, note_id).await?
                            != found.note.body;
                    let meta_changed = metadata_diverged(row, &found.note);

                    if !moved && !body_changed && !meta_changed {
                        return Ok(StepOutcome::Known);
                    }
                    if body_changed {
                        // The body became an op marked external: the history
                        // stays complete across an edit made in another app.
                        record_external_change(engine, account_id, note_id, &found).await?;
                    }
                    if meta_changed || moved {
                        // Frontmatter and type are not op-logged -- the app's
                        // own metadata writes are not either -- but they are
                        // derived from the file, so the index follows it here
                        // rather than diverging silently.
                        engine
                            .patch_note_metadata(
                                account_id,
                                note_id,
                                NoteMetadataPatchInput {
                                    path: if moved { Some(Some(at.clone())) } else { None },
                                    frontmatter: Some(serde_json::Value::Object(
                                        found.note.frontmatter.to_json(),
                                    )),
                                    note_type: None,
                                    structure: None,
                                },
                                None,
                            )
                            .await?;
                    }
                    if body_changed || meta_changed {
                        Ok(StepOutcome::Changed { moved })
                    } else if moved {
                        Ok(StepOutcome::Moved)
                    } else {
                        Ok(StepOutcome::Known)
                    }
                }
                None => Ok(StepOutcome::Missing),
            }
        };
        let outcome: Result<StepOutcome, CommandError> = step.await;
        match outcome {
            Ok(StepOutcome::Moved) => report.moved += 1,
            Ok(StepOutcome::Known) => report.known += 1,
            Ok(StepOutcome::Changed { moved }) => {
                if moved {
                    report.moved += 1;
                }
                report.changed += 1;
            }
            Ok(StepOutcome::Missing) => missing.push((path.clone(), note_id.clone())),
            Err(e) => {
                report.skipped += 1;
                eprintln!("[mondview] {} could not be reconciled: {e:?}", path);
            }
        }
    }

    // A note that vanished from one path and appeared at another with the same
    // body was moved, most likely in a file manager. Following it keeps its
    // history attached instead of tombstoning one note and inventing another.
    let mut still_missing: Vec<(String, String)> = Vec::new();
    for (path, note_id) in missing {
        let previous = crate::commands::notes::recorded_body(engine, account_id, &note_id).await?;
        // A body match only means "this file moved" when it is unambiguous.
        // Two files with the same body, or a copy of the note, would let the
        // first match steal the history from whichever note really moved.
        let candidates: Vec<String> = on_disk
            .iter()
            .filter(|(_, found)| found.note.body == previous)
            .map(|(p, _)| p.clone())
            .collect();
        match candidates.as_slice() {
            [new_path] => {
                let new_path = new_path.clone();
                on_disk.remove(&new_path);
                match engine
                    .patch_note_metadata(
                        account_id,
                        &note_id,
                        NoteMetadataPatchInput {
                            path: Some(Some(new_path)),
                            ..Default::default()
                        },
                        None,
                    )
                    .await
                {
                    Ok(_) => report.moved += 1,
                    Err(e) => {
                        report.skipped += 1;
                        eprintln!("[mondview] {path} could not follow its move: {e:?}");
                    }
                }
            }
            _ => still_missing.push((path, note_id)),
        }
    }

    // Whatever is left on disk is new. A file the engine refuses -- a
    // frontmatter value over the bound, say -- is skipped and counted, and
    // the notes around it still arrive.
    for found in on_disk.values() {
        match index_new_note(engine, account_id, found).await {
            Ok(()) => report.added += 1,
            Err(e) => {
                report.skipped += 1;
                eprintln!("[mondview] {} could not be indexed: {e:?}", found.note_path);
            }
        }
    }

    // And whatever is left missing is gone -- unless too much of the vault is
    // missing at once to believe, in which case nothing is removed.
    let total = indexed.len();
    if removals_are_plausible(still_missing.len(), total) {
        for (_, note_id) in &still_missing {
            match engine.delete_note(account_id, note_id).await {
                Ok(_) => report.removed += 1,
                Err(e) => {
                    report.skipped += 1;
                    eprintln!("[mondview] a removed note could not be tombstoned: {e:?}");
                }
            }
        }
    } else {
        report.removals_withheld = !still_missing.is_empty();
        report.known += still_missing.len();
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
    /// One note the engine refuses must not hold the vault hostage. A real
    /// vault carried a 37,000-character frontmatter value; the value bound
    /// refused it, and the `?` aborted the reconcile at the first file that
    /// crossed the line -- silently dropping every note the scan would have
    /// visited after it. Now the note is skipped and counted, and the rest
    /// of the vault arrives.
    #[tokio::test]
    async fn a_note_the_index_refuses_does_not_abort_the_import() {
        let (engine, account, dir) = fixture().await;
        let long_value = "x".repeat(70_000);
        put(
            dir.path(),
            "a-first.md",
            &format!("---\nnext: \"{long_value}\"\n---\nrefused\n"),
        );
        put(dir.path(), "b-second.md", "imported fine\n");
        put(dir.path(), "c-third.md", "also imported\n");

        let report = reconcile(&engine, dir.path(), &account).await.unwrap();

        assert_eq!(report.added, 2, "the two good notes arrive");
        assert_eq!(report.skipped, 1, "the refusing note is counted");
        let paths: Vec<String> = engine
            .list_notes(&account, false)
            .await
            .unwrap()
            .into_iter()
            .filter_map(|n| n.path)
            .collect();
        assert!(paths.contains(&"b-second".to_string()));
        assert!(paths.contains(&"c-third".to_string()));
    }

    /// A present-in-both note whose file grew a refusing value between looks
    /// is skipped; its neighbours still reconcile.
    #[tokio::test]
    async fn a_note_whose_file_grows_a_refusing_value_is_skipped_not_fatal() {
        let (engine, account, dir) = fixture().await;
        put(dir.path(), "Alpha.md", "alpha\n");
        put(dir.path(), "Beta.md", "beta\n");
        reconcile(&engine, dir.path(), &account).await.unwrap();

        // Beta's file gains a frontmatter value over the bound; Alpha is
        // touched with an ordinary external edit.
        put(
            dir.path(),
            "Beta.md",
            &format!("---\nnext: \"{}\"\n---\nbeta\n", "y".repeat(70_000)),
        );
        put(dir.path(), "Alpha.md", "alpha, edited outside\n");

        let report = reconcile(&engine, dir.path(), &account).await.unwrap();
        assert_eq!(report.changed, 1);
        assert_eq!(report.skipped, 1);
    }

    /// Reconcile a real, human-sized vault (one with frontmatter a stranger
    /// would not write) into a throwaway engine. Set
    /// `MONDVIEW_RECONCILE_REAL_VAULT=/path/to/notes` to run; skipped when
    /// unset so the suite never depends on anything outside itself.
    #[tokio::test]
    async fn reconcile_a_real_vault() {
        let Ok(root) = std::env::var("MONDVIEW_RECONCILE_REAL_VAULT") else {
            return;
        };
        let root = std::path::PathBuf::from(root);
        if !root.is_dir() {
            return;
        }
        let (engine, account, _dir) = fixture().await;
        let report = reconcile(&engine, &root, &account).await.unwrap();
        println!("REAL VAULT REPORT: {report:?}");
        assert!(
            report.added > 100,
            "a real vault imports its notes: {report:?}"
        );
        assert_eq!(report.skipped, 0, "nothing should be refused: {report:?}");
    }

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

        assert_eq!(
            report,
            ReindexReport {
                added: 2,
                ..Default::default()
            }
        );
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

    /// An edit to frontmatter alone — a tag added in another editor — is still
    /// an external change: the index derives frontmatter from the file, so it
    /// follows it and reports the note as changed rather than silently
    /// disagreeing with the disk.
    #[tokio::test]
    async fn a_frontmatter_only_edit_made_elsewhere_is_recorded() {
        let (engine, account, dir) = fixture().await;
        put(dir.path(), "a.md", "---\ntype: capture\n---\nbody\n");
        reconcile(&engine, dir.path(), &account).await.unwrap();

        put(
            dir.path(),
            "a.md",
            "---\ntype: capture\ntags:\n  - edited-elsewhere\n---\nbody\n",
        );
        let report = reconcile(&engine, dir.path(), &account).await.unwrap();

        assert_eq!(report.changed, 1, "{report:?}");
        assert_eq!(report.known, 0, "{report:?}");
        let row = &engine.list_notes(&account, false).await.unwrap()[0];
        let fm: serde_json::Value = serde_json::from_str(&row.frontmatter).unwrap();
        assert_eq!(fm["tags"], serde_json::json!(["edited-elsewhere"]));
    }

    /// Two files with identical bodies moving at once is ambiguous: neither
    /// can be proven to be the other's rename, so neither steals the other's
    /// history — both index as new notes and the missing ones are tombstoned.
    #[tokio::test]
    async fn an_ambiguous_move_does_not_adopt_the_wrong_history() {
        let (engine, account, dir) = fixture().await;
        put(dir.path(), "a.md", "---\ntype: capture\n---\nsame body\n");
        put(dir.path(), "b.md", "---\ntype: capture\n---\nsame body\n");
        reconcile(&engine, dir.path(), &account).await.unwrap();
        let before = engine.list_notes(&account, false).await.unwrap();

        // Both notes move AND both files are replaced by fresh copies with the
        // same body — the content match alone cannot tell rename from copy.
        std::fs::remove_file(dir.path().join("a.md")).unwrap();
        std::fs::remove_file(dir.path().join("b.md")).unwrap();
        put(dir.path(), "x.md", "---\ntype: capture\n---\nsame body\n");
        put(dir.path(), "y.md", "---\ntype: capture\n---\nsame body\n");

        let report = reconcile(&engine, dir.path(), &account).await.unwrap();

        // The two old notes are gone (tombstoned) and two new notes exist;
        // no note's history jumped to a file that did not earn it.
        assert_eq!(report.moved, 0, "{report:?}");
        assert_eq!(report.added, 2, "{report:?}");
        let after = engine.list_notes(&account, false).await.unwrap();
        assert_eq!(after.len(), before.len(), "{report:?}");
        for note in &after {
            assert!(
                !before
                    .iter()
                    .any(|b| b.note_id == note.note_id && b.path != note.path),
                "a note moved without proof: {note:?}"
            );
        }
    }

    /// Running twice must not double the vault.
    #[tokio::test]
    async fn reconciling_twice_adds_nothing_the_second_time() {
        let (engine, account, dir) = fixture().await;
        put(dir.path(), "a.md", "body\n");

        reconcile(&engine, dir.path(), &account).await.unwrap();
        let second = reconcile(&engine, dir.path(), &account).await.unwrap();

        assert_eq!(
            second,
            ReindexReport {
                known: 1,
                ..Default::default()
            }
        );
        assert_eq!(engine.list_notes(&account, false).await.unwrap().len(), 1);
    }

    /// A scan that comes up empty must not be read as "the user deleted
    /// everything". An unmounted drive and an emptied vault look identical from
    /// here, and only one of them is recoverable.
    #[tokio::test]
    async fn a_vault_that_vanishes_wholesale_is_not_believed() {
        let (engine, account, dir) = fixture().await;
        for i in 0..10 {
            put(dir.path(), &format!("n{i}.md"), "body\n");
        }
        reconcile(&engine, dir.path(), &account).await.unwrap();
        for i in 0..10 {
            std::fs::remove_file(dir.path().join(format!("n{i}.md"))).unwrap();
        }

        let report = reconcile(&engine, dir.path(), &account).await.unwrap();

        assert!(report.removals_withheld, "should have refused: {report:?}");
        assert_eq!(report.removed, 0);
        assert_eq!(
            engine.list_notes(&account, false).await.unwrap().len(),
            10,
            "index kept"
        );
    }

    /// One note deleted while the rest are there is an ordinary deletion.
    #[tokio::test]
    async fn a_single_deleted_file_tombstones_its_note() {
        let (engine, account, dir) = fixture().await;
        for i in 0..10 {
            put(dir.path(), &format!("n{i}.md"), &format!("body {i}\n"));
        }
        reconcile(&engine, dir.path(), &account).await.unwrap();
        std::fs::remove_file(dir.path().join("n3.md")).unwrap();

        let report = reconcile(&engine, dir.path(), &account).await.unwrap();

        assert_eq!(report.removed, 1, "{report:?}");
        assert!(!report.removals_withheld);
        let live = engine.list_notes(&account, false).await.unwrap();
        assert_eq!(live.len(), 9);
        assert!(!live.iter().any(|n| n.path.as_deref() == Some("n3")));
    }

    /// An edit made in another editor is recorded as a change, with an op that
    /// says it came from outside, so the history has no hole in it.
    #[tokio::test]
    async fn an_edit_made_outside_the_app_is_recorded_as_an_external_op() {
        let (engine, account, dir) = fixture().await;
        put(dir.path(), "a.md", "---\ntype: capture\n---\nbefore\n");
        reconcile(&engine, dir.path(), &account).await.unwrap();
        let note_id = engine.list_notes(&account, false).await.unwrap()[0]
            .note_id
            .clone();

        put(dir.path(), "a.md", "---\ntype: capture\n---\nafter\n");
        let report = reconcile(&engine, dir.path(), &account).await.unwrap();

        assert_eq!(report.changed, 1, "{report:?}");
        let ops = engine.list_ops_since(&account, &note_id, "").await.unwrap();
        assert!(
            ops.iter().any(|o| o.kind == EXTERNAL_OP),
            "no external op recorded: {:?}",
            ops.iter().map(|o| &o.kind).collect::<Vec<_>>()
        );

        // And the index now agrees with the file, so it is not re-reported.
        let second = reconcile(&engine, dir.path(), &account).await.unwrap();
        assert_eq!(
            second.changed, 0,
            "a second pass re-reported the same change"
        );
    }

    /// Renaming a note in a file manager should move the note, not destroy one
    /// and invent another: the history belongs to the note, not to the path.
    #[tokio::test]
    async fn a_file_moved_outside_the_app_keeps_its_note_and_its_history() {
        let (engine, account, dir) = fixture().await;
        put(dir.path(), "old name.md", "distinctive body\n");
        reconcile(&engine, dir.path(), &account).await.unwrap();
        let before = engine.list_notes(&account, false).await.unwrap()[0]
            .note_id
            .clone();

        std::fs::create_dir_all(dir.path().join("folder")).unwrap();
        std::fs::rename(
            dir.path().join("old name.md"),
            dir.path().join("folder/new name.md"),
        )
        .unwrap();
        let report = reconcile(&engine, dir.path(), &account).await.unwrap();

        assert_eq!(
            report,
            ReindexReport {
                moved: 1,
                ..Default::default()
            },
            "{report:?}"
        );
        let notes = engine.list_notes(&account, false).await.unwrap();
        assert_eq!(notes.len(), 1, "a second note was invented");
        assert_eq!(notes[0].note_id, before, "the note lost its identity");
        assert_eq!(notes[0].path.as_deref(), Some("folder/new name"));
    }

    /// The gap a stamped id closes. Renaming a note in a file manager AND
    /// editing it before the app looks again defeats every other way of
    /// recognising it: the path changed, and so did the content that a
    /// content-match would have used.
    #[tokio::test]
    async fn a_stamped_note_renamed_and_edited_at_once_keeps_its_history() {
        let (engine, account, dir) = fixture().await;
        put(dir.path(), "a.md", "---\ntype: capture\n---\noriginal\n");
        reconcile(&engine, dir.path(), &account).await.unwrap();
        let note_id = engine.list_notes(&account, false).await.unwrap()[0]
            .note_id
            .clone();

        // The note acquires history worth keeping, so it is stamped.
        crate::commands::notes::stamp_note_id(&engine, dir.path(), &account, &note_id)
            .await
            .unwrap();
        reconcile(&engine, dir.path(), &account).await.unwrap();

        // Now both its name and its body change outside the app, at once.
        std::fs::remove_file(dir.path().join("a.md")).unwrap();
        put(
            dir.path(),
            "folder/b.md",
            &format!("---\ntype: capture\nmondview-id: {note_id}\n---\nrewritten\n"),
        );

        let report = reconcile(&engine, dir.path(), &account).await.unwrap();

        assert_eq!(report.moved, 1, "{report:?}");
        assert_eq!(report.changed, 1, "{report:?}");
        assert_eq!(report.added, 0, "a second note was invented: {report:?}");
        let notes = engine.list_notes(&account, false).await.unwrap();
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].note_id, note_id, "the note lost its identity");
        assert_eq!(notes[0].path.as_deref(), Some("folder/b"));
    }

    /// Without a stamp the same move is a delete and an add, which is the
    /// behaviour the stamp exists to improve on. Worth pinning so the
    /// difference between the two is visible rather than assumed.
    #[tokio::test]
    async fn an_unstamped_note_renamed_and_edited_at_once_does_not_survive() {
        let (engine, account, dir) = fixture().await;
        for i in 0..10 {
            put(dir.path(), &format!("n{i}.md"), &format!("body {i}\n"));
        }
        reconcile(&engine, dir.path(), &account).await.unwrap();

        std::fs::remove_file(dir.path().join("n3.md")).unwrap();
        put(dir.path(), "moved.md", "rewritten entirely\n");

        let report = reconcile(&engine, dir.path(), &account).await.unwrap();

        assert_eq!(report.moved, 0);
        assert_eq!(report.added, 1);
        assert_eq!(report.removed, 1);
    }
}
