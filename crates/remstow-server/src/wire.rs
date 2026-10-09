//! Request/response shapes for the HTTP API. Field names match the
//! TypeScript `apps/shell/src/lib/api/types.ts` contract byte-for-byte —
//! these structs are the Rust side of the same wire format.

use remstow_db::{folder_settings::RuleKind, AccountStatus, NoteType, ProposalStatus};
use serde::{Deserialize, Deserializer, Serialize};

/// Deserializer for `Option<Option<T>>` that distinguishes "field absent"
/// from "field explicitly null". Used with `#[serde(default)]`.
///
/// - Absent field (via `#[serde(default)]`): outer `None`.
/// - Present `null`: `Some(None)`.
/// - Present value: `Some(Some(value))`.
///
/// Plain serde conflates absent and null for `Option<Option<T>>` by
/// treating both as the outer `None`; this helper fixes that.
fn deser_opt_nullable<'de, D, T>(de: D) -> Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(de).map(Some)
}

/// The KDF-params wire shape lives in `remstow-engine` (the signup request, the
/// stored JSON, and the login-params response all share it). Re-exported here so
/// existing `crate::wire::KdfParams` references keep working.
pub use remstow_engine::KdfParams;

#[derive(Debug, Clone, Serialize)]
pub struct Account {
    pub account_id: String,
    pub status: AccountStatus,
    pub paid_through_at: Option<String>,
    pub last_login_at: Option<String>,
    pub created_at: String,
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

// The signup request shape is `remstow_engine::SignupInput` (the handler
// deserialises into it directly); it is field-identical to the former
// `AuthSignupRequest` and shares the re-exported `KdfParams` above.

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
    pub method: remstow_db::key_wraps::WrapMethod,
    pub wrapped_key: String,
    pub kdf_params: KdfParams,
}

#[derive(Debug, Clone, Serialize)]
pub struct ChangePassphraseResponse {
    /// How many other sessions were signed out.
    pub revoked_sessions: u64,
}

// The login request shape is `remstow_engine::LoginInput` (the handler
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

#[derive(Debug, Clone, Serialize)]
pub struct NoteMetadata {
    pub note_id: String,
    #[serde(rename = "type")]
    pub note_type: NoteType,
    pub path: Option<String>,
    /// Parsed from the DB JSON TEXT column; serialised as an object on the wire.
    pub frontmatter: serde_json::Value,
    /// Parsed from the DB JSON TEXT column; serialised as an object or null.
    pub structure: Option<serde_json::Value>,
    pub created_at: String,
    pub updated_at: String,
    pub deleted_at: Option<String>,
    /// Agent origin, present only when the note was created by an accepted
    /// agent proposal (auto-accept path). Immutable.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<AgentProvenance>,
}

#[derive(Debug, Clone, Serialize)]
pub struct NoteSnapshot {
    pub note_id: String,
    pub snapshot_id: String,
    pub ciphertext: String,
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
    /// What the client hands over: sealed bytes from a sealing client,
    /// plaintext from one that seals at the relay instead. The neutral name
    /// is honest for both; the engine stores what it is handed.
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
    #[serde(rename = "type")]
    pub note_type: NoteType,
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

/// Optional fields: absent = leave unchanged, `null` = clear to null.
/// Uses `Option<Option<T>>` to distinguish "absent" from "explicitly null".
#[derive(Debug, Clone, Deserialize)]
pub struct NoteMetadataPatchRequest {
    #[serde(default, rename = "type")]
    pub note_type: Option<NoteType>,
    /// Outer `Some` = field was present in request; inner `None` = JSON null.
    #[serde(default, deserialize_with = "deser_opt_nullable")]
    pub path: Option<Option<String>>,
    #[serde(default)]
    pub frontmatter: Option<serde_json::Value>,
    /// Outer `Some` = field was present; inner `None` = clear structure.
    #[serde(default, deserialize_with = "deser_opt_nullable")]
    pub structure: Option<Option<serde_json::Value>>,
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
pub struct NoteSearchQuery {
    pub q: Option<String>,
    #[serde(default)]
    pub limit: Option<i64>,
}

/* ─────────────────────── Proposals ───────────────────────── */

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SimilarNote {
    pub note_id: String,
    pub path: String,
    pub similarity: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ProposalHint {
    Overlap {
        similar_notes: Vec<SimilarNote>,
    },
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
    /// The agent's proposed note type (new-note proposals). Serialised as
    /// `type`. Drives the schema validator and accept materialisation.
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub note_type: Option<String>,
    /// The agent's proposed frontmatter (a JSON object). `None` = none supplied.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub frontmatter: Option<serde_json::Value>,
    /// Server-computed schema verdict (`clean`/`soft`/`hard`); `None` if the
    /// proposal wasn't validated. The review surface prefers this (authoritative)
    /// over its client-side recompute.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub schema_status: Option<String>,
    /// The schema issues behind `schema_status` (array); `None` if not validated.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub issues: Option<serde_json::Value>,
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
}

/* ─────────────────────── Folder settings ─────────────────────── */

/// One sharing/trust rule.
///
/// `folder_path` is the rule key and `kind` says what it is keyed on: a folder
/// path, whose rule reaches everything beneath it, or a single note path, whose
/// rule reaches exactly that note. The field keeps its name because it is the
/// established wire contract and renaming it would break every stored client.
#[derive(Debug, Clone, Serialize)]
pub struct FolderSetting {
    pub folder_path: String,
    pub auto_accept: bool,
    /// Tri-state, and the three values mean different things. `null` is no
    /// opinion, so the target inherits from its nearest ancestor that has one;
    /// `false` withholds it from agents even inside a shared parent.
    pub agent_readable: Option<bool>,
    pub kind: RuleKind,
}

/// Defaulted rather than required, so a client written before per-file rules
/// existed keeps working unchanged: everything it sends is a folder rule, which
/// is exactly what it meant.
fn default_rule_kind() -> RuleKind {
    RuleKind::Folder
}

#[derive(Debug, Clone, Deserialize)]
pub struct FolderSettingUpsertRequest {
    pub folder_path: String,
    pub auto_accept: bool,
    #[serde(default = "default_rule_kind")]
    pub kind: RuleKind,
}

/// Set, clear or invert the agent-readable opinion on a folder or one note.
/// `null` clears it, which is not the same as withholding: a cleared target
/// inherits again.
#[derive(Debug, Clone, Deserialize)]
pub struct FolderSharingRequest {
    pub folder_path: String,
    pub agent_readable: Option<bool>,
    #[serde(default = "default_rule_kind")]
    pub kind: RuleKind,
}

/* ─────────────────────── Folders (declared/empty) ─────────────────────── */

#[derive(Debug, Clone, Serialize)]
pub struct Folder {
    pub folder_path: String,
    pub deleted_at: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct FolderUpsertRequest {
    pub folder_path: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct FolderDirMoveRequest {
    pub from: String,
    pub to: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct FolderListQuery {
    /// Accepts "1" or "true"; anything else (or absent) means false.
    #[serde(default)]
    pub include_deleted: Option<String>,
}

impl FolderListQuery {
    pub fn include_deleted_flag(&self) -> bool {
        matches!(self.include_deleted.as_deref(), Some("1") | Some("true"))
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct ProposalListQuery {
    /// "pending" | "resolved". Absent = all.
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

/* ─────────────────────── MCP pairings ────────────────────── */

/// Public-facing pairing shape. Secret-material fields (`wrapped_content_key`,
/// `pairing_key`, `bearer_token_hash`) are never included.
#[derive(Debug, Clone, Serialize)]
pub struct McpPairing {
    pub pairing_id: String,
    pub label: String,
    pub created_at: String,
    pub last_used_at: Option<String>,
    pub revoked_at: Option<String>,
    /// When the bearer stops being accepted. `null` never expires.
    pub expires_at: Option<String>,
    /// Per-pairing rate limits, resolved (NULL → defaults) for display + editing.
    pub rate_limit_per_minute: i64,
    pub auto_accept_hourly_cap: i64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PairingLimitsRequest {
    pub rate_limit_per_minute: i64,
    pub auto_accept_hourly_cap: i64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PairingCreateRequest {
    pub label: String,
    pub wrapped_content_key: String,
    pub pairing_key: String,
    /// How long the bearer stays valid. Absent means it never expires, which is
    /// what a client written before expiry existed sends.
    #[serde(default)]
    pub ttl_days: Option<i64>,
}

/// Rotate a pairing's bearer. The pairing keeps its id, label, limits and key
/// material; only the credential changes.
#[derive(Debug, Clone, Deserialize)]
pub struct PairingRemintRequest {
    #[serde(default)]
    pub ttl_days: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PairingCreateResponse {
    pub pairing: McpPairing,
    /// Returned exactly once — the plaintext bearer token. Store securely;
    /// the server only holds the hash from this point on.
    pub bearer_token: String,
}

/* ─────────────────────── Site config ─────────────────────── */

#[derive(Debug, Clone, Serialize)]
pub struct SiteConfig {
    pub billing_enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pricing: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize)]
pub struct HealthResponse {
    pub status: &'static str,
    pub version: &'static str,
    pub db: &'static str,
}
