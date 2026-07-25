//! The reviewing surface: the triage queue between an agent's output and the
//! vault. This is mondview's central loop, so its crypto lives here on the
//! Rust side of the boundary like every other note-body operation.
//!
//! Two things need the content key: reading a proposal's body (sealed under the
//! proposal AD by whoever proposed it), and accepting one (which re-seals the
//! reviewed body under the committed op and snapshot ADs — the server cannot
//! re-key ciphertext under E2EE, so the accepting client must). Everything else
//! — listing, rejecting, dismissing, undoing — moves no body and passes through.

use mondview_core::{
    ad_for_op_under_proposal, ad_for_proposal, ad_for_snapshot, decrypt_envelope, encrypt_envelope,
    new_note_id, new_snapshot_id,
};
use mondview_db::proposals::ProposalRow;
use mondview_db::{NoteType, ProposalStatus};
use mondview_engine::{
    Engine, InitialSnapshotInput, MaterializedSnapshotInput, NoteCreateInput,
    NoteMetadataPatchInput, OpInput, ProposalAcceptInput,
};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::commands::CommandError;
use crate::keyholder::KeyHolder;

/// A proposal as the review UI needs it: routing metadata plus the still-sealed
/// body (the frontend asks for the plaintext separately, so a list does not
/// decrypt N bodies it may never show).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProposalWire {
    pub proposal_id: String,
    pub target_note_id: Option<String>,
    pub pairing_id: String,
    pub body_ciphertext: String,
    pub status: String,
    pub note_type: Option<String>,
    pub frontmatter: Option<serde_json::Value>,
    pub auto_accepted: bool,
    pub created_at: String,
    pub resolved_at: Option<String>,
}

impl From<&ProposalRow> for ProposalWire {
    fn from(row: &ProposalRow) -> Self {
        Self {
            proposal_id: row.proposal_id.clone(),
            target_note_id: row.target_note_id.clone(),
            pairing_id: row.pairing_id.clone(),
            body_ciphertext: row.body_ciphertext.clone(),
            status: format!("{:?}", row.status).to_lowercase(),
            note_type: row.note_type.clone(),
            frontmatter: row
                .frontmatter_json
                .as_deref()
                .and_then(|s| serde_json::from_str(s).ok()),
            auto_accepted: row.auto_accepted,
            created_at: row.created_at.clone(),
            resolved_at: row.resolved_at.clone(),
        }
    }
}

/// The plaintext of a proposal body, or the fact that it would not decrypt so
/// the review UI can show an unreadable state rather than a blank one.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ProposalBody {
    Body { body: String },
    DecryptError { decrypt_error: String },
}

/// Accept a proposal, committing the reviewer's final body.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcceptInput {
    /// The body as the reviewer left it — possibly edited from what was
    /// proposed. Sealed here under the committed ADs.
    pub body: String,
}

fn status_from_str(s: Option<&str>) -> Option<ProposalStatus> {
    match s {
        Some("pending") => Some(ProposalStatus::Pending),
        Some("accepted") => Some(ProposalStatus::Accepted),
        Some("rejected") => Some(ProposalStatus::Rejected),
        Some("dismissed") => Some(ProposalStatus::Dismissed),
        _ => None,
    }
}

pub async fn list_proposals(
    engine: &Engine,
    account_id: &str,
    status: Option<&str>,
) -> Result<Vec<ProposalWire>, CommandError> {
    let rows = engine
        .list_proposals(account_id, status_from_str(status))
        .await?;
    Ok(rows.iter().map(ProposalWire::from).collect())
}

/// Decrypt one proposal's body under the proposal AD.
///
/// A decryption failure is a returned state, not an error: a proposal sealed
/// under a key this vault does not hold (or a tampered row) should render as
/// unreadable in the queue rather than tearing down the whole review surface.
pub async fn read_proposal_body(
    engine: &Engine,
    keys: &KeyHolder,
    account_id: &str,
    proposal_id: &str,
) -> Result<ProposalBody, CommandError> {
    let row = engine
        .get_proposal(account_id, proposal_id)
        .await?
        .ok_or_else(|| CommandError::NotFound("proposal not found".into()))?;

    let ad = ad_for_proposal(proposal_id, &row.pairing_id);
    let decrypted = keys.with_key(|key| decrypt_envelope(&row.body_ciphertext, key, &ad))?;
    match decrypted {
        Ok(plaintext) => match String::from_utf8(plaintext) {
            Ok(body) => Ok(ProposalBody::Body { body }),
            Err(_) => Ok(ProposalBody::DecryptError {
                decrypt_error: "not valid UTF-8".into(),
            }),
        },
        Err(e) => Ok(ProposalBody::DecryptError {
            decrypt_error: format!("{e:?}"),
        }),
    }
}

/// A minimal `proposal.resolved` event. The engine owns *when* it fires; this
/// names the payload. The full server projection carries more, but a desktop
/// client has one live subscriber (itself) and only needs the id and status to
/// refresh the queue.
fn resolved_event(row: &ProposalRow) -> serde_json::Value {
    json!({
        "type": "proposal.resolved",
        "proposal_id": row.proposal_id,
        "status": format!("{:?}", row.status).to_lowercase(),
        "target_note_id": row.target_note_id,
    })
}

/// Accept a proposal, sealing the reviewer's body under the committed ADs.
///
/// Mirrors the web client's two-seal materialise, in Rust:
///
/// - **Edit** (the proposal targets a note): seal a `replace_body` op under the
///   op AD (audit and undo) *and* a fresh head snapshot under the snapshot AD
///   (so the next read reflects the edit). The engine can't re-key op ciphertext
///   under E2EE, so both are sealed here.
/// - **New note**: mint the ids so the AD can be formed before create, seal the
///   body, create the note, apply frontmatter, then flip the proposal. A
///   post-create failure purges the orphan note.
///
/// Returns the affected note id.
pub async fn accept_proposal(
    engine: &Engine,
    keys: &KeyHolder,
    account_id: &str,
    proposal_id: &str,
    input: AcceptInput,
) -> Result<String, CommandError> {
    let row = engine
        .get_proposal(account_id, proposal_id)
        .await?
        .ok_or_else(|| CommandError::NotFound("proposal not found".into()))?;
    let body = input.body;

    if let Some(note_id) = row.target_note_id.clone() {
        let op_ad = ad_for_op_under_proposal(proposal_id);
        let op_ciphertext =
            keys.with_key(|key| encrypt_envelope(body.as_bytes(), key, &op_ad))??;

        let snapshot_id = new_snapshot_id();
        let snap_ad = ad_for_snapshot(&note_id, &snapshot_id);
        let snap_ciphertext =
            keys.with_key(|key| encrypt_envelope(body.as_bytes(), key, &snap_ad))??;

        engine
            .accept_proposal(
                account_id,
                proposal_id,
                ProposalAcceptInput {
                    edited_ops: Some(vec![OpInput {
                        kind: "replace_body".into(),
                        payload_ciphertext: op_ciphertext,
                        nonce: String::new(),
                        associated_data: String::new(),
                    }]),
                    materialized_snapshot: Some(MaterializedSnapshotInput {
                        snapshot_id,
                        ciphertext: snap_ciphertext,
                    }),
                },
                resolved_event,
            )
            .await?;
        return Ok(note_id);
    }

    // New note.
    let note_id = new_note_id();
    let snapshot_id = new_snapshot_id();
    let ad = ad_for_snapshot(&note_id, &snapshot_id);
    let ciphertext = keys.with_key(|key| encrypt_envelope(body.as_bytes(), key, &ad))??;

    let note_type = NoteType(row.note_type.clone().unwrap_or_else(|| "capture".into()));
    engine
        .create_note(
            account_id,
            NoteCreateInput {
                note_id: Some(note_id.clone()),
                note_type,
                initial_snapshot: InitialSnapshotInput {
                    snapshot_id: Some(snapshot_id),
                    ciphertext: Some(ciphertext),
                    nonce: String::new(),
                    associated_data: String::new(),
                    op_count: 0,
                },
                initial_ops: vec![],
            },
        )
        .await?;

    // Apply frontmatter and flip the proposal. Any failure purges the orphan
    // note, so a half-accepted proposal never leaves a note behind.
    let finish = async {
        if let Some(fm) = row
            .frontmatter_json
            .as_deref()
            .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
            .filter(|v| v.as_object().is_some_and(|o| !o.is_empty()))
        {
            engine
                .patch_note_metadata(
                    account_id,
                    &note_id,
                    NoteMetadataPatchInput {
                        frontmatter: Some(fm),
                        ..Default::default()
                    },
                    None,
                )
                .await?;
        }
        engine
            .accept_proposal(
                account_id,
                proposal_id,
                ProposalAcceptInput::default(),
                resolved_event,
            )
            .await?;
        Ok::<(), CommandError>(())
    };

    if let Err(e) = finish.await {
        let _ = engine.purge_note(account_id, &note_id).await;
        return Err(e);
    }
    Ok(note_id)
}

pub async fn reject_proposal(
    engine: &Engine,
    account_id: &str,
    proposal_id: &str,
) -> Result<(), CommandError> {
    engine
        .reject_proposal(account_id, proposal_id, None, resolved_event)
        .await?;
    Ok(())
}

pub async fn dismiss_proposal(
    engine: &Engine,
    account_id: &str,
    proposal_id: &str,
) -> Result<(), CommandError> {
    engine
        .dismiss_proposal(account_id, proposal_id, resolved_event)
        .await?;
    Ok(())
}

pub async fn undo_proposal(
    engine: &Engine,
    account_id: &str,
    proposal_id: &str,
) -> Result<(), CommandError> {
    engine
        .undo_proposal(account_id, proposal_id, resolved_event)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use mondview_db::pool::test_pool;

    const SALT: &[u8] = b"0123456789abcdef";
    const T: u32 = 1;
    const M: u32 = 8;
    const P: u32 = 1;

    /// An unlocked vault with one account and one MCP pairing (a proposal's
    /// `pairing_id` is an FK, so the pairing has to exist to seed one).
    async fn fixture() -> (Engine, KeyHolder, String, String) {
        let engine = Engine::without_sink(test_pool().await);
        let (account, _) = engine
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
        let (pairing, _bearer) = engine
            .create_pairing(
                &account.account_id,
                mondview_engine::PairingCreateInput {
                    label: "test".into(),
                    wrapped_content_key: "x".into(),
                    pairing_key: "y".into(),
                },
            )
            .await
            .expect("pairing");

        let keys = KeyHolder::new();
        keys.unlock("a passphrase", SALT, T, M, P).unwrap();
        (engine, keys, account.account_id, pairing.pairing_id)
    }

    /// Seal a body under the proposal AD and queue it, the way an agent would.
    async fn queue_new_note_proposal(
        engine: &Engine,
        keys: &KeyHolder,
        account: &str,
        pairing_id: &str,
        body: &str,
    ) -> String {
        let proposal_id = mondview_core::new_proposal_id();
        let ad = ad_for_proposal(&proposal_id, pairing_id);
        let ciphertext = keys
            .with_key(|k| encrypt_envelope(body.as_bytes(), k, &ad))
            .unwrap()
            .unwrap();
        let row = ProposalRow {
            proposal_id: proposal_id.clone(),
            account_id: account.to_string(),
            target_note_id: None,
            pairing_id: pairing_id.to_string(),
            body_ciphertext: ciphertext,
            nonce: String::new(),
            associated_data: String::new(),
            status: ProposalStatus::Pending,
            resolution_reason_ciphertext: None,
            created_at: "2026-07-24T00:00:00Z".into(),
            resolved_at: None,
            hints_json: None,
            auto_accepted: false,
            note_type: Some("capture".into()),
            frontmatter_json: None,
            schema_status: None,
            issues_json: None,
            model: None,
            prompt_hint: None,
            summary: None,
            session_id: None,
        };
        engine.create_proposal(account, &row).await.unwrap();
        proposal_id
    }

    #[tokio::test]
    async fn a_proposal_body_decrypts_under_the_proposal_ad() {
        let (engine, keys, account, pairing) = fixture().await;
        let pid = queue_new_note_proposal(&engine, &keys, &account, &pairing, "review me").await;

        match read_proposal_body(&engine, &keys, &account, &pid)
            .await
            .unwrap()
        {
            ProposalBody::Body { body } => assert_eq!(body, "review me"),
            other => panic!("expected a body, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn a_body_that_will_not_decrypt_is_a_state_not_an_error() {
        let (engine, keys, account, pairing) = fixture().await;
        let pid = queue_new_note_proposal(&engine, &keys, &account, &pairing, "sealed").await;

        // A different key: the body cannot open, and that must render, not throw.
        let other = KeyHolder::new();
        other
            .unlock("a different passphrase", SALT, T, M, P)
            .unwrap();
        match read_proposal_body(&engine, &other, &account, &pid)
            .await
            .unwrap()
        {
            ProposalBody::DecryptError { .. } => {}
            other => panic!("expected a decrypt-error state, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn accepting_a_new_note_proposal_commits_a_readable_note() {
        let (engine, keys, account, pairing) = fixture().await;
        let pid =
            queue_new_note_proposal(&engine, &keys, &account, &pairing, "the reviewed body").await;

        let note_id = accept_proposal(
            &engine,
            &keys,
            &account,
            &pid,
            AcceptInput {
                body: "the reviewed body".into(),
            },
        )
        .await
        .unwrap();

        // The committed note reads back under the snapshot AD, and the proposal
        // is no longer pending.
        let read = crate::commands::notes::read_body(&engine, &keys, &account, &note_id)
            .await
            .unwrap();
        assert_eq!(read.body, "the reviewed body");

        let resolved = engine.get_proposal(&account, &pid).await.unwrap().unwrap();
        assert_eq!(resolved.status, ProposalStatus::Accepted);
    }

    /// The reviewer's edited body is what gets committed, not the agent's
    /// original — the whole point of a review queue.
    #[tokio::test]
    async fn accepting_commits_the_edited_body_not_the_proposed_one() {
        let (engine, keys, account, pairing) = fixture().await;
        let pid =
            queue_new_note_proposal(&engine, &keys, &account, &pairing, "what the agent wrote")
                .await;

        let note_id = accept_proposal(
            &engine,
            &keys,
            &account,
            &pid,
            AcceptInput {
                body: "what the human decided".into(),
            },
        )
        .await
        .unwrap();

        let read = crate::commands::notes::read_body(&engine, &keys, &account, &note_id)
            .await
            .unwrap();
        assert_eq!(read.body, "what the human decided");
    }

    #[tokio::test]
    async fn rejecting_resolves_the_proposal_without_committing_a_note() {
        let (engine, keys, account, pairing) = fixture().await;
        let pid = queue_new_note_proposal(&engine, &keys, &account, &pairing, "no thanks").await;

        reject_proposal(&engine, &account, &pid).await.unwrap();
        let resolved = engine.get_proposal(&account, &pid).await.unwrap().unwrap();
        assert_eq!(resolved.status, ProposalStatus::Rejected);
        assert!(engine.list_notes(&account, false).await.unwrap().is_empty());
    }
}
