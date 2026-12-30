//! Request/response shapes for the HTTP API. Field names match the
//! TypeScript `apps/shell/src/lib/api/types.ts` contract byte-for-byte —
//! these structs are the Rust side of the same wire format.

use serde::{Deserialize, Serialize};
use superstow_db::{
    accounts::AccountRow,
    bridges::{BridgeRow, SharedHeadRow},
    ops::OpRow,
    proposals::ProposalRow,
    sealed::{DocName, SealedNoteRow},
    sessions::SessionRow,
    snapshots::{SealedSnapshot, SnapshotRow},
    types::Access,
    AccountStatus, ProposalStatus,
};

/// The KDF-params wire shape lives in `superstow-engine` (the signup request, the
/// stored JSON, and the login-params response all share it). Re-exported here so
/// existing `crate::wire::KdfParams` references keep working.
pub use superstow_engine::KdfParams;

#[derive(Debug, Clone, Serialize)]
pub struct Account {
    pub account_id: String,
    pub status: AccountStatus,
    pub paid_through_at: Option<String>,
    pub last_login_at: Option<String>,
    pub created_at: String,
    /// The shared key version the browser derives to seal shared notes and
    /// wraps for bridges. Only on `GET /account`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shared_key_version: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Session {
    pub session_id: String,
    pub account_id: String,
    pub created_at: String,
    pub last_seen_at: String,
    pub user_agent: Option<String>,
    pub is_current: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
}

impl Session {
    /// A stored session, and whether it is the one the request came with.
    pub fn of(row: SessionRow, is_current: bool) -> Self {
        Self {
            session_id: row.session_id,
            account_id: row.account_id,
            created_at: row.created_at,
            last_seen_at: row.last_seen_at,
            user_agent: row.user_agent,
            is_current,
            expires_at: row.expires_at,
        }
    }
}

/// The signup request: the engine's [`superstow_engine::SignupInput`] plus the
/// invite code, which is the server's concern alone (the engine never sees
/// it). Optional: a server with no `SIGNUP_INVITE_CODE` ignores it.
#[derive(Debug, Clone, Deserialize)]
pub struct AuthSignupRequest {
    #[serde(flatten)]
    pub input: superstow_engine::SignupInput,
    #[serde(default)]
    pub invite_code: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct AuthSignupResponse {
    pub account: Account,
    pub session: Session,
    pub bearer_token: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AuthLoginParamsQuery {
    pub account_id: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct AuthLoginParamsResponse {
    pub kdf_params: KdfParams,
}

/// One way into the account: the content key wrapped under a key derived
/// with `kdf_params`. The server returns it to the signed-in account and
/// cannot open it.
#[derive(Debug, Clone, Serialize)]
pub struct KeyWrap {
    pub method: superstow_db::key_wraps::WrapMethod,
    pub wrapped_key: String,
    pub kdf_params: KdfParams,
}

#[derive(Debug, Clone, Serialize)]
pub struct ChangePassphraseResponse {
    /// How many other sessions were signed out.
    pub revoked_sessions: u64,
}

// The login request shape is `superstow_engine::LoginInput` (the handler
// deserialises into it directly); it is field-identical to the former
// `AuthLoginRequest`, `remember` included (absent → true).

#[derive(Debug, Clone, Serialize)]
pub struct AuthLoginResponse {
    pub account: Account,
    pub session: Session,
    pub bearer_token: String,
}

/* ─────────────────────── Notes & ops ─────────────────────── */

/// Agent provenance carried on a note's origin or an op — the pairing that
/// authored it, and (optionally) the model, a one-line prompt hint, and the
/// opaque id of the agent run that produced it. Immutable history. Plaintext,
/// routing-visible (same posture as the proposal columns).
#[derive(Debug, Clone, Serialize)]
pub struct AgentProvenance {
    pub pairing_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt_hint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

impl AgentProvenance {
    /// The provenance a row's columns record, or none when no pairing
    /// authored it.
    fn of(
        pairing_id: Option<String>,
        model: Option<String>,
        prompt_hint: Option<String>,
        session_id: Option<String>,
    ) -> Option<Self> {
        pairing_id.map(|pairing_id| Self {
            pairing_id,
            model,
            prompt_hint,
            session_id,
        })
    }
}

/// A note as the web app lists it. Its path, frontmatter and structure are in
/// `meta`, sealed in the browser; the server cannot read them and never sends
/// a readable path. `meta` is `None` only for a placeholder created before its
/// first metadata write, or for a row from before sealing.
#[derive(Debug, Clone, Serialize)]
pub struct NoteRecord {
    pub note_id: String,
    pub meta: Option<String>,
    /// Bumped by every metadata, access or trash change. A write names the
    /// version it read.
    pub meta_version: i64,
    /// The note's effective agent access level, computed in the browser.
    pub access: Access,
    /// Which key sealed the head and `meta`: 0 the content key, n shared key vn.
    pub seal_key: i64,
    pub created_at: String,
    pub updated_at: String,
    pub deleted_at: Option<String>,
    /// The head snapshot, so a client can tell whether a body it holds is
    /// still current. None for a placeholder with no body yet.
    pub head_snapshot_id: Option<String>,
    /// Agent origin, present only when the note was created by an accepted
    /// agent proposal (auto-accept path). Immutable.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<AgentProvenance>,
    /// False for a note a bridge filed until the browser has checked its level
    /// against its sealed path; edits to it wait for review until then.
    pub level_confirmed: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct NoteSnapshot {
    pub note_id: String,
    pub snapshot_id: String,
    pub ciphertext: String,
    /// Which key sealed it: 0 the content key, n shared key version n.
    pub seal_key: i64,
    pub nonce: String,
    pub associated_data: String,
    pub op_count: i64,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct Op {
    pub op_id: String,
    pub note_id: String,
    pub kind: String,
    pub payload_ciphertext: String,
    pub nonce: String,
    pub associated_data: String,
    pub created_at: String,
    /// Agent provenance, present only when the op was introduced by accepting a
    /// proposal. Immutable, append-only history.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provenance: Option<AgentProvenance>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct NoteListQuery {
    /// Accepts "1" or "true"; anything else (or absent) means false.
    #[serde(default)]
    pub include_deleted: Option<String>,
}

impl NoteListQuery {
    pub fn include_deleted_flag(&self) -> bool {
        matches!(self.include_deleted.as_deref(), Some("1") | Some("true"))
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct NoteOpsQuery {
    /// ISO 8601 timestamp. Ops strictly newer than this are returned.
    /// Absent or empty string returns all ops.
    pub since: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct NoteVersionsQuery {
    /// Versions first stored strictly before this time: the `next` of the
    /// page before. Absent starts at the newest.
    pub before: Option<String>,
    /// How many versions one page holds, at most.
    pub limit: Option<usize>,
}

/// One page of a note's history, newest first. The server sends ids and
/// times only; each version is opened in the browser.
#[derive(Debug, Clone, Serialize)]
pub struct NoteVersions {
    pub versions: Vec<NoteVersion>,
    /// Pass as `before` for the next page; absent on the last.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next: Option<String>,
    /// Saves of a note less than this many seconds apart are one editing
    /// session, as the history rule groups them.
    pub session_gap_seconds: i64,
    /// `"free"` or `"paid"`: whose rule keeps these versions. Absent on a
    /// server without plans, which removes none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kept_by: Option<&'static str>,
    /// How many days back that rule keeps versions.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kept_days: Option<i64>,
}

/// One version of a note. Re-seals of one text are one version.
#[derive(Debug, Clone, Serialize)]
pub struct NoteVersion {
    /// The snapshot to open it from (`GET /notes/:id/versions/:snapshot_id`).
    pub snapshot_id: String,
    /// Which text it is: every re-seal of it shares this id.
    pub body_id: String,
    /// When the text was stored.
    pub created_at: String,
    /// The text the note holds now.
    pub current: bool,
    /// The agent whose accepted edit wrote it, when one did.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author: Option<AgentProvenance>,
}

impl From<superstow_db::history::ListedVersion> for NoteVersion {
    fn from(v: superstow_db::history::ListedVersion) -> Self {
        Self {
            snapshot_id: v.snapshot_id,
            body_id: v.body_id,
            created_at: v.created_at,
            current: v.current,
            author: v.author.map(|a| AgentProvenance {
                pairing_id: a.pairing_id,
                model: a.model,
                prompt_hint: None,
                session_id: None,
            }),
        }
    }
}

/* ─────────────────────── Proposals ───────────────────────── */

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ProposalHint {
    StaleRead {
        note_id: String,
        note_path: String,
        /// The paragraph the agent read that moved, when the verdict is
        /// paragraph-level. The snapshot-based derivation is whole-note, so
        /// producers currently omit this; the field survives for the
        /// finer-grained hint it once carried.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        changed_paragraph_id: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize)]
pub struct Proposal {
    pub proposal_id: String,
    pub target_note_id: Option<String>,
    pub pairing_id: String,
    pub body_ciphertext: String,
    pub nonce: String,
    pub associated_data: String,
    pub status: ProposalStatus,
    pub created_at: String,
    pub resolved_at: Option<String>,
    pub resolution_reason_ciphertext: Option<String>,
    /// `None` = hints not yet computed; present = array of hint objects
    /// (empty array means computed and nothing found).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hints: Option<Vec<ProposalHint>>,
    /// `true` when committed by a trusted-folder rule rather than a user
    /// accept. Drives the History "auto-accepted" badge. Defaults to `false`.
    #[serde(default)]
    pub auto_accepted: bool,
    /// Agent provenance (optional): the model that produced it, a one-line hint
    /// of why, and the opaque id of the agent run. Surfaced in History.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt_hint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// Snapshot the agent had read. Absent on a new-note proposal.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_snapshot_id: Option<String>,
    /// 0 for a proposal sealed under the content key; n for one a bridge
    /// sealed under shared key version n.
    #[serde(default)]
    pub seal_key: i64,
    /// A bridge proposal's path, frontmatter and summary, sealed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub meta: Option<String>,
    /// Present on a proposal to move the note, rather than to write one.
    #[serde(rename = "move", skip_serializing_if = "Option::is_none")]
    pub moves: Option<ProposalMove>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ProposalMove {
    /// What undoes an accepted one, sealed by the browser that accepted it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub undo_meta: Option<String>,
}

/* ─────────────────────── Bridges ─────────────────────── */

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BridgeCreateRequest {
    /// The bridge's X25519 public key, base64url without padding.
    pub public_key: String,
    pub label: String,
    /// The id this bridge was last connected under, if it was: only the account
    /// it was connected to may approve it. A bridge from before this names none.
    #[serde(default)]
    pub previous_bridge: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BridgeCreated {
    pub request_id: String,
    /// Shown once; the bridge proves it asked by sending it back.
    pub poll_secret: String,
    pub fingerprint: String,
    pub expires_at: String,
    /// The account `previous_bridge` was connected to has been deleted, so any
    /// account may approve this request.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub account_gone: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BridgePollRequest {
    pub poll_secret: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum BridgePoll {
    /// Still waiting; `blocked_reason` says why its last approval was refused
    /// (`bridge_limit`, `other_account`), if one was.
    Pending {
        #[serde(skip_serializing_if = "Option::is_none")]
        blocked_reason: Option<String>,
    },
    Approved {
        token: String,
    },
    Expired,
}

/// A pending request, as the browser checks it against the bridge's code.
#[derive(Debug, Clone, Serialize)]
pub struct BridgeRequestView {
    pub request_id: String,
    pub public_key: String,
    pub fingerprint: String,
    pub label: String,
    pub created_at: String,
    pub expires_at: String,
    /// The network the request came from (IPv4 /24, IPv6 /48), never the
    /// full address. No location is looked up.
    pub source_ip: Option<String>,
    /// Whether that is the address this lookup came from. A browser cannot
    /// see its own public address, so the server compares the two.
    pub from_this_address: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BridgeApproveRequest {
    /// Chosen by the browser, so its pin can name the bridge before this is sent.
    pub bridge_id: String,
    pub wrapped_shared_key: String,
    pub shared_key_version: i64,
    /// The name the person gave the bridge; absent keeps the one it asked with.
    #[serde(default)]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BridgeRenameRequest {
    pub label: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct Bridge {
    pub bridge_id: String,
    pub label: String,
    /// Its X25519 public key, base64url: the browser seals the next shared
    /// key to it when the key rotates.
    pub public_key: String,
    pub fingerprint: String,
    pub shared_key_version: i64,
    pub created_at: String,
    pub last_used_at: Option<String>,
    pub revoked_at: Option<String>,
    /// The version the bridge last reported; `None` until it reports one.
    pub client_version: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BridgeSession {
    pub bridge_id: String,
    pub account_id: String,
    pub shared_key_version: i64,
    pub wrapped_shared_key: String,
    /// The newest bridge release, so an older bridge can tell its agent.
    pub latest_bridge_version: Option<String>,
    /// What the person calls this bridge, so it names itself as they listed it.
    pub label: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct SharedNote {
    pub note_id: String,
    pub meta: Option<String>,
    pub meta_version: i64,
    pub access: String,
    pub seal_key: i64,
    pub updated_at: String,
    /// The note's head snapshot, so a bridge holding that head's body knows
    /// it is current without fetching it again.
    pub head_snapshot_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SharedSnapshot {
    pub note_id: String,
    pub snapshot_id: String,
    pub ciphertext: String,
    pub seal_key: i64,
}

/// The answer to a bridge's request for several heads.
#[derive(Debug, Clone, Serialize)]
pub struct SharedHeads {
    /// The heads of the notes asked for that this bridge may read. A note it
    /// may not read is left out exactly as a missing one is.
    pub heads: Vec<SharedSnapshot>,
    /// The ids asked for that this response did not get to, because it
    /// reached its size budget first: ask again for these.
    pub remaining: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BridgeProposalResult {
    pub proposal_id: String,
    /// `applied` (landed without review) or `pending` (in the review queue).
    pub status: String,
    pub note_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SharedDoc {
    pub payload: String,
    pub version: i64,
}

/* ─────────────────────── Sealed metadata ─────────────────────── */

/// One sealed per-account document.
#[derive(Debug, Clone, Serialize)]
pub struct VaultDoc {
    pub name: DocName,
    pub payload: String,
    pub version: i64,
    pub updated_at: String,
}

/// One note's outcome in a batch: its new version, or `null` when purged.
#[derive(Debug, Clone, Serialize)]
pub struct BatchNoteResult {
    pub note_id: String,
    pub meta_version: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BatchDocResult {
    pub name: DocName,
    pub version: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct BatchResponse {
    pub notes: Vec<BatchNoteResult>,
    pub docs: Vec<BatchDocResult>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ProposalListQuery {
    /// "pending" | "resolved". Anything else, or absent, is refused.
    pub status: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ProposalRejectRequest {
    pub reason_ciphertext: Option<String>,
    pub nonce: Option<String>,
    pub associated_data: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct HealthResponse {
    pub status: &'static str,
    pub version: &'static str,
    /// The git commit of the build, when the build set one.
    pub commit: Option<&'static str>,
    pub db: &'static str,
}

// Stored rows as the wire carries them: each route maps a row through one of
// these, so a field is projected the same way wherever it goes out.

/// Without `shared_key_version`, which only `GET /account` adds.
impl From<AccountRow> for Account {
    fn from(row: AccountRow) -> Self {
        Self {
            account_id: row.account_id,
            status: row.status,
            paid_through_at: row.paid_through_at,
            last_login_at: row.last_login_at,
            created_at: row.created_at,
            shared_key_version: None,
        }
    }
}

impl From<SealedNoteRow> for NoteRecord {
    fn from(row: SealedNoteRow) -> Self {
        Self {
            note_id: row.note_id,
            meta: row.meta,
            meta_version: row.meta_version,
            access: Access::from(row.access),
            seal_key: row.seal_key,
            created_at: row.created_at,
            updated_at: row.updated_at,
            deleted_at: row.deleted_at,
            head_snapshot_id: row.head_snapshot_id,
            origin: AgentProvenance::of(
                row.origin_pairing_id,
                row.origin_model,
                row.origin_prompt_hint,
                row.origin_session_id,
            ),
            level_confirmed: row.level_confirmed,
        }
    }
}

/// With `seal_key` 0: the row does not carry it, so a route that knows it
/// sets it.
impl From<&SnapshotRow> for NoteSnapshot {
    fn from(row: &SnapshotRow) -> Self {
        Self {
            note_id: row.note_id.clone(),
            snapshot_id: row.snapshot_id.clone(),
            ciphertext: row.payload.clone(),
            seal_key: 0,
            nonce: row.nonce.clone(),
            associated_data: row.associated_data.clone(),
            op_count: row.op_count,
            created_at: row.created_at.clone(),
        }
    }
}

impl From<&SealedSnapshot> for NoteSnapshot {
    fn from(snap: &SealedSnapshot) -> Self {
        Self {
            seal_key: snap.seal_key,
            ..Self::from(&snap.row)
        }
    }
}

impl From<&OpRow> for Op {
    fn from(row: &OpRow) -> Self {
        Self {
            op_id: row.op_id.clone(),
            note_id: row.note_id.clone(),
            kind: row.kind.clone(),
            payload_ciphertext: row.payload_ciphertext.clone(),
            nonce: row.nonce.clone(),
            associated_data: row.associated_data.clone(),
            created_at: row.created_at.clone(),
            provenance: AgentProvenance::of(
                row.pairing_id.clone(),
                row.model.clone(),
                row.prompt_hint.clone(),
                row.session_id.clone(),
            ),
        }
    }
}

/// With no hints, and `seal_key` 0 and no `meta`: the row does not carry
/// them, so a route that knows them sets them.
impl From<&ProposalRow> for Proposal {
    fn from(row: &ProposalRow) -> Self {
        Self {
            proposal_id: row.proposal_id.clone(),
            target_note_id: row.target_note_id.clone(),
            pairing_id: row.pairing_id.clone(),
            body_ciphertext: row.body_ciphertext.clone(),
            nonce: row.nonce.clone(),
            associated_data: row.associated_data.clone(),
            status: row.status,
            created_at: row.created_at.clone(),
            resolved_at: row.resolved_at.clone(),
            resolution_reason_ciphertext: row.resolution_reason_ciphertext.clone(),
            hints: None,
            auto_accepted: row.auto_accepted,
            model: row.model.clone(),
            prompt_hint: row.prompt_hint.clone(),
            session_id: row.session_id.clone(),
            base_snapshot_id: row.base_snapshot_id.clone(),
            seal_key: 0,
            meta: None,
            moves: None,
        }
    }
}

impl From<BridgeRow> for Bridge {
    fn from(bridge: BridgeRow) -> Self {
        let fingerprint =
            superstow_engine::bridges::fingerprint_of(&bridge.public_key).unwrap_or_default();
        Self {
            bridge_id: bridge.pairing_id,
            label: bridge.label,
            public_key: bridge.public_key,
            fingerprint,
            shared_key_version: bridge.shared_key_version.unwrap_or(0),
            created_at: bridge.created_at,
            last_used_at: bridge.last_used_at,
            revoked_at: bridge.revoked_at,
            client_version: bridge.client_version,
        }
    }
}

impl From<SealedNoteRow> for SharedNote {
    fn from(row: SealedNoteRow) -> Self {
        Self {
            note_id: row.note_id,
            meta: row.meta,
            meta_version: row.meta_version,
            access: row.access,
            seal_key: row.seal_key,
            updated_at: row.updated_at,
            head_snapshot_id: row.head_snapshot_id,
        }
    }
}

/// A head a bridge read among several: the same four fields its single read
/// answers.
impl From<SealedSnapshot> for SharedSnapshot {
    fn from(snap: SealedSnapshot) -> Self {
        Self {
            note_id: snap.row.note_id,
            snapshot_id: snap.row.snapshot_id,
            ciphertext: snap.row.payload,
            seal_key: snap.seal_key,
        }
    }
}

impl From<SharedHeadRow> for SharedSnapshot {
    fn from(head: SharedHeadRow) -> Self {
        Self {
            note_id: head.note_id,
            snapshot_id: head.snapshot_id,
            ciphertext: head.payload,
            seal_key: head.seal_key,
        }
    }
}
