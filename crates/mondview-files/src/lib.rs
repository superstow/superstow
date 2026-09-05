#![forbid(unsafe_code)]

//! The vault as a directory of markdown files.
//!
//! The files are the notes. Everything else mondview keeps -- the index, the
//! op log, drafts -- is either derived from them or sits beside them in
//! `.mondview/`, and none of it is needed to read your notes in another editor.
//!
//! Two rules run through this module, and both exist because the vault may be
//! a directory the user already keeps their life in:
//!
//!   1. Never touch a file mondview was not asked to write. Scanning ignores
//!      everything that is not markdown; nothing is reformatted on read.
//!   2. Never delete. Removing a note moves it into `.mondview/trash/`, so a
//!      mistake is a move away from being undone rather than a restore from
//!      backup.

pub mod frontmatter;
pub mod merge;

use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub use frontmatter::{join_document, split_document, Frontmatter};
pub use merge::{merge3, Merge};

/// The sidecar. A dot-directory so it sorts and ignores like every other
/// tool's folder in a vault people already keep other tools' folders in.
pub const SIDECAR_DIR: &str = ".mondview";
pub const TRASH_DIR: &str = "trash";
pub const NOTE_EXTENSION: &str = "md";

/// The frontmatter key carrying a note's stable id.
///
/// Namespaced rather than a bare `id`, which several tools already use for
/// their own purposes and would collide with.
///
/// Notes do not get one by default. A path is identity enough while a note is
/// only ever a file: rename it and it is still the same note, because nothing
/// else was attached to it. An id is stamped at the moment something IS
/// attached -- agent provenance, an accepted proposal, history a path cannot
/// carry -- because from then on losing the connection between file and note
/// loses something real. Branding every file on the way in would put machine
/// noise in a thousand notes to protect the handful that need it.
pub const ID_KEY: &str = "mondview-id";

#[derive(Debug, thiserror::Error)]
pub enum FileError {
    #[error("io error at {path}: {source}")]
    Io {
        path: String,
        #[source]
        source: std::io::Error,
    },
    #[error("path escapes the vault: {0}")]
    Escapes(String),
    #[error("not a file mondview manages: {0}")]
    NotANote(String),
}

pub type FileResult<T> = Result<T, FileError>;

fn io(path: &Path) -> impl FnOnce(std::io::Error) -> FileError + '_ {
    move |source| FileError::Io {
        path: path.display().to_string(),
        source,
    }
}

/// A note as it exists on disk.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct NoteFile {
    pub frontmatter: Frontmatter,
    pub body: String,
}

impl NoteFile {
    pub fn parse(text: &str) -> Self {
        let (frontmatter, body) = split_document(text);
        Self { frontmatter, body }
    }

    pub fn render(&self) -> String {
        join_document(&self.frontmatter, &self.body)
    }
}

/// A note found by a scan, addressed the way the app addresses notes: a
/// slash-separated path with no `.md` on the end.
#[derive(Debug, Clone, PartialEq)]
pub struct ScannedNote {
    pub note_path: String,
    pub note: NoteFile,
}

/// `docs/alpha` -> `<root>/docs/alpha.md`, refusing anything that would land
/// outside the vault. The check is on the components, not on the rendered
/// string, so `a/../../etc` is rejected before it ever reaches the filesystem.
pub fn note_file_path(root: &Path, note_path: &str) -> FileResult<PathBuf> {
    let relative = Path::new(note_path);
    for component in relative.components() {
        match component {
            Component::Normal(_) => {}
            _ => return Err(FileError::Escapes(note_path.to_string())),
        }
    }
    if note_path.trim().is_empty() {
        return Err(FileError::Escapes(note_path.to_string()));
    }
    // Appended, not `set_extension`, which REPLACES whatever follows the last
    // dot: a real vault turned up a note called `v1.2 release`, and setting the
    // extension made that `v1.md`. Note names contain dots.
    Ok(root.join(format!("{note_path}.{NOTE_EXTENSION}")))
}

/// The inverse: a path under the vault root becomes the note path, or `None`
/// if it is not a note mondview would manage.
pub fn note_path_of(root: &Path, file: &Path) -> Option<String> {
    let relative = file.strip_prefix(root).ok()?;
    if relative.extension().and_then(|e| e.to_str()) != Some(NOTE_EXTENSION) {
        return None;
    }
    let mut parts: Vec<String> = Vec::new();
    for component in relative.components() {
        let Component::Normal(part) = component else {
            return None;
        };
        parts.push(part.to_str()?.to_string());
    }
    let last = parts.pop()?;
    let stem = last.strip_suffix(".md")?;
    if stem.is_empty() {
        return None;
    }
    parts.push(stem.to_string());
    Some(parts.join("/"))
}

impl NoteFile {
    /// The stable id this file carries, if it has been stamped with one.
    pub fn stamped_id(&self) -> Option<String> {
        self.frontmatter
            .get(ID_KEY)
            .and_then(|v| v.as_str().map(str::to_string))
            .filter(|id| !id.trim().is_empty())
    }

    /// Attach a stable id, so the note survives being renamed and edited
    /// between one look and the next.
    pub fn stamp_id(&mut self, note_id: &str) {
        self.frontmatter
            .set(ID_KEY, serde_json::Value::String(note_id.to_string()));
    }
}

pub fn read_note(root: &Path, note_path: &str) -> FileResult<NoteFile> {
    let path = note_file_path(root, note_path)?;
    let text = std::fs::read_to_string(&path).map_err(io(&path))?;
    Ok(NoteFile::parse(&text))
}

/// Write a note, creating parent folders. The write goes to a temporary file in
/// the same directory and is renamed into place, so a crash mid-write leaves
/// the previous note intact rather than a half-written one.
pub fn write_note(root: &Path, note_path: &str, note: &NoteFile) -> FileResult<()> {
    let path = note_file_path(root, note_path)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(io(parent))?;
    }
    // Same reason as above: derived by appending, so a dotted note name cannot
    // send the temporary file somewhere unexpected.
    let temp = path.with_file_name(format!(
        "{}.tmp",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("note.md")
    ));
    std::fs::write(&temp, note.render()).map_err(io(&temp))?;
    std::fs::rename(&temp, &path).map_err(io(&path))?;
    Ok(())
}

pub fn note_exists(root: &Path, note_path: &str) -> bool {
    note_file_path(root, note_path)
        .map(|p| p.is_file())
        .unwrap_or(false)
}

/// Move a note to a new path, refusing to land on a file that already exists.
///
/// Renaming a note in the app is renaming a file on the user's disk, so it
/// takes the same care a file manager would: it never silently replaces
/// something already there.
pub fn rename_note(root: &Path, from: &str, to: &str) -> FileResult<()> {
    let source = note_file_path(root, from)?;
    let target = note_file_path(root, to)?;
    if source == target {
        return Ok(());
    }
    if !source.is_file() {
        return Err(FileError::NotANote(from.to_string()));
    }
    if target.exists() {
        return Err(FileError::NotANote(format!("{to} already exists")));
    }
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(io(parent))?;
    }
    std::fs::rename(&source, &target).map_err(io(&target))?;
    Ok(())
}

/// Move a note into the sidecar trash. Returns where it went.
///
/// Deliberately a move. A note that turns out to have mattered is recoverable
/// with a file manager and no knowledge of mondview at all.
pub fn trash_note(root: &Path, note_path: &str) -> FileResult<PathBuf> {
    let from = note_file_path(root, note_path)?;
    if !from.is_file() {
        return Err(FileError::NotANote(note_path.to_string()));
    }
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let mut to = root
        .join(SIDECAR_DIR)
        .join(TRASH_DIR)
        .join(stamp.to_string());
    to.push(format!("{note_path}.{NOTE_EXTENSION}"));
    if let Some(parent) = to.parent() {
        std::fs::create_dir_all(parent).map_err(io(parent))?;
    }
    std::fs::rename(&from, &to).map_err(io(&to))?;
    Ok(to)
}

/// Every markdown note in the vault.
///
/// Dot-directories are skipped whole: the sidecar, version control, and
/// whatever else keeps a folder beside the notes. Files that are not markdown are
/// ignored rather than reported -- images and PDFs belong to the user, not to
/// mondview, and a vault is not malformed for containing them.
pub fn scan(root: &Path) -> FileResult<Vec<ScannedNote>> {
    let mut found = Vec::new();
    scan_into(root, root, &mut found)?;
    found.sort_by(|a, b| a.note_path.cmp(&b.note_path));
    Ok(found)
}

fn scan_into(root: &Path, dir: &Path, out: &mut Vec<ScannedNote>) -> FileResult<()> {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        // A directory that vanished or cannot be read mid-scan is not a reason
        // to fail the whole vault.
        Err(_) => return Ok(()),
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with('.') {
            continue;
        }
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_dir() {
            scan_into(root, &path, out)?;
        } else if kind.is_file() {
            let Some(note_path) = note_path_of(root, &path) else {
                continue;
            };
            let Ok(text) = std::fs::read_to_string(&path) else {
                continue;
            };
            out.push(ScannedNote {
                note_path,
                note: NoteFile::parse(&text),
            });
        }
    }
    Ok(())
}
