//! A live watcher over the notes directory.
//!
//! Files-first made the notes the user's: other apps write to them while
//! mondview is open, and until now those writes were only noticed on unlock or
//! an explicit rescan — long enough that the explorer could show a stale world
//! next to an editor that was already up to date. This module watches the tree
//! and reconciles the index when it settles.
//!
//! Three properties shape it:
//!
//! - **Debounced.** Editors and sync tools write in bursts; every burst is one
//!   reconcile after a quiet period, not one per event.
//! - **Filtered.** Only markdown and directory events matter. Mondview's own
//!   scratch files (`.tmp` atomics) and the `.mondview` sidecar are ignored —
//!   the watcher must never react to the trash moving.
//! - **Self-neutral.** Mondview's own writes update the index a moment after
//!   the file, so a debounced reconcile that runs after the burst finds file
//!   and index already agreeing and counts everything as known. The quiet
//!   period is longer than a normal commit for exactly that reason.
//!
//! Reconcile while the vault is locked is deliberate: it touches only the
//! index, which is not key-gated, and an index that is already fresh when the
//! user unlocks is the point.

use std::path::{Path, PathBuf};
use std::sync::mpsc::Receiver;
use std::time::Duration;

use notify::{RecursiveMode, Watcher};

/// How long the tree must stay quiet before a reconcile runs.
const QUIET_PERIOD: Duration = Duration::from_millis(700);

/// A floor between reconciles, so a pathological writer (a sync client
/// dribbling changes) cannot keep the engine busy rescaning forever.
const MIN_INTERVAL: Duration = Duration::from_secs(2);

/// Spawn the watcher thread. Non-fatal on failure: a watcher that cannot start
/// (watch limits, exotic filesystems) costs the user the live updates, not the
/// vault — the unlock and manual rescan paths still reconcile.
pub fn spawn(engine: mondview_engine::Engine, vault_dir: PathBuf, notes_root: PathBuf) {
    let result = std::thread::Builder::new()
        .name("notes-watcher".into())
        .spawn(move || watch_loop(engine, vault_dir, notes_root));
    if let Err(e) = result {
        eprintln!("[mondview] the notes watcher could not start: {e}");
    }
}

fn watch_loop(engine: mondview_engine::Engine, vault_dir: PathBuf, notes_root: PathBuf) {
    let (tx, rx) = std::sync::mpsc::channel();
    let mut watcher =
        match notify::recommended_watcher(move |res: Result<notify::Event, notify::Error>| {
            if let Ok(event) = res {
                if event_wants_reconcile(&event) {
                    // The payload carries nothing the loop needs; the reconcile
                    // reads the tree itself. One signal per event is enough.
                    let _ = tx.send(());
                }
            }
        }) {
            Ok(w) => w,
            Err(e) => {
                eprintln!("[mondview] the notes watcher is unavailable: {e}");
                return;
            }
        };
    if let Err(e) = watcher.watch(&notes_root, RecursiveMode::Recursive) {
        eprintln!("[mondview] could not watch {}: {e}", notes_root.display());
        return;
    }

    let mut last_reconcile = std::time::Instant::now() - MIN_INTERVAL;
    loop {
        // Block until something changes, then let the tree go quiet.
        if rx.recv().is_err() {
            // The watcher's sender is gone: the watcher itself was dropped.
            return;
        }
        let _drained = drain_until_quiet(&rx);
        // A floor between reconciles: sleep off the remainder of the interval
        // so a dribbling writer cannot pin the engine to rescans.
        let since_last = last_reconcile.elapsed();
        if since_last < MIN_INTERVAL {
            std::thread::sleep(MIN_INTERVAL - since_last);
        }
        last_reconcile = std::time::Instant::now();
        reconcile_quietly(&engine, &vault_dir, &notes_root);
    }
}

/// After the first event, wait for the burst to finish: reset the clock on
/// every further event until the tree has stayed quiet for the whole period.
/// Returns how many events the burst carried (diagnostics only).
fn drain_until_quiet(rx: &Receiver<()>) -> usize {
    let mut drained = 0;
    while rx.recv_timeout(QUIET_PERIOD).is_ok() {
        drained += 1;
    }
    drained
}

fn reconcile_quietly(engine: &mondview_engine::Engine, vault_dir: &Path, notes_root: &Path) {
    // Re-read per reconcile: on a first run the account may not exist yet, and
    // the watcher must survive that quietly.
    let Some(account_id) = crate::identity::stored_account_id(vault_dir) else {
        return;
    };
    if let Err(e) = tauri::async_runtime::block_on(crate::commands::reindex::reconcile(
        engine,
        notes_root,
        &account_id,
    )) {
        eprintln!("[mondview] could not reconcile the notes: {e:?}");
    }
}

/// Whether an event is one the index could care about: a markdown file or a
/// directory (create/remove/rename of a folder changes many notes at once).
/// Mondview's own scratch (`.tmp` atomics) and the `.mondview` sidecar are
/// noise the watcher must ignore — the trash moving is not a vault change.
fn event_wants_reconcile(event: &notify::Event) -> bool {
    use notify::event::EventKind;
    matches!(
        event.kind,
        EventKind::Create(_) | EventKind::Modify(_) | EventKind::Remove(_)
    ) && event.paths.iter().any(|p| relevant_path(p))
}

fn relevant_path(path: &Path) -> bool {
    if path
        .components()
        .any(|c| c.as_os_str().to_string_lossy().starts_with('.'))
    {
        return false;
    }
    match path.extension() {
        Some(ext) => ext == "md",
        // No extension: a directory event.
        None => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event_with(paths: &[&str]) -> notify::Event {
        notify::Event {
            paths: paths.iter().map(PathBuf::from).collect(),
            ..notify::Event::default()
        }
    }

    #[test]
    fn markdown_and_directories_are_relevant() {
        use notify::event::{CreateKind, EventKind};
        let mut ev = event_with(&["vault/notes/a.md"]);
        ev.kind = EventKind::Create(CreateKind::File);
        assert!(event_wants_reconcile(&ev));

        let mut dir = event_with(&["vault/notes/new-folder"]);
        dir.kind = EventKind::Create(CreateKind::Folder);
        assert!(event_wants_reconcile(&dir));
    }

    #[test]
    fn sidecars_and_scratch_files_are_noise() {
        use notify::event::{CreateKind, EventKind};
        // The trash moving is not a vault change.
        let mut trash = event_with(&["vault/.mondview/trash/123/a.md"]);
        trash.kind = EventKind::Create(CreateKind::File);
        assert!(!event_wants_reconcile(&trash));

        // The atomic write's scratch file is not either.
        let mut tmp = event_with(&["vault/notes/a.md.tmp"]);
        tmp.kind = EventKind::Create(CreateKind::File);
        assert!(!event_wants_reconcile(&tmp));

        // Hidden directories (a synced editor's metadata) are not.
        let mut metadata = event_with(&["vault/.appdata/workspace.json"]);
        metadata.kind = EventKind::Create(CreateKind::File);
        assert!(!event_wants_reconcile(&metadata));
    }

    #[test]
    fn a_quiet_tree_ends_the_burst() {
        let (tx, rx) = std::sync::mpsc::channel();
        // Nothing sent: the very first recv times out after the quiet period.
        let drained = drain_until_quiet(&rx);
        assert_eq!(drained, 0);
        drop(tx);
    }

    #[test]
    fn a_burst_drains_and_then_quiets() {
        let (tx, rx) = std::sync::mpsc::channel();
        for _ in 0..5 {
            tx.send(()).unwrap();
        }
        let drained = drain_until_quiet(&rx);
        assert_eq!(drained, 5);
        drop(tx);
    }
}
