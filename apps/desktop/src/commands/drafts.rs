//! Review working copies, sealed at rest.
//!
//! A draft is what the reviewer has typed but not yet accepted. It is not vault
//! content — no note, no op, no history — so it never reaches the engine, which
//! stays ciphertext-shaped and knows nothing about drafts. It is client state
//! that happens to be sensitive, which is exactly the web client's posture: the
//! browser seals drafts into IndexedDB under the content key, and this seals
//! them into the vault directory under the same domain-separated AD.
//!
//! One file per proposal rather than a table: drafts have no relations, no
//! queries beyond "by proposal id", and no migration story worth owning. A file
//! also makes deletion unambiguous.
//!
//! The lock rules mirror the web gateway exactly, and the asymmetry is
//! deliberate: `save` on a locked vault **fails**, because degrading to an
//! unsealed write would silently defeat the lock; `load` on a locked vault
//! returns nothing, because "cannot read it right now" is not the same as "this
//! record is bad" and must not delete the user's work.

use std::path::{Path, PathBuf};

use mondview_core::{ad_for_working_copy, decrypt_envelope, encrypt_envelope};
use serde::{Deserialize, Serialize};

use crate::commands::CommandError;
use crate::keyholder::KeyHolder;

/// The reviewer's in-progress edit. Mirrors the `Draft` the frontend gateway
/// declares, so the gateway swap needs no interface change.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Draft {
    #[serde(rename = "proposalId")]
    pub proposal_id: String,
    pub body: String,
    pub frontmatter: serde_json::Value,
    pub path: Option<String>,
    #[serde(rename = "updatedAt")]
    pub updated_at: i64,
}

/// Where drafts live. Kept beside the database rather than inside it so a draft
/// never rides in a backup of vault *content*.
fn drafts_dir(vault_dir: &Path) -> PathBuf {
    vault_dir.join("drafts")
}

/// One file per proposal.
///
/// The id is validated rather than escaped: proposal ids are minted by
/// `mondview_core` as `prop_` plus base32, so anything containing a path
/// separator or `..` did not come from us and must not be turned into a path.
fn draft_path(vault_dir: &Path, proposal_id: &str) -> Result<PathBuf, CommandError> {
    let safe = !proposal_id.is_empty()
        && proposal_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    if !safe {
        return Err(CommandError::invalid_input("invalid proposal id"));
    }
    Ok(drafts_dir(vault_dir).join(format!("{proposal_id}.bin")))
}

/// Seal a draft and write it. Fails when the vault is locked.
pub fn save_draft(keys: &KeyHolder, vault_dir: &Path, draft: &Draft) -> Result<(), CommandError> {
    let path = draft_path(vault_dir, &draft.proposal_id)?;
    let plaintext = serde_json::to_vec(draft)
        .map_err(|e| CommandError::internal(format!("could not serialise the draft: {e}")))?;

    let ad = ad_for_working_copy(&draft.proposal_id);
    // `with_key` is what refuses when locked, so this is the whole lock check.
    let envelope = keys.with_key(|key| encrypt_envelope(&plaintext, key, &ad))??;

    std::fs::create_dir_all(drafts_dir(vault_dir)).map_err(|e| {
        CommandError::internal(format!("could not create the drafts directory: {e}"))
    })?;
    std::fs::write(&path, envelope)
        .map_err(|e| CommandError::internal(format!("could not write the draft: {e}")))?;
    Ok(())
}

/// Read a draft, or `None` when there is nothing usable.
///
/// A record that will not decrypt is **pruned**, not surfaced: it is a stale or
/// foreign blob, and returning an error would wedge the review queue on a
/// proposal the user can no longer open. A *locked* vault is different and
/// returns `None` without deleting anything.
pub fn load_draft(
    keys: &KeyHolder,
    vault_dir: &Path,
    proposal_id: &str,
) -> Result<Option<Draft>, CommandError> {
    let path = draft_path(vault_dir, proposal_id)?;
    let Ok(envelope) = std::fs::read_to_string(&path) else {
        return Ok(None);
    };

    // Locked: report "nothing to show", keep the record. Deleting the user's
    // work because the vault happened to be locked would be unforgivable.
    if !keys.is_unlocked() {
        return Ok(None);
    }

    let ad = ad_for_working_copy(proposal_id);
    let opened = keys.with_key(|key| decrypt_envelope(&envelope, key, &ad))?;
    let plaintext = match opened {
        Ok(bytes) => bytes,
        Err(_) => {
            let _ = std::fs::remove_file(&path);
            return Ok(None);
        }
    };

    match serde_json::from_slice::<Draft>(&plaintext) {
        Ok(draft) => Ok(Some(draft)),
        Err(_) => {
            // Decrypted but unreadable: our own format changed under it.
            let _ = std::fs::remove_file(&path);
            Ok(None)
        }
    }
}

/// Remove a draft. Deleting what is not there is success, not an error.
pub fn delete_draft(vault_dir: &Path, proposal_id: &str) -> Result<(), CommandError> {
    let path = draft_path(vault_dir, proposal_id)?;
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(CommandError::internal(format!(
            "could not delete the draft: {e}"
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SALT: &[u8] = b"0123456789abcdef";
    const T: u32 = 2;
    const M: u32 = 19456;
    const P: u32 = 1;

    fn fixture() -> (KeyHolder, tempfile::TempDir) {
        let keys = KeyHolder::new();
        keys.unlock("a passphrase", SALT, T, M, P).unwrap();
        (keys, tempfile::tempdir().expect("temp dir"))
    }

    fn draft(id: &str, body: &str) -> Draft {
        Draft {
            proposal_id: id.into(),
            body: body.into(),
            frontmatter: serde_json::json!({ "title": "wip" }),
            path: Some("inbox/note.md".into()),
            updated_at: 1_700_000_000_000,
        }
    }

    #[test]
    fn a_draft_round_trips_through_disk() {
        let (keys, dir) = fixture();
        let original = draft("prop_1", "half-written");
        save_draft(&keys, dir.path(), &original).unwrap();

        let read = load_draft(&keys, dir.path(), "prop_1").unwrap().unwrap();
        assert_eq!(read, original, "every field survives the round trip");
    }

    /// The point of sealing: the body must not be readable from the file.
    #[test]
    fn what_lands_on_disk_is_not_plaintext() {
        let (keys, dir) = fixture();
        save_draft(&keys, dir.path(), &draft("prop_1", "a secret sentence")).unwrap();

        let raw = std::fs::read(dir.path().join("drafts/prop_1.bin")).unwrap();
        let as_text = String::from_utf8_lossy(&raw);
        assert!(
            !as_text.contains("a secret sentence"),
            "body leaked to disk"
        );
        assert!(!as_text.contains("inbox/note.md"), "path leaked to disk");
    }

    /// Locking must not be silently bypassed by writing in the clear.
    #[test]
    fn a_locked_vault_refuses_to_save() {
        let (keys, dir) = fixture();
        keys.lock();

        assert!(matches!(
            save_draft(&keys, dir.path(), &draft("prop_1", "x")),
            Err(CommandError::Locked)
        ));
        assert!(
            !dir.path().join("drafts/prop_1.bin").exists(),
            "nothing may be written while locked"
        );
    }

    /// "Cannot read it right now" is not "this record is bad". Deleting a
    /// draft because the vault was locked would destroy the user's work.
    #[test]
    fn a_locked_vault_reads_nothing_but_keeps_the_record() {
        let (keys, dir) = fixture();
        save_draft(&keys, dir.path(), &draft("prop_1", "keep me")).unwrap();
        keys.lock();

        assert_eq!(load_draft(&keys, dir.path(), "prop_1").unwrap(), None);
        assert!(
            dir.path().join("drafts/prop_1.bin").exists(),
            "a locked read must not prune"
        );
    }

    /// A foreign or stale record is pruned rather than surfaced, so it cannot
    /// wedge the queue on a proposal that will never open.
    #[test]
    fn an_undecryptable_record_is_pruned() {
        let (keys, dir) = fixture();
        save_draft(&keys, dir.path(), &draft("prop_1", "sealed")).unwrap();

        let other = KeyHolder::new();
        other
            .unlock("a different passphrase", SALT, T, M, P)
            .unwrap();

        assert_eq!(load_draft(&other, dir.path(), "prop_1").unwrap(), None);
        assert!(
            !dir.path().join("drafts/prop_1.bin").exists(),
            "an unopenable record is removed"
        );
    }

    /// The AD binds a draft to its proposal, so a record cannot be read from
    /// another proposal's slot even under the right key.
    #[test]
    fn a_draft_cannot_be_read_under_another_proposal_id() {
        let (keys, dir) = fixture();
        save_draft(&keys, dir.path(), &draft("prop_1", "mine")).unwrap();

        // Same key, same bytes, different slot.
        let bytes = std::fs::read(dir.path().join("drafts/prop_1.bin")).unwrap();
        std::fs::write(dir.path().join("drafts/prop_2.bin"), bytes).unwrap();

        assert_eq!(load_draft(&keys, dir.path(), "prop_2").unwrap(), None);
    }

    #[test]
    fn missing_and_deleted_drafts_are_both_none() {
        let (keys, dir) = fixture();
        assert_eq!(load_draft(&keys, dir.path(), "prop_absent").unwrap(), None);

        save_draft(&keys, dir.path(), &draft("prop_1", "x")).unwrap();
        delete_draft(dir.path(), "prop_1").unwrap();
        assert_eq!(load_draft(&keys, dir.path(), "prop_1").unwrap(), None);
        // Deleting again is success, not an error.
        delete_draft(dir.path(), "prop_1").unwrap();
    }

    /// A proposal id is used to build a filename, so anything that could escape
    /// the drafts directory is refused rather than escaped.
    #[test]
    fn a_traversing_proposal_id_is_refused() {
        let (keys, dir) = fixture();
        for bad in ["../escape", "a/b", "", "..", "with space"] {
            assert!(
                save_draft(&keys, dir.path(), &draft(bad, "x")).is_err(),
                "{bad:?} must not become a path"
            );
            assert!(load_draft(&keys, dir.path(), bad).is_err());
            assert!(delete_draft(dir.path(), bad).is_err());
        }
    }
}
