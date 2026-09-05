//! The vault on a real filesystem.
//!
//! An integration test rather than a unit one, because Cargo gives an
//! integration test its own scratch directory. Building a name under the shared
//! temp directory instead would be a predictable path in a place other users
//! can write to, which is a real problem and not just a lint.

use mondview_files::*;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};

static COUNTER: AtomicU32 = AtomicU32::new(0);

/// A scratch vault under the test target directory.
fn scratch() -> PathBuf {
    // Both parts are needed. Under `cargo test` every test shares one process
    // and the counter separates them; under `nextest` each test gets its own
    // process, the counter restarts at zero in each, and only the pid does.
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("vault-{pid}-{n}"));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("scratch dir");
    dir
}

fn note(body: &str) -> NoteFile {
    NoteFile {
        frontmatter: Frontmatter::default(),
        body: body.to_string(),
    }
}

#[test]
fn a_note_written_is_a_note_read_back() {
    let root = scratch();
    let mut file = note("Body text\n");
    file.frontmatter.set("type", serde_json::json!("capture"));
    write_note(&root, "docs/deep/alpha", &file).unwrap();

    assert!(
        root.join("docs/deep/alpha.md").is_file(),
        "written where a human would look"
    );
    assert_eq!(read_note(&root, "docs/deep/alpha").unwrap(), file);
}

/// The note path is what the app addresses; the `.md` belongs to the disk.
#[test]
fn note_paths_map_to_files_and_back() {
    let root = Path::new("/vault");
    assert_eq!(
        note_file_path(root, "a/b").unwrap(),
        Path::new("/vault/a/b.md")
    );
    assert_eq!(
        note_path_of(root, Path::new("/vault/a/b.md")).as_deref(),
        Some("a/b")
    );
    assert_eq!(note_path_of(root, Path::new("/vault/a/b.png")), None);
    assert_eq!(note_path_of(root, Path::new("/elsewhere/a.md")), None);
}

/// A note path arrives from frontmatter, an import, or an agent. None of
/// those are trusted to stay inside the vault.
/// Found by running the fidelity check against a real vault: note names
/// contain dots, and replacing the extension turned `v1.2 release` into
/// `v1`, so the file written and the file looked for were different files.
#[test]
fn a_dot_in_a_note_name_is_part_of_the_name() {
    let root = Path::new("/vault");
    assert_eq!(
        note_file_path(root, "notes/v1.2 release").unwrap(),
        Path::new("/vault/notes/v1.2 release.md")
    );
    assert_eq!(
        note_path_of(root, Path::new("/vault/notes/v1.2 release.md")).as_deref(),
        Some("notes/v1.2 release")
    );
}

#[test]
fn a_path_that_would_escape_the_vault_is_refused() {
    let root = Path::new("/vault");
    for bad in ["../outside", "a/../../etc/passwd", "/absolute", "", "   "] {
        assert!(note_file_path(root, bad).is_err(), "accepted {bad:?}");
    }
}

#[test]
fn deleting_a_note_moves_it_to_the_trash_rather_than_unlinking_it() {
    let root = scratch();
    write_note(&root, "a", &note("keep me\n")).unwrap();

    let moved = trash_note(&root, "a").unwrap();

    assert!(!root.join("a.md").exists(), "gone from the vault");
    assert!(moved.is_file(), "and still on disk");
    assert!(moved.starts_with(root.join(SIDECAR_DIR).join(TRASH_DIR)));
    assert_eq!(std::fs::read_to_string(&moved).unwrap(), "keep me\n");
}

/// The vault may be a directory the user already lives in. A scan reports
/// notes and ignores everything else, rather than treating an unfamiliar
/// file as a problem.
#[test]
fn a_scan_sees_notes_and_nothing_else() {
    let root = scratch();
    write_note(&root, "top", &note("A\n")).unwrap();
    write_note(&root, "folder/inner", &note("B\n")).unwrap();
    std::fs::write(root.join("picture.png"), b"not markdown").unwrap();
    std::fs::write(root.join("README.txt"), b"not markdown").unwrap();
    std::fs::create_dir_all(root.join(".othertool")).unwrap();
    std::fs::write(root.join(".othertool/config.json"), b"{}").unwrap();
    std::fs::create_dir_all(root.join(SIDECAR_DIR)).unwrap();
    std::fs::write(root.join(SIDECAR_DIR).join("index.md"), b"internal").unwrap();

    let found = scan(&root).unwrap();

    assert_eq!(
        found
            .iter()
            .map(|n| n.note_path.as_str())
            .collect::<Vec<_>>(),
        vec!["folder/inner", "top"],
        "sorted, markdown only, dot-directories skipped"
    );
}

#[test]
fn a_scan_of_an_empty_or_missing_directory_is_empty_not_an_error() {
    let root = scratch();
    assert!(scan(&root).unwrap().is_empty());
    assert!(scan(&root.join("nope")).unwrap().is_empty());
}

/// A crash mid-write must not be able to leave a truncated note behind, so
/// the temporary file must not be where the note lives.
#[test]
fn writing_leaves_no_temporary_file_behind() {
    let root = scratch();
    write_note(&root, "a", &note("x\n")).unwrap();
    let stray: Vec<_> = std::fs::read_dir(&root)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| n.contains("tmp"))
        .collect();
    assert!(stray.is_empty(), "left {stray:?}");
}

#[test]
#[ignore = "needs a real vault; set MONDVIEW_FIDELITY_VAULT"]
fn every_note_in_a_real_vault_round_trips_unchanged() {
    let Ok(root) = std::env::var("MONDVIEW_FIDELITY_VAULT") else {
        panic!("set MONDVIEW_FIDELITY_VAULT to a vault directory");
    };
    let root = PathBuf::from(root);
    let notes = scan(&root).expect("scan");
    assert!(!notes.is_empty(), "no notes found under {}", root.display());

    let mut differed = Vec::new();
    for scanned in &notes {
        let path = note_file_path(&root, &scanned.note_path).unwrap();
        let original = std::fs::read_to_string(&path).unwrap();
        // The reader normalises CRLF; compare against that baseline so the
        // test measures the parser, not the line endings.
        let baseline = original.replace("\r\n", "\n");
        let baseline = baseline.strip_prefix('\u{feff}').unwrap_or(&baseline);
        if scanned.note.render() != baseline {
            differed.push(scanned.note_path.clone());
        }
    }
    assert!(
        differed.is_empty(),
        "{} of {} notes did not round trip: {:?}",
        differed.len(),
        notes.len(),
        &differed[..differed.len().min(20)]
    );
    eprintln!("{} notes round-tripped unchanged", notes.len());
}

#[test]
fn renaming_a_note_moves_the_file_and_creates_missing_folders() {
    let root = scratch();
    write_note(&root, "a", &note("body\n")).unwrap();

    rename_note(&root, "a", "folder/b").unwrap();

    assert!(!root.join("a.md").exists());
    assert_eq!(
        std::fs::read_to_string(root.join("folder/b.md")).unwrap(),
        "body\n"
    );
}

/// Renaming onto an occupied name would destroy whatever was there, which in a
/// directory the user keeps their own work in is unacceptable.
#[test]
fn renaming_onto_an_existing_file_is_refused() {
    let root = scratch();
    write_note(&root, "a", &note("mine\n")).unwrap();
    write_note(&root, "b", &note("theirs\n")).unwrap();

    assert!(rename_note(&root, "a", "b").is_err());
    assert_eq!(
        std::fs::read_to_string(root.join("b.md")).unwrap(),
        "theirs\n"
    );
    assert!(root.join("a.md").is_file(), "the source is left alone too");
}

/// A note is not branded just for existing: an untouched vault stays free of
/// machine noise in its frontmatter.
#[test]
fn a_plain_note_carries_no_id() {
    assert_eq!(
        NoteFile::parse("---\ntype: capture\n---\nbody\n").stamped_id(),
        None
    );
    assert_eq!(NoteFile::parse("no frontmatter\n").stamped_id(), None);
}

#[test]
fn a_stamped_id_survives_the_round_trip() {
    let mut file = NoteFile::parse("---\ntype: capture\n---\nbody\n");
    file.stamp_id("note_ABC");

    let again = NoteFile::parse(&file.render());

    assert_eq!(again.stamped_id().as_deref(), Some("note_ABC"));
    // And stamping touched nothing else.
    assert!(again.render().contains("type: capture"));
    assert_eq!(again.body, "body\n");
}

/// Stamping twice must not accumulate keys.
#[test]
fn stamping_again_replaces_rather_than_appends() {
    let mut file = NoteFile::parse("---\ntype: capture\n---\nbody\n");
    file.stamp_id("note_ONE");
    file.stamp_id("note_TWO");

    let rendered = file.render();

    assert_eq!(rendered.matches("mondview-id").count(), 1, "{rendered}");
    assert_eq!(
        NoteFile::parse(&rendered).stamped_id().as_deref(),
        Some("note_TWO")
    );
}
