//! Bridges: approval, authentication, and what a bridge may read.
//!
//! The flow, and who can see what:
//!
//! 1. A bridge posts its X25519 public key. The engine computes the key's
//!    fingerprint and returns a request id and a poll secret (stored hashed).
//! 2. The person types the fingerprint into the signed-in browser, which
//!    fetches the pending request, recomputes the fingerprint itself, seals
//!    the shared key to the public key, and approves. The engine records the
//!    bridge with that wrap; it cannot open it.
//! 3. The bridge polls with its secret and collects its token, once.
//!
//! A bridge then reads only live notes whose level lets agents read them, and
//! only heads sealed under a shared key.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use sha2::{Digest, Sha256};
use superstow_crypto::{
    bridge_wrap, generate_pairing_bearer, random_secret, verify_pairing_bearer,
};
use superstow_db::{
    bridges::{self, BridgeRequestRow, BridgeRow, SharedHeadRow},
    sealed::{self, SealedNoteRow},
    DbError,
};
use time::Duration;

use crate::error::{EngineError, EngineResult};
use crate::events::EventBatch;
use crate::proposals::proposal_event;
use crate::{now_iso, Engine};

/// Why a request's approval was refused: the plan connects no more bridges.
pub const BRIDGE_LIMIT: &str = "bridge_limit";
/// Why a request's approval was refused: the bridge was connected to another
/// account before.
pub const OTHER_ACCOUNT: &str = "other_account";
/// How long a request waits for approval.
pub const REQUEST_LIFETIME_MINUTES: i64 = 10;
const LABEL_MAX_CHARS: usize = 64;
/// Auto-accepted bridge writes allowed per rolling hour when a bridge has no
/// explicit `auto_accept_hourly_cap`.
const DEFAULT_AUTO_ACCEPT_HOURLY_CAP: i64 = 240;

/// What a bridge learns when it polls.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PollOutcome {
    /// Still waiting; `blocked_reason` says why its last approval was refused,
    /// if one was.
    Pending {
        blocked_reason: Option<String>,
    },
    /// Approved: the token, handed over this once.
    Approved {
        token: String,
    },
    Expired,
}

/// A new request and the secret only its bridge holds.
#[derive(Debug, Clone)]
pub struct NewRequest {
    pub row: BridgeRequestRow,
    pub poll_secret: String,
    /// The bridge was connected before, to an account that has been deleted.
    pub account_gone: bool,
}

fn hash_secret(secret: &str) -> String {
    hex::encode(Sha256::digest(secret.as_bytes()))
}

fn decode_public_key(public_key: &str) -> EngineResult<[u8; 32]> {
    URL_SAFE_NO_PAD
        .decode(public_key)
        .ok()
        .and_then(|v| v.try_into().ok())
        .ok_or_else(|| EngineError::invalid_input("public_key must be 32 bytes, base64url"))
}

/// The fingerprint of a stored public key, or `None` if it is malformed.
pub fn fingerprint_of(public_key: &str) -> Option<String> {
    decode_public_key(public_key)
        .ok()
        .map(|k| bridge_wrap::fingerprint(&k))
}

fn validate_label(label: &str) -> EngineResult<()> {
    let n = label.chars().count();
    if n == 0 || n > LABEL_MAX_CHARS || label.chars().any(char::is_control) {
        return Err(EngineError::invalid_input(format!(
            "label must be 1 to {LABEL_MAX_CHARS} printable characters"
        )));
    }
    Ok(())
}

/// A name the person gave a bridge: trimmed, then held to the same rules as
/// the label a bridge asks with.
fn clean_label(label: &str) -> EngineResult<String> {
    let label = label.trim();
    validate_label(label)?;
    Ok(label.to_string())
}

fn expiry_from_now() -> String {
    crate::iso_in(Duration::minutes(REQUEST_LIFETIME_MINUTES))
}

impl Engine {
    /// A bridge asks to be approved. Unauthenticated: the caller rate-limits.
    /// `source_ip` is shown on the approve page while the request waits.
    ///
    /// `previous_bridge` is the id it was last connected under: the request then
    /// waits for that account alone. A disconnected bridge keeps its row for as
    /// long as its account lasts, so an id with no row means the account is gone.
    /// It is named by that id, never by account number, so that this cannot be
    /// used to find out which account numbers exist.
    pub async fn create_bridge_request(
        &self,
        public_key: &str,
        label: &str,
        previous_bridge: Option<&str>,
        source_ip: Option<&str>,
    ) -> EngineResult<NewRequest> {
        let key = decode_public_key(public_key)?;
        validate_label(label)?;
        let account_id = match previous_bridge {
            Some(id) => {
                crate::validation::validate_client_id(id, "previous_bridge")?;
                bridges::get_bridge(&self.db, id)
                    .await?
                    .map(|b| b.account_id)
            }
            None => None,
        };
        let account_gone = previous_bridge.is_some() && account_id.is_none();
        let now = now_iso();
        // Old requests go here rather than on a timer: requests are rare, and
        // this keeps the table bounded by what was made in the last ten minutes.
        bridges::purge_expired_requests(&self.db, &now).await?;
        let poll_secret = random_secret();
        let row = BridgeRequestRow {
            request_id: format!("breq_{}", random_secret()[..20].to_ascii_lowercase()),
            public_key: public_key.to_string(),
            fingerprint: bridge_wrap::fingerprint(&key),
            label: label.to_string(),
            poll_secret_hash: hash_secret(&poll_secret),
            status: "pending".into(),
            account_id,
            pairing_id: None,
            created_at: now,
            expires_at: expiry_from_now(),
            source_ip: source_ip.map(str::to_string),
            blocked_reason: None,
        };
        bridges::insert_request(&self.db, &row).await?;
        Ok(NewRequest {
            row,
            poll_secret,
            account_gone,
        })
    }

    /// The bridge checks on its request with the secret only it holds. When
    /// approved, its token is minted and handed over exactly once.
    pub async fn poll_bridge_request(
        &self,
        request_id: &str,
        poll_secret: &str,
    ) -> EngineResult<PollOutcome> {
        let row = bridges::get_request(&self.db, request_id)
            .await?
            .ok_or_else(|| EngineError::not_found("no such request"))?;
        let given = hash_secret(poll_secret);
        // Constant-time: the secret is the only thing proving this is the
        // bridge that asked.
        let matches = given.len() == row.poll_secret_hash.len()
            && given
                .bytes()
                .zip(row.poll_secret_hash.bytes())
                .fold(0u8, |acc, (a, b)| acc | (a ^ b))
                == 0;
        if !matches {
            return Err(EngineError::not_found("no such request"));
        }
        let now = now_iso();
        if row.expires_at <= now && row.status != "collected" {
            return Ok(PollOutcome::Expired);
        }
        match row.status.as_str() {
            "pending" => Ok(PollOutcome::Pending {
                blocked_reason: row.blocked_reason,
            }),
            "collected" => Err(EngineError::conflict(
                "this request's token was already collected",
                serde_json::Value::Null,
            )),
            "approved" => {
                let pairing_id = row
                    .pairing_id
                    .ok_or_else(|| EngineError::not_found("no such request"))?;
                let (token, hash) = generate_pairing_bearer(&pairing_id);
                let mut tx = self.begin().await?;
                let moved = bridges::transition_request(
                    &mut *tx,
                    request_id,
                    "approved",
                    "collected",
                    None,
                    None,
                    &now,
                )
                .await?;
                let set = bridges::set_token_once(&mut *tx, &pairing_id, &hash).await?;
                if !moved || !set {
                    return Err(EngineError::conflict(
                        "this request's token was already collected",
                        serde_json::Value::Null,
                    ));
                }
                tx.commit().await.map_err(DbError::from)?;
                Ok(PollOutcome::Approved { token })
            }
            _ => Ok(PollOutcome::Expired),
        }
    }

    /// Pending requests with this fingerprint, for the signed-in browser to
    /// check against what the bridge printed.
    pub async fn find_bridge_requests(
        &self,
        fingerprint: &str,
    ) -> EngineResult<Vec<BridgeRequestRow>> {
        Ok(bridges::pending_by_fingerprint(&self.db, fingerprint, &now_iso()).await?)
    }

    /// Approve a request for this account, with the shared key the browser
    /// sealed to the bridge's public key. The wrap must be for the account's
    /// current shared key version. The browser chooses the bridge's id: its
    /// sealed list of approved bridges names the bridge before this is sent.
    /// `label` is the name the person gave it; `None` keeps the one the bridge
    /// asked with. `origin` is the approving tab's client id: every other tab
    /// is told a bridge connected, and that one is not told what it did.
    #[allow(clippy::too_many_arguments)]
    pub async fn approve_bridge_request(
        &self,
        account_id: &str,
        request_id: &str,
        bridge_id: &str,
        wrapped_shared_key: &str,
        shared_key_version: i64,
        label: Option<&str>,
        origin: Option<&str>,
    ) -> EngineResult<BridgeRow> {
        crate::validation::validate_client_id(bridge_id, "bridge_id")?;
        let label = label.map(clean_label).transpose()?;
        if !bridge_id.starts_with("pair_") {
            return Err(EngineError::invalid_input("bridge_id is malformed"));
        }
        if wrapped_shared_key.is_empty() || wrapped_shared_key.len() > 4096 {
            return Err(EngineError::invalid_input(
                "wrapped_shared_key is malformed",
            ));
        }
        let now = now_iso();
        let mut tx = self.begin().await?;
        let current = bridges::shared_key_version(&mut *tx, account_id).await?;
        if current != shared_key_version {
            return Err(EngineError::conflict(
                "the shared key changed; approve again",
                serde_json::json!({ "shared_key_version": current }),
            ));
        }
        let request = bridges::get_request(&mut *tx, request_id)
            .await?
            .ok_or_else(|| EngineError::not_found("no such request"))?;
        if request.status != "pending" || request.expires_at <= now {
            return Err(EngineError::not_found("no such request"));
        }
        if bridges::get_bridge(&mut *tx, bridge_id).await?.is_some() {
            return Err(EngineError::conflict(
                "bridge_id already in use",
                serde_json::Value::Null,
            ));
        }
        // One key, one active row: the browser's pins and rotations go by id, and
        // a second row for a key would hold a wrap nobody can tell from the first.
        if bridges::key_is_connected(&mut *tx, account_id, &request.public_key).await? {
            return Err(EngineError::conflict(
                "this bridge is already connected",
                serde_json::json!({ "already_connected": true }),
            ));
        }
        // The bridge would refuse this account, and the approval would leave a
        // bridge connected here that nothing uses. The request stays pending for
        // its own account, and the bridge is told why it waits.
        if request
            .account_id
            .as_deref()
            .is_some_and(|own| own != account_id)
        {
            bridges::block_request(&mut *tx, request_id, OTHER_ACCOUNT, &now).await?;
            tx.commit().await.map_err(DbError::from)?;
            return Err(EngineError::conflict(
                "this bridge was set up for another account",
                serde_json::json!({ "other_account": true }),
            ));
        }
        // Last, so the plan limit is recorded only for an approval that would
        // otherwise go through: another account, a stale key or a taken id is
        // refused above, whether or not there is room. Nothing else was
        // written, so the request stays pending and the person can make room
        // and approve the same code; the bridge is told why it waits.
        if let Err(refused) = self.check_bridges(&mut tx, account_id).await {
            if matches!(refused, EngineError::QuotaExceeded(_)) {
                bridges::block_request(&mut *tx, request_id, BRIDGE_LIMIT, &now).await?;
                tx.commit().await.map_err(DbError::from)?;
            }
            return Err(refused);
        }
        bridges::insert_bridge(
            &mut *tx,
            &bridges::NewBridge {
                pairing_id: bridge_id,
                account_id,
                label: label.as_deref().unwrap_or(&request.label),
                public_key: &request.public_key,
                wrapped_shared_key,
                shared_key_version,
                now: &now,
            },
        )
        .await?;
        if !bridges::transition_request(
            &mut *tx,
            request_id,
            "pending",
            "approved",
            Some(account_id),
            Some(bridge_id),
            &now,
        )
        .await?
        {
            return Err(EngineError::not_found("no such request"));
        }
        let event = bridge_event("bridge.connected", bridge_id, origin)?;
        let mut events = EventBatch::default();
        events
            .record(&mut tx, account_id, "bridge.connected", event, &now)
            .await?;
        self.commit_and_emit(tx, account_id, events).await?;
        bridges::get_bridge(&self.db, bridge_id)
            .await?
            .ok_or_else(|| EngineError::not_found("bridge not found"))
    }

    /// Drop expired requests (and the source IPs they held), on the
    /// server's maintenance schedule as well as at each new request.
    pub async fn sweep_bridge_requests(&self) -> EngineResult<u64> {
        Ok(bridges::purge_expired_requests(&self.db, &now_iso()).await?)
    }

    pub async fn list_bridges(&self, account_id: &str) -> EngineResult<Vec<BridgeRow>> {
        Ok(bridges::list_bridges(&self.db, account_id).await?)
    }

    /// Rename one of the account's connected bridges: trimmed, 1 to 64
    /// printable characters. Someone else's bridge, or a disconnected one, is
    /// not found.
    pub async fn rename_bridge(
        &self,
        account_id: &str,
        pairing_id: &str,
        label: &str,
    ) -> EngineResult<BridgeRow> {
        let label = clean_label(label)?;
        if !bridges::rename_bridge(&self.db, account_id, pairing_id, &label).await? {
            return Err(EngineError::not_found("bridge not found"));
        }
        bridges::get_bridge(&self.db, pairing_id)
            .await?
            .ok_or_else(|| EngineError::not_found("bridge not found"))
    }

    /// Revoke a bridge. The browser then rotates the shared key, so what the
    /// bridge already holds opens nothing written after. `origin` is the
    /// revoking tab's client id, as for an approval.
    pub async fn revoke_bridge(
        &self,
        account_id: &str,
        pairing_id: &str,
        origin: Option<&str>,
    ) -> EngineResult<()> {
        let now = now_iso();
        let mut tx = self.begin().await?;
        if !bridges::revoke_bridge(&mut *tx, account_id, pairing_id, &now).await? {
            return Err(EngineError::not_found("bridge not found"));
        }
        let event = bridge_event("bridge.disconnected", pairing_id, origin)?;
        let mut events = EventBatch::default();
        events
            .record(&mut tx, account_id, "bridge.disconnected", event, &now)
            .await?;
        self.commit_and_emit(tx, account_id, events).await?;
        Ok(())
    }

    /// Check a bridge's token. Returns the bridge, or not-authenticated for a
    /// token that is malformed, unknown, revoked or wrong. `client_version` is
    /// the version the bridge reported, recorded with its last use; `None`
    /// keeps the one recorded before.
    pub async fn authenticate_bridge(
        &self,
        token: &str,
        client_version: Option<&str>,
    ) -> EngineResult<BridgeRow> {
        let denied = || EngineError::not_authenticated("bridge token not accepted");
        let (pairing_id, _) = token.split_once('.').ok_or_else(denied)?;
        let bridge = bridges::get_bridge(&self.db, pairing_id)
            .await?
            .ok_or_else(denied)?;
        let hash = bridge.bearer_token_hash.as_deref().ok_or_else(denied)?;
        if bridge.revoked_at.is_some() || !verify_pairing_bearer(token, hash, pairing_id) {
            return Err(denied());
        }
        // Best effort: a failed "last used" stamp must not refuse the call.
        let _ = superstow_db::pairings::touch_last_used(
            &self.db,
            pairing_id,
            &now_iso(),
            client_version,
        )
        .await;
        Ok(bridge)
    }

    pub async fn bridge_shared_notes(&self, account_id: &str) -> EngineResult<Vec<SealedNoteRow>> {
        Ok(sealed::list_shared_notes(&self.db, account_id).await?)
    }

    pub async fn bridge_shared_head(
        &self,
        account_id: &str,
        note_id: &str,
    ) -> EngineResult<SharedHeadRow> {
        bridges::shared_head(&self.db, account_id, note_id)
            .await?
            .ok_or_else(|| EngineError::not_found("note not found"))
    }

    /// The key version and sealed metadata of those of `proposal_ids` that are
    /// bridge proposals, by id.
    pub async fn bridge_proposal_seals(
        &self,
        account_id: &str,
        proposal_ids: &[&str],
    ) -> EngineResult<std::collections::HashMap<String, bridges::ProposalSeal>> {
        Ok(bridges::proposal_seals(&self.db, account_id, proposal_ids).await?)
    }

    /// Which key sealed a snapshot, so a reader opens it with the right one.
    pub async fn snapshot_seal_key(&self, snapshot_id: &str) -> EngineResult<i64> {
        Ok(bridges::snapshot_seal_key(&self.db, snapshot_id).await?)
    }

    pub async fn shared_key_version(&self, account_id: &str) -> EngineResult<i64> {
        Ok(bridges::shared_key_version(&self.db, account_id).await?)
    }
}

/* ─────────────────────────────── agent writes ─────────────────────────────── */

/// A bridge's proposal. Everything readable is sealed under the shared key:
/// the body under the proposal's own AD, and the path, frontmatter and summary
/// as one `meta` blob.
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BridgeProposalInput {
    /// Minted by the bridge, so the AD can bind it before anything is sent.
    pub proposal_id: String,
    #[serde(default)]
    pub target_note_id: Option<String>,
    /// The head the agent read. An edit naming an older one goes to review.
    #[serde(default)]
    pub base_snapshot_id: Option<String>,
    pub body: String,
    pub meta: String,
    /// The shared key version everything here is sealed under.
    pub seal_key: i64,
    /// The model's name, readable: provenance, not content. There is no
    /// readable summary or prompt here; those travel sealed in `meta`.
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    /// For a write the bridge believes lands without review: the note itself,
    /// sealed. The server decides; anything that does not qualify is queued.
    #[serde(default)]
    pub apply: Option<BridgeApplyInput>,
    /// A proposal to move or rename the target. It always waits for review, so
    /// this never comes with `apply`.
    #[serde(default, rename = "move")]
    pub is_move: bool,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BridgeApplyInput {
    pub snapshot_id: String,
    /// The new body, sealed under the snapshot AD.
    pub payload: String,
    /// New notes only: the note's id.
    #[serde(default)]
    pub note_id: Option<String>,
    /// The note's sealed metadata: a new note's, or an edit's that changes the
    /// note's frontmatter along with its body.
    #[serde(default)]
    pub note_meta: Option<String>,
    /// An edit's `note_meta` only: the metadata version it replaces. Any other
    /// version means the note changed since the bridge read it, and nothing
    /// lands.
    #[serde(default)]
    pub meta_version: Option<i64>,
}

/// What became of a bridge's proposal.
#[derive(Debug, Clone)]
pub struct BridgeProposalOutcome {
    pub proposal: superstow_db::proposals::ProposalRow,
    /// It landed without review.
    pub applied: bool,
    /// The note it landed in, for a new note.
    pub note_id: Option<String>,
}

const PROVENANCE_MAX_CHARS: usize = 200;

fn bounded(field: &str, value: &Option<String>) -> EngineResult<()> {
    if value.as_deref().is_some_and(|v| {
        v.chars().count() > PROVENANCE_MAX_CHARS || v.chars().any(char::is_control)
    }) {
        return Err(EngineError::invalid_input(format!(
            "{field} must be at most {PROVENANCE_MAX_CHARS} printable characters"
        )));
    }
    Ok(())
}

impl Engine {
    /// Take a bridge's proposal. An edit to a trusted note whose head the agent
    /// read, or a new note the bridge places in a trusted folder, lands at once
    /// (within the bridge's hourly cap, and with paid time or on a server
    /// without plans), recorded as an auto-accepted proposal that can be
    /// undone. Everything else waits in the review queue.
    pub async fn submit_bridge_proposal(
        &self,
        bridge: &BridgeRow,
        input: BridgeProposalInput,
    ) -> EngineResult<BridgeProposalOutcome> {
        use superstow_db::{
            notes::{self, NoteRow},
            proposals::{self, ProposalRow},
            sealed::NoteChange,
            snapshots::{self, SnapshotRow},
            types::Access,
            ProposalStatus,
        };
        let account_id = bridge.account_id.as_str();
        crate::validation::validate_client_id(&input.proposal_id, "proposal_id")?;
        if let Some(id) = &input.target_note_id {
            crate::validation::validate_client_id(id, "target_note_id")?;
        }
        crate::sealed::validate_meta(&input.meta)?;
        crate::sealed::validate_body("body", &input.body)?;
        bounded("model", &input.model)?;
        bounded("session_id", &input.session_id)?;
        if let Some(apply) = &input.apply {
            crate::validation::validate_client_id(&apply.snapshot_id, "snapshot_id")?;
            crate::sealed::validate_body("apply.payload", &apply.payload)?;
            if input.target_note_id.is_none() {
                let id = apply
                    .note_id
                    .as_deref()
                    .ok_or_else(|| EngineError::invalid_input("a new note needs apply.note_id"))?;
                crate::validation::validate_client_id(id, "note_id")?;
                crate::sealed::validate_meta(apply.note_meta.as_deref().unwrap_or(""))?;
            } else if let Some(meta) = &apply.note_meta {
                crate::sealed::validate_meta(meta)?;
                if apply.meta_version.is_none() {
                    return Err(EngineError::invalid_input(
                        "an edit's apply.note_meta needs the apply.meta_version it replaces",
                    ));
                }
            }
        }

        if input.is_move {
            if input.apply.is_some() {
                return Err(EngineError::invalid_input(
                    "a move waits for review; send it without apply",
                ));
            }
            if input.target_note_id.is_none() {
                return Err(EngineError::invalid_input("a move needs a target_note_id"));
            }
        }

        // Read before the transaction opens: it goes through the pool.
        let direct_writes = self.plan(account_id).await?.direct_writes;

        let mut tx = self.begin().await?;
        // Timed and counted under the write lock, so writes that arrive
        // together are counted one after another and cannot pass the cap.
        let now = now_iso();
        let cap = bridge
            .auto_accept_hourly_cap
            .unwrap_or(DEFAULT_AUTO_ACCEPT_HOURLY_CAP);
        let hour_ago = crate::iso_in(-Duration::hours(1));
        let may_land = direct_writes
            && proposals::count_auto_accepted_since(&mut *tx, &bridge.pairing_id, &hour_ago)
                .await?
                < cap;
        let incoming = (input.body.len()
            + input.meta.len()
            + input.apply.as_ref().map_or(0, |a| {
                a.payload.len() + a.note_meta.as_ref().map_or(0, String::len)
            })) as i64;
        self.check_storage(&mut tx, account_id, incoming).await?;
        let version = bridges::shared_key_version(&mut *tx, account_id).await?;
        if input.seal_key != version {
            return Err(EngineError::conflict(
                "the shared key changed; fetch it again",
                serde_json::json!({ "shared_key_version": version }),
            ));
        }
        // A revoked bridge holds this key: nothing it seals is filed, not even to
        // wait for review, until the browser rotates.
        crate::sealed::ensure_rotation_not_owed(
            &mut tx,
            account_id,
            "a disconnected bridge still holds the shared key; try again once it rotates",
        )
        .await?;
        // An edit's target must be one this bridge can see at all.
        let target = match &input.target_note_id {
            Some(id) => {
                let note = sealed::get_note(&mut *tx, account_id, id)
                    .await?
                    .filter(|n| {
                        n.deleted_at.is_none()
                            && n.seal_key == version
                            && matches!(n.access.as_str(), "shared" | "trusted")
                    })
                    .ok_or_else(|| EngineError::not_found("note not found"))?;
                Some(note)
            }
            None => None,
        };

        // A note a bridge created is trusted for edits only once the browser
        // has confirmed its level: until then the bridge's word is all the
        // server has for where it lives.
        let confirmed = match &target {
            Some(note) => sealed::level_confirmed(&mut *tx, account_id, &note.note_id).await?,
            None => false,
        };
        let mut applied = false;
        let mut created_note = None;
        if let (Some(apply), true) = (&input.apply, may_land) {
            match &target {
                Some(note) if note.access == "trusted" && confirmed => {
                    let head =
                        snapshots::get_latest_for_note(&mut *tx, &note.note_id, account_id).await?;
                    let fresh = head.as_ref().map(|h| h.snapshot_id.as_str())
                        == input.base_snapshot_id.as_deref();
                    // The new record lands first, and only over the version the
                    // bridge read: if the person changed the note since, neither
                    // it nor the body lands, and the edit waits for review.
                    let record_landed = match (&apply.note_meta, apply.meta_version) {
                        (Some(meta), Some(expected)) if fresh => sealed::update_note(
                            &mut *tx,
                            account_id,
                            &note.note_id,
                            expected,
                            &NoteChange {
                                meta: Some(meta),
                                access: None,
                                trashed: None,
                                seal_key: None,
                            },
                            &now,
                        )
                        .await?
                        .is_some(),
                        _ => true,
                    };
                    if fresh && record_landed {
                        snapshots::insert_from_agent(
                            &mut *tx,
                            &SnapshotRow {
                                snapshot_id: apply.snapshot_id.clone(),
                                note_id: note.note_id.clone(),
                                payload: apply.payload.clone(),
                                nonce: String::new(),
                                associated_data: String::new(),
                                op_count: head.map_or(0, |h| h.op_count + 1),
                                created_at: now.clone(),
                            },
                            &bridge.pairing_id,
                            input.model.as_deref(),
                        )
                        .await?;
                        notes::touch_updated_at(&mut *tx, &note.note_id, account_id, &now).await?;
                        applied = true;
                    }
                }
                None => {
                    // A new note the bridge places in a trusted folder. The
                    // server cannot see folders; the bridge checked its sealed
                    // copy of the rules. Bounded by the cap above, and filed
                    // unconfirmed until the browser checks the level.
                    let note_id = apply.note_id.clone().unwrap_or_default();
                    if notes::get_by_id(&mut *tx, &note_id, account_id)
                        .await?
                        .is_some()
                    {
                        return Err(EngineError::conflict(
                            "note_id already in use",
                            serde_json::Value::Null,
                        ));
                    }
                    notes::insert(
                        &mut *tx,
                        &NoteRow {
                            note_id: note_id.clone(),
                            account_id: account_id.to_string(),
                            created_at: now.clone(),
                            updated_at: now.clone(),
                            deleted_at: None,
                            origin_pairing_id: Some(bridge.pairing_id.clone()),
                            origin_model: input.model.clone(),
                            origin_prompt_hint: None,
                            origin_session_id: input.session_id.clone(),
                        },
                    )
                    .await?;
                    sealed::update_note(
                        &mut *tx,
                        account_id,
                        &note_id,
                        0,
                        &NoteChange {
                            meta: apply.note_meta.as_deref(),
                            access: Some(Access::Trusted),
                            trashed: None,
                            seal_key: Some(version),
                        },
                        &now,
                    )
                    .await?;
                    sealed::set_level_confirmed(&mut *tx, account_id, &note_id, false).await?;
                    snapshots::insert(
                        &mut *tx,
                        &SnapshotRow {
                            snapshot_id: apply.snapshot_id.clone(),
                            note_id: note_id.clone(),
                            payload: apply.payload.clone(),
                            nonce: String::new(),
                            associated_data: String::new(),
                            op_count: 0,
                            created_at: now.clone(),
                        },
                    )
                    .await?;
                    applied = true;
                    created_note = Some(note_id);
                }
                _ => {}
            }
        }

        let row = ProposalRow {
            proposal_id: input.proposal_id.clone(),
            account_id: account_id.to_string(),
            target_note_id: input.target_note_id.clone(),
            pairing_id: bridge.pairing_id.clone(),
            body_ciphertext: input.body.clone(),
            nonce: String::new(),
            associated_data: String::new(),
            status: if applied {
                ProposalStatus::Accepted
            } else {
                ProposalStatus::Pending
            },
            resolution_reason_ciphertext: None,
            created_at: now.clone(),
            resolved_at: applied.then(|| now.clone()),
            auto_accepted: applied,
            model: input.model.clone(),
            prompt_hint: None,
            session_id: input.session_id.clone(),
            base_snapshot_id: input.base_snapshot_id.clone(),
        };
        proposals::insert(&mut *tx, &row).await.map_err(|_| {
            EngineError::conflict("proposal_id already in use", serde_json::Value::Null)
        })?;
        bridges::set_proposal_seal(&mut *tx, &row.proposal_id, version, &input.meta).await?;
        if input.is_move {
            proposals::set_move(&mut *tx, &row.proposal_id).await?;
        }
        if let Some(note_id) = &created_note {
            proposals::set_created_note(&mut *tx, &row.proposal_id, note_id).await?;
        }

        let event_type = if applied {
            "proposal.resolved"
        } else {
            "proposal.created"
        };
        let payload = proposal_event(event_type, Some(&bridge.pairing_id), &row)?;
        let mut events = EventBatch::default();
        events
            .record(&mut tx, account_id, event_type, payload, &now)
            .await?;
        // A write that landed changed the vault itself: open explorers re-read.
        if applied {
            let changed = serde_json::to_string(&serde_json::json!({ "type": "vault.changed" }))?;
            events
                .record(&mut tx, account_id, "vault.changed", changed, &now)
                .await?;
        }
        self.commit_and_emit(tx, account_id, events).await?;
        Ok(BridgeProposalOutcome {
            proposal: row,
            applied,
            note_id: created_note,
        })
    }
}

/// A `bridge.connected` or `bridge.disconnected` event: the bridge's id and
/// nothing else, for the app's notices to name it by. `origin`, when the
/// change came from a tab, keeps that tab from being told of its own act.
fn bridge_event(kind: &str, bridge_id: &str, origin: Option<&str>) -> EngineResult<String> {
    let mut event = serde_json::json!({ "type": kind, "bridge_id": bridge_id });
    if let Some(origin) = origin {
        event["origin"] = serde_json::json!(origin);
    }
    Ok(serde_json::to_string(&event)?)
}
