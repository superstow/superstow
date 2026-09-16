//! What leaves the machine, and the guarantee that nothing else does.
//!
//! A relay serves agents while the user's computer is shut, so the folders they
//! were given have to live somewhere they can reach. This module builds exactly
//! what goes up, and it is the seam the privacy promise rests on: unshared notes
//! are **absent** from the artifact rather than filtered out of a query later.
//! Absence is a guarantee; a filter is one bug from a leak.
//!
//! Two steps, deliberately separate.
//!
//! [`AgentView::push_set`] decides *what*. It resolves the sharing rules through
//! the same code the read tools use, so the set that leaves and the set an agent
//! can read cannot disagree — there is no second implementation of the rule to
//! drift.
//!
//! [`reseal_for_relay`] decides *under which key*. Shared notes are re-sealed
//! under a key derived one-way from the content key, so the relay holds
//! something that opens the shared set and nothing else. Compromising it, its
//! database, its backups or its host yields that derived key alone.
//!
//! # Why the keys are parameters
//!
//! The engine is ciphertext-shaped: it stores what it is handed and never holds
//! a key. That still holds here. `reseal_for_relay` is a pure function taking
//! both keys as arguments, called by the adapter that already has them, and
//! nothing it produces is written back through the engine.

use remstow_core::{ad_for_shared_key_wrap, ad_for_snapshot, encrypt_envelope, snapshot_id_for};
use remstow_db::notes::NoteRow;
use remstow_db::snapshots;

use crate::agent::AgentView;
use crate::error::{EngineError, EngineResult};

/// One note as the relay will hold it: routing metadata in the clear, body
/// sealed.
///
/// The plaintext fields are the ones the product has always kept in the clear so
/// that paths, headings and frontmatter can be searched at all. Nothing is added
/// to that set here.
#[derive(Debug, Clone)]
pub struct PushNote {
    pub note_id: String,
    pub path: Option<String>,
    pub note_type: String,
    pub frontmatter: String,
    pub structure: Option<String>,
    pub updated_at: String,
    pub snapshot_id: String,
    /// The note body. Plaintext in a [`PushSet`], because that is how the
    /// vault stores it now; sealed under the **shared key** once it has been
    /// through [`seal_for_relay`].
    pub body: String,
}

/// A [`PushNote`] after [`seal_for_relay`]: the body has become ciphertext,
/// under the shared key, and that is the only field that changed meaning.
#[derive(Debug, Clone)]
pub struct SealedNote {
    pub note_id: String,
    pub path: Option<String>,
    pub note_type: String,
    pub frontmatter: String,
    pub structure: Option<String>,
    pub updated_at: String,
    pub snapshot_id: String,
    /// The envelope blob (version ‖ nonce ‖ ad_length ‖ ad ‖ ciphertext) under
    /// the shared key. Genuinely ciphertext — the name is exact here.
    pub ciphertext: String,
}

/// The shared set as it stands on this machine, still under the content key.
#[derive(Debug, Clone)]
pub struct PushSet {
    pub notes: Vec<PushNote>,
    /// How many live notes the sharing rules kept back. Local bookkeeping so a
    /// user can be told what a push does and does not include; never sent.
    pub withheld: usize,
    /// The folders the user shared with agents, as the rules state them.
    ///
    /// Sent, because the mirror cannot work this out for itself. It used to
    /// infer what was readable from the top-level folders of the notes it
    /// held, which makes a newly shared EMPTY folder invisible by
    /// construction: no notes, nothing to infer from, so an agent asking what
    /// it can see is told the folder does not exist. The desktop is the
    /// authority on what is shared, so it says so rather than leaving the
    /// relay to guess.
    pub shared_folders: Vec<String>,
}

/// The same set as it will exist on the relay: every body under the shared key.
#[derive(Debug, Clone)]
pub struct RelayPayload {
    pub notes: Vec<SealedNote>,
}

impl AgentView<'_> {
    /// Everything the relay would be sent, and nothing else.
    ///
    /// A note whose head snapshot is missing is skipped rather than failing the
    /// push: a note with no body is not a reason to stop sending the rest, and
    /// silently sending an empty body would be worse than omitting it.
    pub async fn push_set(&self, content_key: &[u8; 32]) -> EngineResult<PushSet> {
        let scoped = self.list_notes(false).await?;
        let mut notes = Vec::with_capacity(scoped.rows.len());
        for row in scoped.rows {
            let Some(snapshot) =
                snapshots::get_latest_for_note(self.db(), &row.note_id, self.account_id()).await?
            else {
                continue;
            };
            // The id that travels is derived from the body under the content
            // key, not the local row's. Two machines of the same vault agree
            // on what to call a body without coordinating, and since the id is
            // bound into the associated data, the seal names the body it
            // protects — while a relay holding only ids can never test a
            // guess of a body against them.
            //
            // Derived here rather than stored: locally the id is a primary key,
            // and a note edited back to something it already said would collide
            // with its own earlier snapshot.
            let snapshot_id = snapshot_id_for(content_key, &snapshot.payload);
            notes.push(to_push_note(row, snapshot_id, snapshot.payload));
        }
        // The same list the read tools report, so what the relay is told it
        // holds and what this machine says it shared cannot disagree. A push
        // only ever runs on the desktop, where this reads the rules; a mirror
        // has none to read.
        let shared_folders = self.sharing_summary().await?.readable_folders;
        Ok(PushSet {
            notes,
            withheld: scoped.withheld,
            shared_folders,
        })
    }
}

fn to_push_note(row: NoteRow, snapshot_id: String, body: String) -> PushNote {
    PushNote {
        note_id: row.note_id,
        path: row.path,
        note_type: row.note_type.0,
        frontmatter: row.frontmatter,
        structure: row.structure,
        updated_at: row.updated_at,
        snapshot_id,
        body,
    }
}

/// Seal a push set under the shared key, on the way out.
///
/// This is the boundary that sealing exists for. The vault holds note bodies as
/// plaintext files, because on the user's own machine encrypting them mostly
/// duplicated full-disk encryption while making the notes unreadable to every
/// other tool. A relay is a different matter: it is somebody else's computer,
/// and it gets ciphertext and nothing else.
///
/// Bound to `ad_for_snapshot(note_id, snapshot_id)`, the same associated data
/// the note has locally. Every AD builder here binds ids, never keys, so the
/// binding is as true of the relay's copy as of the local one, and a shared
/// copy stays a projection of the note rather than a fork of it. With
/// content-addressed snapshot ids that is stronger than it was: the id names
/// the body it seals.
pub fn seal_for_relay(set: &PushSet, shared_key: &[u8; 32]) -> EngineResult<RelayPayload> {
    let mut notes = Vec::with_capacity(set.notes.len());
    for note in &set.notes {
        let ad = ad_for_snapshot(&note.note_id, &note.snapshot_id);
        let ciphertext = encrypt_envelope(note.body.as_bytes(), shared_key, &ad)
            .map_err(|e| EngineError::invalid_input(e.to_string()))?;
        notes.push(SealedNote {
            note_id: note.note_id.clone(),
            path: note.path.clone(),
            note_type: note.note_type.clone(),
            frontmatter: note.frontmatter.clone(),
            structure: note.structure.clone(),
            updated_at: note.updated_at.clone(),
            snapshot_id: note.snapshot_id.clone(),
            ciphertext,
        });
    }
    Ok(RelayPayload { notes })
}

/// Wrap the shared key for one relay pairing.
///
/// Bound to `ad_for_shared_key_wrap`, which is a different tag from the wrap
/// that carries the content key. Without that separation the two authenticate
/// identically and nothing in the ciphertext says which key is inside, so a
/// provisioning mistake could hand a relay pairing the key to the whole vault
/// with the authentication check passing.
pub fn wrap_shared_key_for_pairing(
    shared_key: &[u8; 32],
    pairing_key: &[u8; 32],
    account_id: &str,
) -> EngineResult<String> {
    encrypt_envelope(shared_key, pairing_key, &ad_for_shared_key_wrap(account_id))
        .map_err(|e| EngineError::invalid_input(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use remstow_core::{decrypt_envelope, derive_shared_key};
    use remstow_db::folder_settings::RuleKind;
    use remstow_db::{
        accounts::{self, AccountRow},
        folder_settings, notes,
        pool::test_pool,
        snapshots::SnapshotRow,
        AccountStatus, NoteType,
    };

    use crate::Engine;

    const ACCOUNT: &str = "ACRN-PUSH-SEAM-TEST-01";
    const NOW: &str = "2026-09-03T00:00:00Z";
    const CONTENT_KEY: [u8; 32] = [0x5au8; 32];

    /// A vault with a shared folder, a withheld child inside it, and a folder
    /// nobody mentioned. Bodies are really sealed, so the artifact under test is
    /// the artifact that would really be sent.
    async fn vault() -> Engine {
        let engine = Engine::without_sink(test_pool().await);
        accounts::insert(
            &engine.db,
            &AccountRow {
                account_id: ACCOUNT.into(),
                passphrase_hash: "h".into(),
                kdf_params: "{}".into(),
                status: AccountStatus::Active,
                paid_through_at: None,
                last_login_at: None,
                polar_customer_id: None,
                created_at: NOW.into(),
            },
        )
        .await
        .unwrap();

        for (id, path, body) in [
            ("note_shared_0000", "work/plan", "the shared plan"),
            ("note_withheld_00", "work/salaries/bands", "PAY BANDS"),
            ("note_private_000", "personal/diary", "DEAR DIARY"),
        ] {
            notes::insert(
                &engine.db,
                &NoteRow {
                    note_id: id.into(),
                    account_id: ACCOUNT.into(),
                    note_type: NoteType::new(NoteType::CAPTURE),
                    path: Some(path.into()),
                    frontmatter: "{}".into(),
                    structure: None,
                    created_at: NOW.into(),
                    updated_at: NOW.into(),
                    deleted_at: None,
                    origin_pairing_id: None,
                    origin_model: None,
                    origin_prompt_hint: None,
                    origin_session_id: None,
                },
            )
            .await
            .unwrap();

            let snapshot_id = format!("snap_{id}");
            snapshots::insert(
                &engine.db,
                &SnapshotRow {
                    snapshot_id,
                    note_id: id.into(),
                    // Plaintext in the vault. Sealing happens on the way out.
                    payload: body.to_string(),
                    nonce: String::new(),
                    associated_data: String::new(),
                    op_count: 0,
                    created_at: NOW.into(),
                },
            )
            .await
            .unwrap();
        }

        folder_settings::set_agent_readable(
            &engine.db,
            ACCOUNT,
            "work",
            Some(true),
            RuleKind::Folder,
            NOW,
        )
        .await
        .unwrap();
        folder_settings::set_agent_readable(
            &engine.db,
            ACCOUNT,
            "work/salaries",
            Some(false),
            RuleKind::Folder,
            NOW,
        )
        .await
        .unwrap();
        engine
    }

    fn shared_key() -> [u8; 32] {
        *derive_shared_key(&CONTENT_KEY)
    }

    /// **The load-bearing test.** Asserted against what actually leaves, not
    /// against what a query would return: the artifact is built, re-sealed, and
    /// then opened with the relay's own key, and what comes out is read.
    ///
    /// A privacy guarantee that cannot be watched failing is not a guarantee, so
    /// this must fail if the filter is removed.
    #[tokio::test]
    async fn nothing_from_an_unshared_folder_leaves_the_machine() {
        let engine = vault().await;
        let set = engine
            .as_agent(ACCOUNT)
            .push_set(&CONTENT_KEY)
            .await
            .unwrap();
        let payload = seal_for_relay(&set, &shared_key()).unwrap();

        let paths: Vec<&str> = payload
            .notes
            .iter()
            .map(|n| n.path.as_deref().unwrap_or(""))
            .collect();
        assert_eq!(paths, ["work/plan"]);

        // Read the bodies the relay would actually be able to serve.
        let bodies: Vec<String> = payload
            .notes
            .iter()
            .map(|n| {
                let ad = ad_for_snapshot(&n.note_id, &n.snapshot_id);
                String::from_utf8(decrypt_envelope(&n.ciphertext, &shared_key(), &ad).unwrap())
                    .unwrap()
            })
            .collect();
        assert_eq!(bodies, ["the shared plan"]);

        // And nothing withheld appears anywhere in the artifact, by any field.
        let rendered = format!("{payload:?}");
        for secret in ["salaries", "PAY BANDS", "personal", "DEAR DIARY"] {
            assert!(!rendered.contains(secret), "the artifact leaked {secret:?}");
        }
    }

    /// The count of what was kept back is local bookkeeping. It tells the user
    /// what a push did not include; it is not part of what goes up.
    #[tokio::test]
    async fn the_withheld_count_stays_on_this_machine() {
        let engine = vault().await;
        let set = engine
            .as_agent(ACCOUNT)
            .push_set(&CONTENT_KEY)
            .await
            .unwrap();
        assert_eq!(set.withheld, 2);

        let payload = seal_for_relay(&set, &shared_key()).unwrap();
        assert!(!format!("{payload:?}").contains("withheld"));
    }

    /// A vault with nothing shared pushes nothing, so enabling the service moves
    /// no data on its own.
    #[tokio::test]
    async fn a_vault_with_nothing_shared_pushes_nothing() {
        let engine = vault().await;
        folder_settings::set_agent_readable(
            &engine.db,
            ACCOUNT,
            "work",
            None,
            RuleKind::Folder,
            NOW,
        )
        .await
        .unwrap();

        let set = engine
            .as_agent(ACCOUNT)
            .push_set(&CONTENT_KEY)
            .await
            .unwrap();
        assert!(set.notes.is_empty());
        let payload = seal_for_relay(&set, &shared_key()).unwrap();
        assert!(payload.notes.is_empty());
    }

    /// The point of deriving a second key: what the relay holds does not open
    /// the vault, and the vault's own ciphertext does not open with what the
    /// relay holds.
    #[tokio::test]
    async fn the_two_keys_do_not_open_each_other() {
        let engine = vault().await;
        let set = engine
            .as_agent(ACCOUNT)
            .push_set(&CONTENT_KEY)
            .await
            .unwrap();
        let payload = seal_for_relay(&set, &shared_key()).unwrap();

        let local = &set.notes[0];
        let remote = &payload.notes[0];
        let ad = ad_for_snapshot(&local.note_id, &local.snapshot_id);

        assert!(
            decrypt_envelope(&remote.ciphertext, &CONTENT_KEY, &ad).is_err(),
            "the relay copy must not open under the vault key"
        );
        assert!(
            decrypt_envelope(&local.body, &shared_key(), &ad).is_err(),
            "the vault copy must not open under the shared key"
        );
    }

    /// The re-seal is a change of key, not of meaning: the associated data is
    /// the same on both sides, so the shared copy is a projection of the note
    /// rather than a fork of it.
    #[tokio::test]
    async fn the_re_seal_keeps_the_same_associated_data() {
        let engine = vault().await;
        let set = engine
            .as_agent(ACCOUNT)
            .push_set(&CONTENT_KEY)
            .await
            .unwrap();
        let payload = seal_for_relay(&set, &shared_key()).unwrap();

        let remote = &payload.notes[0];
        let wrong_ad = ad_for_snapshot(&remote.note_id, "snap_somethingelse");
        assert!(decrypt_envelope(&remote.ciphertext, &shared_key(), &wrong_ad).is_err());
        assert_eq!(remote.snapshot_id, set.notes[0].snapshot_id);
        assert_eq!(remote.note_id, set.notes[0].note_id);
    }

    /// The vault holds plaintext; a relay must not. This is the boundary the
    /// whole sealing story now rests on, so it is asserted on the bytes that
    /// actually leave rather than on the fact that a seal was called.
    #[tokio::test]
    async fn nothing_that_leaves_the_machine_is_plaintext() {
        let engine = vault().await;
        let set = engine
            .as_agent(ACCOUNT)
            .push_set(&CONTENT_KEY)
            .await
            .unwrap();

        // The set itself is plaintext, which is the point of checking further.
        assert!(set.notes.iter().any(|n| n.body == "the shared plan"));

        let payload = seal_for_relay(&set, &shared_key()).unwrap();

        for note in &payload.notes {
            assert!(
                !note.ciphertext.contains("the shared plan"),
                "the body travelled in the clear: {}",
                note.ciphertext
            );
        }
        // And it is the body, not merely unreadable noise: it opens under the
        // relay's key and comes back out intact.
        let note = &payload.notes[0];
        let ad = ad_for_snapshot(&note.note_id, &note.snapshot_id);
        let opened = decrypt_envelope(&note.ciphertext, &shared_key(), &ad).unwrap();
        assert_eq!(String::from_utf8(opened).unwrap(), "the shared plan");
    }

    /// The snapshot id names the body it seals, so the same note on two
    /// machines gets the same id without either of them coordinating.
    #[tokio::test]
    async fn the_snapshot_id_is_derived_from_the_body() {
        let engine = vault().await;
        let set = engine
            .as_agent(ACCOUNT)
            .push_set(&CONTENT_KEY)
            .await
            .unwrap();
        let note = &set.notes[0];
        assert_eq!(
            note.snapshot_id,
            snapshot_id_for(&CONTENT_KEY, "the shared plan")
        );
        assert_ne!(
            note.snapshot_id, "snap_note_shared_0000",
            "it handed on the stored id instead of deriving one"
        );
    }

    /// A note with no head snapshot is skipped: no body is not a reason to stop
    /// sending the rest, and sending an empty one would be worse.
    #[tokio::test]
    async fn a_note_with_no_body_is_skipped_not_sent_empty() {
        let engine = vault().await;
        notes::insert(
            &engine.db,
            &NoteRow {
                note_id: "note_bodyless_00".into(),
                account_id: ACCOUNT.into(),
                note_type: NoteType::new(NoteType::CAPTURE),
                path: Some("work/bodyless".into()),
                frontmatter: "{}".into(),
                structure: None,
                created_at: NOW.into(),
                updated_at: NOW.into(),
                deleted_at: None,
                origin_pairing_id: None,
                origin_model: None,
                origin_prompt_hint: None,
                origin_session_id: None,
            },
        )
        .await
        .unwrap();

        let set = engine
            .as_agent(ACCOUNT)
            .push_set(&CONTENT_KEY)
            .await
            .unwrap();
        assert_eq!(set.notes.len(), 1);
        assert_eq!(set.notes[0].note_id, "note_shared_0000");
    }

    /// The wrap a relay pairing is given carries the derived key, under its own
    /// tag, so it cannot be confused with the wrap that carries the vault key.
    #[test]
    fn the_pairing_wrap_carries_the_shared_key_under_its_own_tag() {
        let pairing_key = [0x11u8; 32];
        let wrapped = wrap_shared_key_for_pairing(&shared_key(), &pairing_key, ACCOUNT).unwrap();

        let opened = decrypt_envelope(
            &wrapped,
            &pairing_key,
            &remstow_core::ad_for_shared_key_wrap(ACCOUNT),
        )
        .unwrap();
        assert_eq!(opened, shared_key());

        // The vault key's own wrap context must not open it.
        assert!(decrypt_envelope(
            &wrapped,
            &pairing_key,
            &remstow_core::ad_for_mcp_wrapped_key(ACCOUNT)
        )
        .is_err());
    }
}
