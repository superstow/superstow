//! Request/response shapes for the HTTP API. Field names match the
//! TypeScript `apps/shell/src/lib/api/types.ts` contract byte-for-byte —
//! these structs are the Rust side of the same wire format.

use serde::{Deserialize, Serialize};
use superstow_db::{folder_settings::Access, sealed::DocName, AccountStatus, ProposalStatus};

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

/// Client may supply `note_id` and `snapshot_id` so the AD envelope can be
/// built before the request is sent (required for E2E-encrypted content).
/// When absent the server mints both. `created_at` is always server-minted.
#[derive(Debug, Clone, Deserialize)]
pub struct InitialSnapshot {
    pub snapshot_id: Option<String>,
    /// What the client hands over: sealed bytes from the web client. The
    /// neutral name matches the engine's, which stores what it is handed.
    pub payload: String,
    pub nonce: String,
    pub associated_data: String,
    pub op_count: i64,
}

/// `Omit<Op, "op_id" | "created_at" | "note_id">` — server mints op_id.
#[derive(Debug, Clone, Deserialize)]
pub struct OpInput {
    pub kind: String,
    pub payload_ciphertext: String,
    pub nonce: String,
    pub associated_data: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct NoteCreateRequest {
    /// Client-supplied note_id. When present the server validates uniqueness
    /// and format; when absent the server mints one via `new_note_id()`.
    pub note_id: Option<String>,
    pub initial_snapshot: InitialSnapshot,
    pub initial_ops: Vec<OpInput>,
}

/// `Omit<NoteSnapshot, "created_at" | "note_id">` — client supplies
/// `snapshot_id` because the AD envelope is built from it.
#[derive(Debug, Clone, Deserialize)]
pub struct PatchSnapshot {
    pub snapshot_id: String,
    /// See [`InitialSnapshot::payload`].
    pub payload: String,
    pub nonce: String,
    pub associated_data: String,
    pub op_count: i64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct NotePatchRequest {
    pub snapshot: PatchSnapshot,
    pub ops: Vec<OpInput>,
    pub previous_snapshot_id: String,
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

/* ─────────────────────── Proposals ───────────────────────── */

#[derive(Debug, Clone, Serialize, Deserialize)]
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
    RefsDeleted {
        deleted_note_paths: Vec<String>,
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
    /// The agent's proposed frontmatter (a JSON object). `None` = none supplied.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub frontmatter: Option<serde_json::Value>,
    /// Agent provenance (optional): the model that produced it, a one-line hint
    /// of why, the opaque id of the agent run, and a short queue-card summary.
    /// Surfaced in History.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt_hint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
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
}

/* ─────────────────────── Bridges ─────────────────────── */

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BridgeCreateRequest {
    /// The bridge's X25519 public key, base64url without padding.
    pub public_key: String,
    pub label: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct BridgeCreated {
    pub request_id: String,
    /// Shown once; the bridge proves it asked by sending it back.
    pub poll_secret: String,
    pub fingerprint: String,
    pub expires_at: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BridgePollRequest {
    pub poll_secret: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum BridgePoll {
    Pending,
    Approved { token: String },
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
pub struct ProposalAcceptRequest {
    pub edited_ops: Option<Vec<OpInput>>,
    /// The accepted edit's body re-sealed under the snapshot AD, so the note's
    /// head snapshot reflects the edit (reads decrypt the latest snapshot). The
    /// client mints this because the server can't re-key the op ciphertext under
    /// E2EE. Omitted for new-note accepts (they already create a snapshot).
    pub materialized_snapshot: Option<SnapshotInput>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SnapshotInput {
    pub snapshot_id: String,
    /// See [`InitialSnapshot::payload`].
    pub payload: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ProposalRejectRequest {
    pub reason_ciphertext: Option<String>,
    pub nonce: Option<String>,
    pub associated_data: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ChangedParagraph {
    pub paragraph_id: String,
    pub preview: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ConflictDetails {
    pub current_head_op_id: String,
    pub changed_paragraphs: Vec<ChangedParagraph>,
}

#[derive(Debug, Clone, Serialize)]
pub struct HealthResponse {
    pub status: &'static str,
    pub version: &'static str,
    /// The git commit of the build, when the build set one.
    pub commit: Option<&'static str>,
    pub db: &'static str,
}
