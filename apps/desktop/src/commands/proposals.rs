//! The reviewing surface: the triage queue between an agent's output and the
//! vault. This is remstow's central loop, so its crypto lives here on the
//! Rust side of the boundary like every other note-body operation.
//!
//! Two things need the content key: reading a proposal's body (sealed under the
//! proposal AD by whoever proposed it), and accepting one (which re-seals the
//! reviewed body under the committed op and snapshot ADs — the server cannot
//! re-key ciphertext under E2EE, so the accepting client must). Everything else
//! — listing, rejecting, dismissing, undoing — moves no body and passes through.

use remstow_core::{
    ad_for_op_under_proposal, ad_for_proposal, decrypt_envelope, encrypt_envelope, new_note_id,
    new_snapshot_id,
};
use remstow_db::proposals::ProposalRow;
use remstow_db::{NoteType, ProposalStatus};
use remstow_engine::{
    Engine, InitialSnapshotInput, MaterializedSnapshotInput, NoteCreateInput,
    NoteMetadataPatchInput, OpInput, ProposalAcceptInput, ProposalStatusFilter,
};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::commands::CommandError;
use crate::keyholder::KeyHolder;

/// A proposal as the review UI needs it: routing metadata plus the still-sealed
/// body (the frontend asks for the plaintext separately, so a list does not
/// decrypt N bodies it may never show).
///
/// **Field names are the wire contract** — `crates/remstow-server/src/wire.rs`'s
/// `Proposal`. snake_case, and `note_type` serialises as `type`, exactly as the
/// server does; the frontend reads `proposal_id`/`target_note_id`/`auto_accepted`
/// directly. A `rename_all = "camelCase"` here made every one of those
/// `undefined`. The test below pins the key set.
///
/// `hints` carries the stored review hints (overlap with existing notes and
/// the like) when the propose path computed any — the loopback MCP propose
/// writes them. Absent means none were computed, which is the honest answer
/// for a proposal that predates hint computation or a seeded test row. The
/// review surface uses them to offer "open side by side" and the like.
#[derive(Debug, Serialize)]
pub struct ProposalWire {
    pub proposal_id: String,
    pub target_note_id: Option<String>,
    pub pairing_id: String,
    pub body_ciphertext: String,
    pub nonce: String,
    pub associated_data: String,
    pub status: String,
    pub created_at: String,
    pub resolved_at: Option<String>,
    pub resolution_reason_ciphertext: Option<String>,
    pub auto_accepted: bool,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub note_type: Option<String>,
    /// Where the agent proposed to file the note. The reviewer cannot decide
    /// whether to accept without seeing this, and could not change it: the
    /// only moves were accept-where-it-landed or reject and ask again.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub frontmatter: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub schema_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub issues: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hints: Option<Vec<serde_json::Value>>,
}

impl From<&ProposalRow> for ProposalWire {
    fn from(row: &ProposalRow) -> Self {
        Self {
            proposal_id: row.proposal_id.clone(),
            target_note_id: row.target_note_id.clone(),
            pairing_id: row.pairing_id.clone(),
            body_ciphertext: row.body_ciphertext.clone(),
            nonce: row.nonce.clone(),
            associated_data: row.associated_data.clone(),
            status: status_to_wire(&row.status).to_string(),
            created_at: row.created_at.clone(),
            resolved_at: row.resolved_at.clone(),
            resolution_reason_ciphertext: row.resolution_reason_ciphertext.clone(),
            auto_accepted: row.auto_accepted,
            note_type: row.note_type.clone(),
            path: row.path.clone(),
            frontmatter: row
                .frontmatter_json
                .as_deref()
                .and_then(|s| serde_json::from_str(s).ok()),
            schema_status: row.schema_status.clone(),
            issues: row
                .issues_json
                .as_deref()
                .and_then(|s| serde_json::from_str(s).ok()),
            hints: row
                .hints_json
                .as_deref()
                .and_then(|s| serde_json::from_str(s).ok()),
        }
    }
}

/// The plaintext of a proposal body, or the fact that it would not decrypt so
/// the review UI can show an unreadable state rather than a blank one.
///
/// **Untagged, so the JSON is flat**: `{"body":"…"}` or `{"decryptError":"…"}`.
/// An externally tagged enum nests the payload under the variant name
/// (`{"body":{"body":"…"}}`), and `rename_all` renames the *variants*, not their
/// fields — that combination made the frontend's `typeof res.body === "string"`
/// check always false, so every proposal rendered as a decrypt failure. The
/// tests below pin the flat shape.
#[derive(Debug, Serialize)]
#[serde(untagged, rename_all_fields = "camelCase")]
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
    /// The frontmatter as the reviewer left it, if they touched the rail.
    /// The editor sends its live frontmatter state, so accepting from the
    /// queue (rail untouched) sends the proposal's own frontmatter back and
    /// nothing changes. Absent means "no opinion" — leave what is there.
    #[serde(default)]
    pub frontmatter: Option<serde_json::Value>,
    /// The type as the reviewer left it. A proposal can arrive carrying a type
    /// no schema knows, which is a hard violation whose only repair is to
    /// change the type — so the repair has to reach the committed note, or the
    /// reviewer fixes the rail and accept writes the broken type anyway.
    /// Absent means "no opinion". Ignored for an edit, whose type belongs to
    /// the target note and is not the proposal's to change.
    #[serde(default)]
    pub note_type: Option<String>,
    /// The destination as the reviewer left it. Absent means "no opinion", so
    /// the proposal's own path stands. Ignored for an edit, which lands
    /// wherever its target note already lives.
    #[serde(default)]
    pub path: Option<String>,
}

/// The single source of truth for the proposal-status wire string. Used both
/// ways so the two directions cannot drift, and so renaming an enum variant is a
/// compile error here rather than a silent change to what crosses the wire (the
/// hazard of stringifying via `Debug`).
fn status_to_wire(status: &ProposalStatus) -> &'static str {
    match status {
        ProposalStatus::Pending => "pending",
        ProposalStatus::Accepted => "accepted",
        ProposalStatus::Rejected => "rejected",
        ProposalStatus::Dismissed => "dismissed",
    }
}

pub async fn list_proposals(
    engine: &Engine,
    account_id: &str,
    status: Option<&str>,
) -> Result<Vec<ProposalWire>, CommandError> {
    // `ProposalStatusFilter::from_query` owns the mapping — including that the
    // review UI's own "resolved" value means accepted-or-rejected-or-dismissed,
    // which a hand-rolled match here got wrong (it fell through to "all").
    let rows = engine
        .list_proposals_with_targets(account_id, ProposalStatusFilter::from_query(status))
        .await?;
    Ok(rows
        .iter()
        .map(|item| {
            let mut wire = ProposalWire::from(&item.proposal);
            // The same hint the hosted route projects: the engine derives
            // verdict and payload; this is only the wire shape. The review
            // queue badges on it, so a stale proposal must not look clean
            // just because nothing stored one.
            if let Some(hint) = item.stale_read_hint() {
                wire.hints = Some({
                    let mut hints = wire.hints.unwrap_or_default();
                    hints.push(serde_json::json!({
                        "kind": "stale_read",
                        "note_id": hint.note_id,
                        "note_path": hint.note_path,
                    }));
                    hints
                });
            }
            wire
        })
        .collect())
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
        .ok_or_else(|| CommandError::not_found("proposal not found"))?;

    let ad = ad_for_proposal(proposal_id, &row.pairing_id);
    // The key follows the seal: a loopback proposal is sealed under the
    // content key, a relayed one under the derived shared key. The AD binds
    // ids, never keys, so it is the same envelope shape either way -- this is
    // the read half of the key transition accepting one performs.
    let decrypted = match row.sealed_under() {
        Some(remstow_db::proposals::SealedUnder::Shared) => keys.with_key(|key| {
            let shared = remstow_core::derive_shared_key(key);
            decrypt_envelope(&row.body_ciphertext, &shared, &ad)
        })?,
        // Loopback proposals — and every row that predates the column —
        // open under the vault key.
        Some(remstow_db::proposals::SealedUnder::Content) => {
            keys.with_key(|key| decrypt_envelope(&row.body_ciphertext, key, &ad))?
        }
        // A stored seal this vault does not recognise is corrupt data, not
        // a key to try: it renders as unreadable, like a tampered row.
        None => {
            return Ok(ProposalBody::DecryptError {
                decrypt_error: "unknown seal on this proposal".into(),
            })
        }
    };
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
        "status": status_to_wire(&row.status),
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
    root: &std::path::Path,
    account_id: &str,
    proposal_id: &str,
    input: AcceptInput,
) -> Result<String, CommandError> {
    let row = engine
        .get_proposal(account_id, proposal_id)
        .await?
        .ok_or_else(|| CommandError::not_found("proposal not found"))?;
    let body = input.body;

    if let Some(note_id) = row.target_note_id.clone() {
        let op_ad = ad_for_op_under_proposal(proposal_id);
        let op_ciphertext =
            keys.with_key(|key| encrypt_envelope(body.as_bytes(), key, &op_ad))??;

        // The accepted body goes into the file, preserving any frontmatter the
        // app does not model. An accepted proposal that only updated the index
        // would leave the note on disk saying something else. File writes
        // touch no index row, so they are safe before the accept; every index
        // write happens after it.
        let snapshot_id = new_snapshot_id();
        crate::commands::notes::write_body_to_file(engine, root, account_id, &note_id, &body)
            .await?;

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
                        payload: body.clone(),
                    }),
                },
                resolved_event,
            )
            .await?;

        // Index writes come AFTER the accept, deliberately: the accept's
        // staleness guard compares the note's updated_at against the
        // proposal's created_at, and a touch that lands between queueing and
        // the guard reads as "the note moved on" — the accept would refuse
        // itself. Stamping first made every first-touch edit-accept fail.
        // An agent has now touched this note, so it gets a stable id: from
        // here its history is worth more than its path, and a rename in a
        // file manager must not sever the two.
        crate::commands::notes::stamp_note_id(engine, root, account_id, &note_id).await?;
        // The reviewer's frontmatter edits land last, merged over what the
        // file holds: keys they set are updated, keys they never saw (the app
        // does not model everything) survive. The returned map is the file's
        // final frontmatter — the stamp included — so mirroring it keeps the
        // index exactly what the disk says and the next reconcile finds
        // nothing to change.
        if let Some(fm) = input
            .frontmatter
            .as_ref()
            .filter(|v| v.as_object().is_some_and(|o| !o.is_empty()))
        {
            let merged = crate::commands::notes::apply_frontmatter_to_file(
                engine, root, account_id, &note_id, fm,
            )
            .await?;
            engine
                .patch_note_metadata(
                    account_id,
                    &note_id,
                    NoteMetadataPatchInput {
                        frontmatter: Some(merged),
                        ..Default::default()
                    },
                    None,
                )
                .await?;
        }
        return Ok(note_id);
    }

    // New note.
    let note_id = new_note_id();
    let snapshot_id = new_snapshot_id();
    // The reviewer's frontmatter, else the proposal's: the reviewer saw the
    // proposal's frontmatter in the rail, so accepting as-is sends it back
    // unchanged and every edit they made reaches the file.
    let frontmatter = input
        .frontmatter
        .clone()
        .or_else(|| {
            row.frontmatter_json
                .as_deref()
                .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
        })
        .filter(|v| v.as_object().is_some_and(|o| !o.is_empty()));
    // Where the note lands: the destination the agent proposed, else its title,
    // else Untitled at the root. Every note is a file now, and a file needs a
    // name -- but a proposal that named its folder must land in that folder,
    // not be renamed to its title and dropped at the top level. `write_new_note_file`
    // creates the intervening folders and re-validates the path, so a proposed
    // path is safe to pass straight through.
    // Where the note lands, most specific first: the reviewer's retarget, then
    // the destination the agent proposed, then its title, then Untitled at the
    // root. `write_new_note_file` creates the intervening folders and
    // re-validates, so any of these is safe to pass straight through.
    let trimmed = |value: Option<&str>| {
        value
            .map(str::trim)
            .filter(|p| !p.is_empty())
            .map(str::to_string)
    };
    let desired = trimmed(input.path.as_deref())
        .or_else(|| trimmed(row.path.as_deref()))
        .or_else(|| {
            frontmatter
                .as_ref()
                .and_then(|v| v.get("title").and_then(|t| t.as_str()).map(str::to_string))
        });
    // The reviewer's type, else the proposal's. Resolved ONCE and used for both
    // the file and the index: computing it twice is how the file's `type:` and
    // the indexed type drift apart, and the next reconcile then has an opinion
    // about which is right.
    let resolved_type = input
        .note_type
        .clone()
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .or_else(|| row.note_type.clone())
        .unwrap_or_else(|| "capture".to_string());

    let (note_path, file_frontmatter) = crate::commands::notes::write_new_note_file(
        root,
        desired.as_deref(),
        &resolved_type,
        &body,
        // Agent-created from the first byte, so it is stamped from the first
        // byte too.
        Some(&note_id),
        frontmatter.as_ref(),
    )?;

    let note_type = NoteType(resolved_type);
    engine
        .create_note(
            account_id,
            NoteCreateInput {
                note_id: Some(note_id.clone()),
                note_type,
                initial_snapshot: InitialSnapshotInput {
                    snapshot_id: Some(snapshot_id),
                    payload: Some(body.clone()),
                    nonce: String::new(),
                    associated_data: String::new(),
                    op_count: 0,
                },
                initial_ops: vec![],
            },
        )
        .await?;

    // Apply frontmatter and flip the proposal. Any failure purges the orphan
    // note, so a half-accepted proposal never leaves a note behind. The index
    // mirrors the FILE's frontmatter, so the two agree from the first moment
    // and the next reconcile finds nothing to change.
    let finish = async {
        engine
            .patch_note_metadata(
                account_id,
                &note_id,
                NoteMetadataPatchInput {
                    frontmatter: Some(file_frontmatter),
                    path: Some(Some(note_path.clone())),
                    ..Default::default()
                },
                None,
            )
            .await?;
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

/// Queue a proposal the way an agent would, for local development.
///
/// Reviewing is the product's central loop, and on a local vault there is no way
/// to exercise it: minting an MCP pairing is Phase 5 work, so nothing can put a
/// proposal in the queue. Without this, the review surface cannot be tried at
/// all before then.
///
/// Debug builds only — `#[cfg(debug_assertions)]` keeps it out of the release
/// binary and therefore out of the AppImage, so it is a development affordance
/// rather than a way into a shipped vault.
#[cfg(debug_assertions)]
pub async fn seed_proposal(
    engine: &Engine,
    keys: &KeyHolder,
    account_id: &str,
    body: &str,
) -> Result<String, CommandError> {
    // A proposal's pairing_id is a foreign key, so a pairing has to exist.
    let pairing_id = match engine.list_pairings(account_id).await?.first() {
        Some(existing) => existing.pairing_id.clone(),
        None => {
            engine
                .create_pairing(
                    account_id,
                    remstow_engine::PairingCreateInput {
                        label: "local development".into(),
                        wrapped_content_key: "dev".into(),
                        pairing_key: "dev".into(),
                        ttl_days: None,
                    },
                )
                .await?
                .0
                .pairing_id
        }
    };

    let proposal_id = remstow_core::new_proposal_id();
    let ad = ad_for_proposal(&proposal_id, &pairing_id);
    let body_ciphertext = keys.with_key(|k| encrypt_envelope(body.as_bytes(), k, &ad))??;

    engine
        .create_proposal(
            account_id,
            &ProposalRow {
                proposal_id: proposal_id.clone(),
                account_id: account_id.to_string(),
                target_note_id: None,
                path: None,
                pairing_id,
                body_ciphertext,
                nonce: String::new(),
                associated_data: String::new(),
                status: ProposalStatus::Pending,
                resolution_reason_ciphertext: None,
                created_at: crate::commands::now_iso(),
                resolved_at: None,
                hints_json: None,
                auto_accepted: false,
                note_type: Some("capture".into()),
                frontmatter_json: None,
                schema_status: None,
                issues_json: None,
                model: Some("local-dev".into()),
                prompt_hint: Some("seeded for local review testing".into()),
                summary: None,
                session_id: None,
                base_snapshot_id: None,
                sealed_under: remstow_db::proposals::SEALED_UNDER_CONTENT.into(),
            },
        )
        .await?;

    Ok(proposal_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use remstow_db::pool::test_pool;

    /// An unlocked vault with one account and one MCP pairing (a proposal's
    /// `pairing_id` is an FK, so the pairing has to exist to seed one).
    async fn fixture() -> (Engine, KeyHolder, String, String, tempfile::TempDir) {
        let engine = Engine::without_sink(test_pool().await);
        let account = crate::test_support::new_account(&engine).await;
        let (pairing, _bearer) = engine
            .create_pairing(
                &account,
                remstow_engine::PairingCreateInput {
                    label: "test".into(),
                    wrapped_content_key: "x".into(),
                    pairing_key: "y".into(),
                    ttl_days: None,
                },
            )
            .await
            .expect("pairing");

        let keys = KeyHolder::new();
        keys.adopt(zeroize::Zeroizing::new([1u8; 32]));
        (
            engine,
            keys,
            account,
            pairing.pairing_id,
            tempfile::tempdir().expect("temp dir"),
        )
    }

    /// Seal a body under the proposal AD and queue it, the way an agent would.
    async fn queue_new_note_proposal(
        engine: &Engine,
        keys: &KeyHolder,
        account: &str,
        pairing_id: &str,
        body: &str,
    ) -> String {
        queue_proposal(engine, keys, account, pairing_id, body, None, None).await
    }

    /// Queue a new-note proposal that names where it wants to land, the way
    /// `propose_note` does when the agent passes a `path`.
    async fn queue_new_note_proposal_at(
        engine: &Engine,
        keys: &KeyHolder,
        account: &str,
        pairing_id: &str,
        body: &str,
        path: &str,
        frontmatter_json: Option<serde_json::Value>,
    ) -> String {
        queue_proposal_full(
            engine,
            keys,
            account,
            pairing_id,
            body,
            None,
            frontmatter_json,
            None,
            Some(path),
        )
        .await
    }

    /// Queue a proposal against an existing note, with an agent-proposed
    /// frontmatter block.
    async fn queue_edit_proposal(
        engine: &Engine,
        keys: &KeyHolder,
        account: &str,
        pairing_id: &str,
        body: &str,
        target: &str,
        frontmatter_json: Option<serde_json::Value>,
    ) -> String {
        queue_proposal(
            engine,
            keys,
            account,
            pairing_id,
            body,
            Some(target),
            frontmatter_json,
        )
        .await
    }

    async fn queue_proposal(
        engine: &Engine,
        keys: &KeyHolder,
        account: &str,
        pairing_id: &str,
        body: &str,
        target_note_id: Option<&str>,
        frontmatter_json: Option<serde_json::Value>,
    ) -> String {
        queue_proposal_with_base(
            engine,
            keys,
            account,
            pairing_id,
            body,
            target_note_id,
            frontmatter_json,
            None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn queue_proposal_with_base(
        engine: &Engine,
        keys: &KeyHolder,
        account: &str,
        pairing_id: &str,
        body: &str,
        target_note_id: Option<&str>,
        frontmatter_json: Option<serde_json::Value>,
        base_snapshot_id: Option<&str>,
    ) -> String {
        queue_proposal_full(
            engine,
            keys,
            account,
            pairing_id,
            body,
            target_note_id,
            frontmatter_json,
            base_snapshot_id,
            None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn queue_proposal_full(
        engine: &Engine,
        keys: &KeyHolder,
        account: &str,
        pairing_id: &str,
        body: &str,
        target_note_id: Option<&str>,
        frontmatter_json: Option<serde_json::Value>,
        base_snapshot_id: Option<&str>,
        path: Option<&str>,
    ) -> String {
        let proposal_id = remstow_core::new_proposal_id();
        let ad = ad_for_proposal(&proposal_id, pairing_id);
        let ciphertext = keys
            .with_key(|k| encrypt_envelope(body.as_bytes(), k, &ad))
            .unwrap()
            .unwrap();
        let row = ProposalRow {
            proposal_id: proposal_id.clone(),
            account_id: account.to_string(),
            target_note_id: target_note_id.map(str::to_string),
            path: path.map(str::to_string),
            pairing_id: pairing_id.to_string(),
            body_ciphertext: ciphertext,
            nonce: String::new(),
            associated_data: String::new(),
            status: ProposalStatus::Pending,
            resolution_reason_ciphertext: None,
            created_at: crate::commands::now_iso(),
            resolved_at: None,
            hints_json: None,
            auto_accepted: false,
            note_type: Some("capture".into()),
            frontmatter_json: frontmatter_json.map(|v| v.to_string()),
            schema_status: None,
            issues_json: None,
            model: None,
            prompt_hint: None,
            summary: None,
            session_id: None,
            base_snapshot_id: base_snapshot_id.map(str::to_string),
            sealed_under: remstow_db::proposals::SEALED_UNDER_CONTENT.into(),
        };
        engine.create_proposal(account, &row).await.unwrap();
        proposal_id
    }

    /// The flat shape the frontend actually checks for.
    ///
    /// Before this was untagged the JSON was `{"body":{"body":"…"}}`, so
    /// `typeof res.body === "string"` was always false and every proposal in the
    /// queue rendered as unreadable.
    #[test]
    fn proposal_body_serialises_flat() {
        let ok = serde_json::to_value(ProposalBody::Body {
            body: "review me".into(),
        })
        .unwrap();
        assert_eq!(ok["body"], "review me");
        assert!(ok["body"].is_string(), "must be flat, not nested");

        let bad = serde_json::to_value(ProposalBody::DecryptError {
            decrypt_error: "wrong key".into(),
        })
        .unwrap();
        assert_eq!(bad["decryptError"], "wrong key");
        assert!(bad.get("body").is_none());
    }

    /// Pins the wire shape against `crates/remstow-server/src/wire.rs`'s
    /// `Proposal`. See the note on `NoteMetadata` in `commands/vault.rs`: these
    /// are two definitions of one contract, and camelCase here made every
    /// `proposal_id` in the review queue `undefined`.
    #[test]
    fn proposal_wire_keys_match_the_server_wire() {
        let row = ProposalRow {
            proposal_id: "p1".into(),
            account_id: "a".into(),
            target_note_id: None,
            path: None,
            pairing_id: "pair".into(),
            body_ciphertext: "c".into(),
            nonce: String::new(),
            associated_data: String::new(),
            status: ProposalStatus::Pending,
            resolution_reason_ciphertext: None,
            created_at: "2026-01-01T00:00:00Z".into(),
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
            base_snapshot_id: None,
            sealed_under: remstow_db::proposals::SEALED_UNDER_CONTENT.into(),
        };
        let value = serde_json::to_value(ProposalWire::from(&row)).unwrap();
        let mut keys: Vec<&str> = value
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        // Optional fields that are `None` are skipped, exactly as the server
        // skips them: absent means "not supplied", not "empty".
        assert_eq!(
            keys,
            [
                "associated_data",
                "auto_accepted",
                "body_ciphertext",
                "created_at",
                "nonce",
                "pairing_id",
                "proposal_id",
                "resolution_reason_ciphertext",
                "resolved_at",
                "status",
                "target_note_id",
                "type",
            ]
        );

        // Hints ride along when the propose path computed any; the review
        // surface's side-by-side affordance hangs off them.
        let mut hinted = row.clone();
        hinted.hints_json = Some(r#"[{"kind":"overlap","similar_notes":[]}]"#.into());
        let value = serde_json::to_value(ProposalWire::from(&hinted)).unwrap();
        assert_eq!(value["hints"][0]["kind"], "overlap");
    }

    /// The review UI asks for `"pending"` or `"resolved"`. A hand-rolled match
    /// on the four row statuses did not know `"resolved"` and fell through to
    /// "all", so the History tab listed pending proposals too.
    #[tokio::test]
    async fn the_resolved_filter_excludes_pending_proposals() {
        let (engine, keys, account, pairing, _dir) = fixture().await;
        let pending =
            queue_new_note_proposal(&engine, &keys, &account, &pairing, "still waiting").await;
        let done = queue_new_note_proposal(&engine, &keys, &account, &pairing, "decided").await;
        reject_proposal(&engine, &account, &done).await.unwrap();

        let resolved = list_proposals(&engine, &account, Some("resolved"))
            .await
            .unwrap();
        let ids: Vec<&str> = resolved.iter().map(|p| p.proposal_id.as_str()).collect();
        assert_eq!(ids, vec![done.as_str()], "resolved must exclude pending");

        let still_pending = list_proposals(&engine, &account, Some("pending"))
            .await
            .unwrap();
        let ids: Vec<&str> = still_pending
            .iter()
            .map(|p| p.proposal_id.as_str())
            .collect();
        assert_eq!(ids, vec![pending.as_str()]);

        // No filter still means everything.
        assert_eq!(
            list_proposals(&engine, &account, None).await.unwrap().len(),
            2
        );
    }

    #[tokio::test]
    async fn a_proposal_body_decrypts_under_the_proposal_ad() {
        let (engine, keys, account, pairing, _dir) = fixture().await;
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
        let (engine, keys, account, pairing, _dir) = fixture().await;
        let pid = queue_new_note_proposal(&engine, &keys, &account, &pairing, "sealed").await;

        // A different key: the body cannot open, and that must render, not throw.
        let other = KeyHolder::new();
        other.adopt(zeroize::Zeroizing::new([2u8; 32]));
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
        let (engine, keys, account, pairing, dir) = fixture().await;
        let pid =
            queue_new_note_proposal(&engine, &keys, &account, &pairing, "the reviewed body").await;

        let note_id = accept_proposal(
            &engine,
            &keys,
            dir.path(),
            &account,
            &pid,
            AcceptInput {
                path: None,
                body: "the reviewed body".into(),
                frontmatter: None,
                note_type: None,
            },
        )
        .await
        .unwrap();

        // The committed note reads back under the snapshot AD, and the proposal
        // is no longer pending.
        let read =
            crate::commands::notes::read_body(&engine, &keys, dir.path(), &account, &note_id)
                .await
                .unwrap();
        assert_eq!(read.body, "the reviewed body");

        let resolved = engine.get_proposal(&account, &pid).await.unwrap().unwrap();
        assert_eq!(resolved.status, ProposalStatus::Accepted);
    }

    /// A proposal that named its destination lands *there*.
    ///
    /// The proposals table had no path column at all, so the destination an
    /// agent asked for was read at propose time (to check the folder was
    /// shared, and to decide auto-accept) and then discarded. Accept fell back
    /// to naming the note after its frontmatter title -- so a proposal with no
    /// title materialised as "Untitled" at the vault root, and one with a title
    /// landed at the root under that name. The trusted-folder auto-accept route
    /// files the note itself and so looked correct; everything that reached the
    /// review queue lost its path, which is every relay proposal (a sealed
    /// payload can never auto-accept).
    #[tokio::test]
    async fn accepting_files_a_new_note_at_its_proposed_path() {
        let (engine, keys, account, pairing, dir) = fixture().await;
        let pid = queue_new_note_proposal_at(
            &engine,
            &keys,
            &account,
            &pairing,
            "the reviewed body",
            "work/notes/mcp-connection-test",
            None,
        )
        .await;

        let note_id = accept_proposal(
            &engine,
            &keys,
            dir.path(),
            &account,
            &pid,
            AcceptInput {
                path: None,
                body: "the reviewed body".into(),
                frontmatter: None,
                note_type: None,
            },
        )
        .await
        .unwrap();

        let path = crate::commands::notes::note_path_for(&engine, &account, &note_id)
            .await
            .unwrap();
        assert_eq!(path, "work/notes/mcp-connection-test");
        // Not just indexed there -- actually written there, folders and all.
        assert!(
            remstow_files::note_exists(dir.path(), "work/notes/mcp-connection-test"),
            "the file should exist at the proposed path"
        );
        assert_eq!(
            remstow_files::read_note(dir.path(), &path).unwrap().body,
            "the reviewed body"
        );
    }

    /// The proposed path wins over the frontmatter title. The title names the
    /// note; the path says where it goes, and an agent that specified one is
    /// being explicit about the folder.
    #[tokio::test]
    async fn a_proposed_path_beats_the_frontmatter_title() {
        let (engine, keys, account, pairing, dir) = fixture().await;
        let pid = queue_new_note_proposal_at(
            &engine,
            &keys,
            &account,
            &pairing,
            "body",
            "captures/inbox-item",
            Some(serde_json::json!({"title": "A Title At The Root"})),
        )
        .await;

        let note_id = accept_proposal(
            &engine,
            &keys,
            dir.path(),
            &account,
            &pid,
            AcceptInput {
                path: None,
                body: "body".into(),
                frontmatter: None,
                note_type: None,
            },
        )
        .await
        .unwrap();

        let path = crate::commands::notes::note_path_for(&engine, &account, &note_id)
            .await
            .unwrap();
        assert_eq!(path, "captures/inbox-item");
    }

    /// A proposal path is remote input once a relay is in the loop, and accept
    /// is what turns it into a filesystem path. A traversal segment must be
    /// refused rather than written outside the vault.
    ///
    /// `propose_note` validates the path when the proposal is made, but that
    /// check runs on the machine that took the proposal -- for a relay proposal
    /// that is the relay, not this desktop. The last-mile guard in
    /// `note_file_path` (every component must be `Normal`) is the one that has
    /// to hold, so it is the one pinned here.
    #[tokio::test]
    async fn a_traversing_proposed_path_is_refused_not_written() {
        let (engine, keys, account, pairing, dir) = fixture().await;
        let pid = queue_new_note_proposal_at(
            &engine,
            &keys,
            &account,
            &pairing,
            "body",
            "../../escaped",
            None,
        )
        .await;

        let result = accept_proposal(
            &engine,
            &keys,
            dir.path(),
            &account,
            &pid,
            AcceptInput {
                path: None,
                body: "body".into(),
                frontmatter: None,
                note_type: None,
            },
        )
        .await;

        assert!(result.is_err(), "a traversing path must not be accepted");
        // Nothing escaped, and nothing was left behind inside the vault either.
        assert!(!dir.path().parent().unwrap().join("escaped.md").exists());
        let notes = engine.list_notes(&account, false).await.unwrap();
        assert!(notes.is_empty(), "no note row should survive the failure");
        let still = engine.get_proposal(&account, &pid).await.unwrap().unwrap();
        assert_eq!(
            still.status,
            ProposalStatus::Pending,
            "a refused accept leaves the proposal for the reviewer"
        );
    }

    /// No proposed path still falls back to the title, then to Untitled --
    /// the behaviour that was correct before, and the only thing available for
    /// a proposal that genuinely did not name a destination.
    #[tokio::test]
    async fn a_pathless_proposal_still_falls_back_to_its_title() {
        let (engine, keys, account, pairing, dir) = fixture().await;
        let pid = queue_proposal(
            &engine,
            &keys,
            &account,
            &pairing,
            "body",
            None,
            Some(serde_json::json!({"title": "named by title"})),
        )
        .await;

        let note_id = accept_proposal(
            &engine,
            &keys,
            dir.path(),
            &account,
            &pid,
            AcceptInput {
                path: None,
                body: "body".into(),
                frontmatter: None,
                note_type: None,
            },
        )
        .await
        .unwrap();

        let path = crate::commands::notes::note_path_for(&engine, &account, &note_id)
            .await
            .unwrap();
        assert_eq!(path, "named by title");
    }

    /// The reviewer's edited body is what gets committed, not the agent's
    /// original — the whole point of a review queue.
    #[tokio::test]
    async fn accepting_commits_the_edited_body_not_the_proposed_one() {
        let (engine, keys, account, pairing, dir) = fixture().await;
        let pid =
            queue_new_note_proposal(&engine, &keys, &account, &pairing, "what the agent wrote")
                .await;

        let note_id = accept_proposal(
            &engine,
            &keys,
            dir.path(),
            &account,
            &pid,
            AcceptInput {
                path: None,
                body: "what the human decided".into(),
                frontmatter: None,
                note_type: None,
            },
        )
        .await
        .unwrap();

        let read =
            crate::commands::notes::read_body(&engine, &keys, dir.path(), &account, &note_id)
                .await
                .unwrap();
        assert_eq!(read.body, "what the human decided");
    }

    /// The reviewer's frontmatter is what lands — on the FILE, with the index
    /// mirroring it. The first cut put frontmatter in the index only, and the
    /// next reconcile rewrote the index from the file, quietly deleting what
    /// the reviewer had settled.
    #[tokio::test]
    async fn accepting_applies_the_reviewers_frontmatter_to_the_file() {
        let (engine, keys, account, pairing, dir) = fixture().await;
        let pid = queue_proposal(
            &engine,
            &keys,
            &account,
            &pairing,
            "the reviewed body",
            None,
            Some(serde_json::json!({"title": "agent title", "tags": ["agent"]})),
        )
        .await;

        let note_id = accept_proposal(
            &engine,
            &keys,
            dir.path(),
            &account,
            &pid,
            AcceptInput {
                path: None,
                body: "the reviewed body".into(),
                frontmatter: Some(serde_json::json!({"title": "human title", "tags": ["human"]})),
                note_type: None,
            },
        )
        .await
        .unwrap();

        // The file is named for the reviewer's title and holds the
        // reviewer's frontmatter.
        let path = crate::commands::notes::note_path_for(&engine, &account, &note_id)
            .await
            .unwrap();
        assert!(path.contains("human title"), "file named {path}");
        let file = remstow_files::read_note(dir.path(), &path).unwrap();
        assert_eq!(
            file.frontmatter.get("tags").unwrap(),
            serde_json::json!(["human"])
        );

        // The index says what the file says, so the next reconcile finds
        // nothing to change.
        let row = engine.list_notes(&account, false).await.unwrap()[0].clone();
        let indexed = serde_json::from_str::<serde_json::Value>(&row.frontmatter).unwrap();
        assert_eq!(indexed["title"], "human title");
        assert_eq!(indexed["tags"], serde_json::json!(["human"]));
        assert_eq!(indexed["type"], "capture");
        // The stamp rides along: agent-created notes are stamped from the
        // first byte, and the index mirrors the file that carries it.
        assert!(indexed.get("remstow-id").is_some());
    }

    /// A stale proposal reaches the queue with the stale-read hint attached,
    /// and a fresh one arrives clean: the verdict rides the same hint shape
    /// the hosted route projected, so the queue's "conflicted" badge and the
    /// body's warning line light up on the desktop path too.
    #[tokio::test]
    async fn list_proposals_projects_the_stale_read_verdict() {
        let (engine, keys, account, pairing, dir) = fixture().await;
        let meta = crate::commands::notes::create_note(
            &engine,
            &keys,
            dir.path(),
            &account,
            crate::commands::notes::CreateNoteInput {
                note_type: "capture".into(),
                body: Some("the agent read this".into()),
                path: None,
                frontmatter: None,
            },
        )
        .await
        .unwrap();
        // The head the agent read at proposal time.
        let head_at_read = engine
            .get_head_snapshot(&account, &meta.note_id)
            .await
            .unwrap()
            .expect("a created note has a head snapshot");
        let stale = queue_proposal_with_base(
            &engine,
            &keys,
            &account,
            &pairing,
            "built on the old copy",
            Some(&meta.note_id),
            None,
            Some(&head_at_read.snapshot_id),
        )
        .await;
        // Content moves on -- the editor's save path materialises a new head.
        crate::commands::notes::patch_body(
            &engine,
            &keys,
            dir.path(),
            &account,
            &meta.note_id,
            crate::commands::notes::PatchBodyInput {
                body: "edited after the agent read".into(),
                previous_snapshot_id: head_at_read.snapshot_id.clone(),
                op_count: head_at_read.op_count,
                force: false,
            },
        )
        .await
        .unwrap();
        let head_now = engine
            .get_head_snapshot(&account, &meta.note_id)
            .await
            .unwrap()
            .expect("the edit materialised a new head");
        assert_ne!(head_now.snapshot_id, head_at_read.snapshot_id);
        // A second proposal recorded against the CURRENT head: fresh.
        let fresh = queue_proposal_with_base(
            &engine,
            &keys,
            &account,
            &pairing,
            "built on the current copy",
            Some(&meta.note_id),
            None,
            Some(&head_now.snapshot_id),
        )
        .await;

        let queue = list_proposals(&engine, &account, Some("pending"))
            .await
            .unwrap();
        let stale_wire = queue.iter().find(|p| p.proposal_id == stale).unwrap();
        let fresh_wire = queue.iter().find(|p| p.proposal_id == fresh).unwrap();

        let stale_hints = stale_wire.hints.clone().unwrap();
        assert!(
            stale_hints
                .iter()
                .any(|h| h["kind"] == "stale_read" && h.get("changed_paragraph_id").is_none()),
            "stale proposal must carry the whole-note stale_read hint"
        );
        // A fresh proposal carries no hint at all -- not even an empty array,
        // which the surface reads as "checked, nothing found".
        assert!(fresh_wire.hints.is_none());
    }

    /// On an edit, the reviewer's frontmatter merges over what the file holds:
    /// keys they set are updated, keys they never saw survive. Replacing the
    /// block wholesale would destroy frontmatter the app does not model.
    #[tokio::test]
    async fn accepting_an_edit_merges_frontmatter_over_the_file() {
        let (engine, keys, account, pairing, dir) = fixture().await;
        let meta = crate::commands::notes::create_note(
            &engine,
            &keys,
            dir.path(),
            &account,
            crate::commands::notes::CreateNoteInput {
                note_type: "capture".into(),
                body: Some("before the edit".into()),
                path: None,
                frontmatter: Some(serde_json::json!({"source": "file-sync", "tags": ["old"]})),
            },
        )
        .await
        .unwrap();
        let pid = queue_edit_proposal(
            &engine,
            &keys,
            &account,
            &pairing,
            "after the edit",
            &meta.note_id,
            Some(serde_json::json!({"tags": ["old"]})),
        )
        .await;

        accept_proposal(
            &engine,
            &keys,
            dir.path(),
            &account,
            &pid,
            AcceptInput {
                path: None,
                body: "after the edit".into(),
                frontmatter: Some(serde_json::json!({"tags": ["reviewed"]})),
                note_type: None,
            },
        )
        .await
        .unwrap();

        let path = crate::commands::notes::note_path_for(&engine, &account, &meta.note_id)
            .await
            .unwrap();
        let file = remstow_files::read_note(dir.path(), &path).unwrap();
        assert_eq!(
            file.frontmatter.get("tags").unwrap(),
            serde_json::json!(["reviewed"])
        );
        // The key the reviewer never saw survives.
        assert_eq!(
            file.frontmatter.get("source").unwrap(),
            serde_json::json!("file-sync")
        );
        // And the index mirrors the merged file.
        let row = engine
            .get_note(&account, &meta.note_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&row.frontmatter).unwrap(),
            serde_json::Value::Object(file.frontmatter.to_json())
        );
    }

    /// Accepting from the queue sends no frontmatter, so an agent's stale copy
    /// cannot regress frontmatter the reviewer was never shown.
    #[tokio::test]
    async fn accepting_an_edit_without_frontmatter_leaves_the_file_alone() {
        let (engine, keys, account, pairing, dir) = fixture().await;
        let meta = crate::commands::notes::create_note(
            &engine,
            &keys,
            dir.path(),
            &account,
            crate::commands::notes::CreateNoteInput {
                note_type: "capture".into(),
                body: Some("before".into()),
                path: None,
                frontmatter: Some(serde_json::json!({"tags": ["keep-me"]})),
            },
        )
        .await
        .unwrap();
        let pid = queue_edit_proposal(
            &engine,
            &keys,
            &account,
            &pairing,
            "after",
            &meta.note_id,
            Some(serde_json::json!({"tags": ["stale-agent-copy"]})),
        )
        .await;

        accept_proposal(
            &engine,
            &keys,
            dir.path(),
            &account,
            &pid,
            AcceptInput {
                path: None,
                body: "after".into(),
                frontmatter: None,
                note_type: None,
            },
        )
        .await
        .unwrap();

        let path = crate::commands::notes::note_path_for(&engine, &account, &meta.note_id)
            .await
            .unwrap();
        let file = remstow_files::read_note(dir.path(), &path).unwrap();
        assert_eq!(
            file.frontmatter.get("tags").unwrap(),
            serde_json::json!(["keep-me"])
        );
    }

    #[tokio::test]
    async fn rejecting_resolves_the_proposal_without_committing_a_note() {
        let (engine, keys, account, pairing, _dir) = fixture().await;
        let pid = queue_new_note_proposal(&engine, &keys, &account, &pairing, "no thanks").await;

        reject_proposal(&engine, &account, &pid).await.unwrap();
        let resolved = engine.get_proposal(&account, &pid).await.unwrap().unwrap();
        assert_eq!(resolved.status, ProposalStatus::Rejected);
        assert!(engine.list_notes(&account, false).await.unwrap().is_empty());
    }
}
