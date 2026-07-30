//! The crypto boundary for note bodies.
//!
//! Plaintext crosses the IPC boundary; ciphertext never does. Every function
//! here takes or returns a plaintext body, seals or unseals it against the key
//! held in Rust, and hands the engine pre-sealed rows which it persists
//! verbatim. `mondview-mcp` is the same shape — it is the working precedent for
//! an adapter that owns encryption over a ciphertext-shaped engine.
//!
//! **Identifiers are minted here, never accepted from the webview.** The
//! associated-data builders concatenate their inputs without delimiters, so they
//! can collide on variable-length values; they are safe only because every id
//! minted by the crypto crate is fixed-length. A caller-supplied string reaching
//! one would reintroduce that collision.

use mondview_core::{
    ad_for_snapshot, decrypt_envelope, encrypt_envelope, new_note_id, new_snapshot_id,
};
use mondview_db::NoteType;
use mondview_engine::{
    Engine, InitialSnapshotInput, NoteCreateInput, NotePatchInput, PatchSnapshotInput,
};
use serde::{Deserialize, Serialize};

use crate::commands::CommandError;
use crate::keyholder::KeyHolder;

/// A decrypted note body plus the coordinates needed to write the next
/// revision. Field names match the frontend's `DecryptedSnapshot`.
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
    /// Plaintext, or `null` for the unsealed placeholder a fresh composer
    /// creates before its first save.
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

/// Read and decrypt a note's head snapshot.
///
/// An empty ciphertext fails rather than returning an empty body: the web
/// transport made the same choice, because a silently-empty note is
/// indistinguishable from a decryption that quietly went wrong.
pub async fn read_body(
    engine: &Engine,
    keys: &KeyHolder,
    account_id: &str,
    note_id: &str,
) -> Result<DecryptedSnapshot, CommandError> {
    let snapshot = engine
        .get_head_snapshot(account_id, note_id)
        .await?
        .ok_or_else(|| CommandError::not_found("note has no snapshot"))?;

    if snapshot.ciphertext.is_empty() {
        return Err(CommandError::decrypt("note has no sealed body"));
    }

    let ad = ad_for_snapshot(note_id, &snapshot.snapshot_id);
    let plaintext = keys.with_key(|key| decrypt_envelope(&snapshot.ciphertext, key, &ad))??;
    let body = String::from_utf8(plaintext)
        .map_err(|_| CommandError::decrypt("note body is not valid UTF-8"))?;

    Ok(DecryptedSnapshot {
        note_id: note_id.to_string(),
        snapshot_id: snapshot.snapshot_id,
        op_count: snapshot.op_count,
        body,
    })
}

/// Like [`read_body`], but a fresh composer's unsealed placeholder reads back as
/// an empty body. Any *other* empty ciphertext still fails, so this cannot be
/// used to paper over a decryption problem on a real note.
pub async fn read_composer_body(
    engine: &Engine,
    keys: &KeyHolder,
    account_id: &str,
    note_id: &str,
) -> Result<DecryptedSnapshot, CommandError> {
    let snapshot = engine
        .get_head_snapshot(account_id, note_id)
        .await?
        .ok_or_else(|| CommandError::not_found("note has no snapshot"))?;

    if snapshot.ciphertext.is_empty() && snapshot.op_count == 0 {
        return Ok(DecryptedSnapshot {
            note_id: note_id.to_string(),
            snapshot_id: snapshot.snapshot_id,
            op_count: 0,
            body: String::new(),
        });
    }
    read_body(engine, keys, account_id, note_id).await
}

/// Seal a plaintext body into a new note.
///
/// The note and snapshot ids are minted here so the associated data is built
/// from fixed-length values, and the engine stores the sealed row verbatim — so
/// the ciphertext stays bound to the exact AD a reader will reconstruct.
pub async fn create_note(
    engine: &Engine,
    keys: &KeyHolder,
    account_id: &str,
    input: CreateNoteInput,
) -> Result<crate::commands::vault::NoteMetadata, CommandError> {
    let note_id = new_note_id();
    let snapshot_id = new_snapshot_id();

    // `None` is the keyless placeholder: nothing is sealed, so this path works
    // while the vault is locked (the composer creates one before first save).
    // It stays `None` all the way to the engine rather than collapsing to an
    // empty string, which the engine reads as a failed seal.
    let ciphertext = match input.body.as_deref() {
        None => None,
        Some(body) => {
            let ad = ad_for_snapshot(&note_id, &snapshot_id);
            Some(keys.with_key(|key| encrypt_envelope(body.as_bytes(), key, &ad))??)
        }
    };

    let note_type = NoteType(input.note_type);
    let row = engine
        .create_note(
            account_id,
            NoteCreateInput {
                note_id: Some(note_id.clone()),
                note_type,
                initial_snapshot: InitialSnapshotInput {
                    snapshot_id: Some(snapshot_id),
                    ciphertext,
                    nonce: String::new(),
                    associated_data: String::new(),
                    op_count: 0,
                },
                initial_ops: vec![],
            },
        )
        .await?;

    // Routing metadata is plaintext, so it lands in one follow-up patch — the
    // same shape the web transport uses. One call, not two, when both are set.
    let has_frontmatter = input
        .frontmatter
        .as_ref()
        .is_some_and(|f| f.as_object().is_some_and(|o| !o.is_empty()));
    let row = if input.path.is_some() || has_frontmatter {
        engine
            .patch_note_metadata(
                account_id,
                &note_id,
                mondview_engine::NoteMetadataPatchInput {
                    path: input.path.map(Some),
                    frontmatter: if has_frontmatter {
                        input.frontmatter
                    } else {
                        None
                    },
                    ..Default::default()
                },
                None,
            )
            .await?
    } else {
        row
    };

    Ok(crate::commands::vault::NoteMetadata::from(&row))
}

/// Seal a plaintext body as the note's new head snapshot.
pub async fn patch_body(
    engine: &Engine,
    keys: &KeyHolder,
    account_id: &str,
    note_id: &str,
    input: PatchBodyInput,
) -> Result<DecryptedSnapshot, CommandError> {
    let snapshot_id = new_snapshot_id();
    let ad = ad_for_snapshot(note_id, &snapshot_id);
    let ciphertext = keys.with_key(|key| encrypt_envelope(input.body.as_bytes(), key, &ad))??;

    let row = engine
        .patch_note(
            account_id,
            note_id,
            NotePatchInput {
                snapshot: PatchSnapshotInput {
                    snapshot_id: snapshot_id.clone(),
                    ciphertext,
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

    const SALT: &[u8] = b"0123456789abcdef";
    const T: u32 = 1;
    const M: u32 = 8;
    const P: u32 = 1;

    /// Builds an unlocked vault with one account.
    ///
    /// The account is created through the engine's own `signup` rather than by
    /// seeding a row: `Engine::db()` no longer exists, so there is no back door
    /// into the pool — and signup is exactly what the desktop app itself calls
    /// on first run.
    async fn fixture() -> (Engine, KeyHolder, String) {
        let engine = Engine::without_sink(test_pool().await);
        let (account, _session) = engine
            .signup(
                mondview_engine::SignupInput {
                    passphrase_hash: "a".repeat(64),
                    kdf_params: mondview_engine::KdfParams {
                        algorithm: "argon2id".into(),
                        v: 19,
                        t: 2,
                        m: 19456,
                        p: 1,
                        salt: "AAAAAAAAAAAAAAAAAAAAAA==".into(),
                    },
                },
                None,
            )
            .await
            .expect("signup");

        let keys = KeyHolder::new();
        keys.unlock("a passphrase", SALT, T, M, P).unwrap();
        (engine, keys, account.account_id)
    }

    fn input(body: Option<&str>) -> CreateNoteInput {
        CreateNoteInput {
            note_type: "capture".into(),
            body: body.map(str::to_string),
            path: None,
            frontmatter: None,
        }
    }

    #[tokio::test]
    async fn a_sealed_body_round_trips_through_the_boundary() {
        let (engine, keys, account) = fixture().await;
        let note_id = create_note(&engine, &keys, &account, input(Some("hello vault")))
            .await
            .unwrap()
            .note_id;

        let read = read_body(&engine, &keys, &account, &note_id).await.unwrap();
        assert_eq!(read.body, "hello vault");
        assert_eq!(read.note_id, note_id);
    }

    /// The whole point of the boundary: what reaches storage is ciphertext, and
    /// it is not the plaintext in any encoding.
    #[tokio::test]
    async fn what_lands_in_storage_is_not_the_plaintext() {
        let (engine, keys, account) = fixture().await;
        let note_id = create_note(&engine, &keys, &account, input(Some("secret body")))
            .await
            .unwrap()
            .note_id;

        let stored = engine
            .get_head_snapshot(&account, &note_id)
            .await
            .unwrap()
            .unwrap();
        assert!(!stored.ciphertext.is_empty());
        assert!(!stored.ciphertext.contains("secret body"));
    }

    /// Cross-client parity: the desktop path seals under exactly the associated
    /// data any other client reconstructs from the note and snapshot ids, so a
    /// note written here opens on the web client and vice versa.
    #[tokio::test]
    async fn a_desktop_sealed_note_opens_under_the_shared_associated_data() {
        let (engine, keys, account) = fixture().await;
        let note_id = create_note(&engine, &keys, &account, input(Some("portable")))
            .await
            .unwrap()
            .note_id;
        let stored = engine
            .get_head_snapshot(&account, &note_id)
            .await
            .unwrap()
            .unwrap();

        // Rebuild the AD from scratch, as a different client would.
        let ad = ad_for_snapshot(&note_id, &stored.snapshot_id);
        let opened = keys
            .with_key(|key| decrypt_envelope(&stored.ciphertext, key, &ad))
            .unwrap()
            .expect("must open under the reconstructed AD");
        assert_eq!(String::from_utf8(opened).unwrap(), "portable");
    }

    #[tokio::test]
    async fn a_locked_vault_refuses_to_seal_or_unseal() {
        let (engine, keys, account) = fixture().await;
        let note_id = create_note(&engine, &keys, &account, input(Some("body")))
            .await
            .unwrap()
            .note_id;

        keys.lock();

        assert!(matches!(
            create_note(&engine, &keys, &account, input(Some("more"))).await,
            Err(CommandError::Locked)
        ));
        assert!(matches!(
            read_body(&engine, &keys, &account, &note_id).await,
            Err(CommandError::Locked)
        ));
    }

    /// The explorer navigates by `created.note_id` and shows the note's type and
    /// frontmatter straight away, so create must answer with metadata rather
    /// than a bare id — returning a `String` left every new note undefined in
    /// the UI.
    #[tokio::test]
    async fn creating_a_note_returns_its_metadata_including_applied_frontmatter() {
        let (engine, keys, account) = fixture().await;

        let created = create_note(
            &engine,
            &keys,
            &account,
            CreateNoteInput {
                note_type: "capture".into(),
                body: Some("hello".into()),
                path: Some("captures/today".into()),
                frontmatter: Some(serde_json::json!({ "date": "2026-07-25" })),
            },
        )
        .await
        .unwrap();

        assert!(!created.note_id.is_empty());
        assert_eq!(created.note_type, "capture");
        assert_eq!(created.path.as_deref(), Some("captures/today"));
        assert_eq!(created.frontmatter["date"], "2026-07-25");
    }

    /// The placeholder a fresh composer creates seals nothing, so it must be
    /// creatable while locked — and must NOT be readable through the strict
    /// reader, which would hide a genuine decrypt failure behind an empty body.
    ///
    /// This previously failed: the client collapsed "no body" and "a seal that
    /// produced nothing" into the same empty string, and the engine rejected
    /// both. The two are now distinct.
    #[tokio::test]
    async fn the_keyless_placeholder_works_locked_and_reads_back_empty() {
        let (engine, keys, account) = fixture().await;
        keys.lock();

        let note_id = create_note(&engine, &keys, &account, input(None))
            .await
            .expect("a placeholder seals nothing, so a locked vault can create one")
            .note_id;

        let composer = read_composer_body(&engine, &keys, &account, &note_id)
            .await
            .unwrap();
        assert_eq!(composer.body, "");

        assert!(
            matches!(
                read_body(&engine, &keys, &account, &note_id).await,
                Err(CommandError::Decrypt { .. })
            ),
            "the strict reader must not silently return an empty body"
        );
    }

    #[tokio::test]
    async fn patching_replaces_the_head_and_the_new_body_reads_back() {
        let (engine, keys, account) = fixture().await;
        let note_id = create_note(&engine, &keys, &account, input(Some("first")))
            .await
            .unwrap()
            .note_id;
        let head = read_body(&engine, &keys, &account, &note_id).await.unwrap();

        let patched = patch_body(
            &engine,
            &keys,
            &account,
            &note_id,
            PatchBodyInput {
                body: "second".into(),
                previous_snapshot_id: head.snapshot_id.clone(),
                op_count: 0,
            },
        )
        .await
        .unwrap();
        assert_ne!(patched.snapshot_id, head.snapshot_id);

        let reread = read_body(&engine, &keys, &account, &note_id).await.unwrap();
        assert_eq!(reread.body, "second");
    }
}
