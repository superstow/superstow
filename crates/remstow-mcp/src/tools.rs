//! MCP tool implementations. Core loop: list_notes, read_note, propose_note.
//! Read catalogue: account_status, vault_info, vault_get_types, vault_search,
//! note_backlinks, note_related. Write split: propose_note_create / _edit /
//! _append (thin wrappers over propose_note).

use std::sync::Arc;

use remstow_db::{
    embeddings::EmbeddingRow, notes::NoteRow, proposals::ProposalRow, snapshots::SnapshotRow,
    AccountStatus, NoteType, ProposalStatus,
};
use remstow_embeddings::EmbeddingWorker;
use remstow_engine::agent::AgentView;
use remstow_engine::error::EngineError;
use remstow_engine::{
    AutoAcceptCommit, EmbeddingStatus, EmbeddingStoreInput, Engine, MaterializedSnapshotInput,
    NoteQuery, OpInput, OwnedOpProvenance, RelationKind, SchemaVerdict,
};
use serde_json::{json, Value};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};
use zeroize::Zeroizing;

use crate::{schema_validate, sections};

/// Map a DB error to the generic MCP server-error tuple.
fn db_err<E>(_: E) -> (i32, String) {
    (-32000, "database error".to_string())
}

/// What a propose call needs, travelling together.
///
/// The four fields were four parameters repeated verbatim across the propose
/// tools and their dispatch arms, which made any change to what a propose call
/// needs an edit in eight places. They are one thing: the authenticated agent,
/// the pairing it is acting as, the key it seals under, and the optional worker
/// that indexes what it writes.
pub struct ProposeCtx<'a> {
    pub agent: &'a AgentView<'a>,
    pub pairing_id: &'a str,
    pub content_key: &'a [u8; 32],
    pub embedding_worker: &'a Option<Arc<EmbeddingWorker>>,
    /// Whether the materialised snapshot should be sealed (relay) or left as
    /// plaintext (desktop loopback, where the vault is files on disk).
    pub payloads: crate::PayloadMode,
    /// Where the markdown lives on a local vault; `None` on the relay. A
    /// loopback auto-accept writes the file as well as the index, because an
    /// index row with no file is a note a rescan would tombstone.
    pub notes_root: Option<&'a std::path::Path>,
}

/// What asking whether an agent may read a note came back with.
enum ScopeCheck {
    /// Permitted. Carries the row, since the caller usually wants it and the
    /// read has already happened; `None` means the note genuinely does not
    /// exist for this account. Boxed because a note row dwarfs the refusal,
    /// and every caller that does not want the row would otherwise pay for it.
    Allowed(Option<Box<NoteRow>>),
    /// Refused, as a named tool error ready to return unchanged.
    Refused(Value),
}

/// A snapshot's body as bytes, per the deployment's payload mode. Sealed
/// snapshots unwrap under the pairing's key; plaintext snapshots ARE the body —
/// the desktop vault is files on disk and seals only on the way to the relay.
fn note_body_bytes(
    snapshot: &SnapshotRow,
    content_key: &[u8; 32],
    payloads: crate::PayloadMode,
    decrypt_err: &str,
) -> Result<Vec<u8>, (i32, String)> {
    match payloads {
        crate::PayloadMode::Sealed => {
            let ad = remstow_core::ad_for_snapshot(&snapshot.note_id, &snapshot.snapshot_id);
            remstow_core::decrypt_envelope(&snapshot.payload, content_key, &ad)
                .map_err(|_| (-32000, decrypt_err.to_string()))
        }
        crate::PayloadMode::Plaintext => Ok(snapshot.payload.clone().into_bytes()),
    }
}

/// Ask whether this agent may read `note_id`, in the terms the tools answer in.
///
/// Three tools need this and were answering differently: one named the refusal,
/// one let it fall through the generic database-error mapping, and one did not
/// check at all. The generic mapping is the worst of the three, because an agent
/// told the database broke sends its user looking for a bug rather than at the
/// folder they did not share.
async fn check_scope(agent: &AgentView<'_>, note_id: &str) -> Result<ScopeCheck, (i32, String)> {
    match agent.get_note(note_id).await {
        Ok(row) => Ok(ScopeCheck::Allowed(row.map(Box::new))),
        Err(EngineError::NotAuthorized(msg)) => Ok(ScopeCheck::Refused(error_content_named(
            "note_not_permitted",
            &msg,
            None,
        ))),
        Err(_) => Err((-32000, "database error".to_string())),
    }
}

/// Optional agent provenance carried by every propose-* tool: the model, a
/// one-line `prompt_hint`, an opaque `session_id` identifying the agent run,
/// and a short `summary` for the queue card. All plaintext, bounded, and
/// surfaced in History (not vault content).
#[derive(Default)]
struct Provenance {
    model: Option<String>,
    prompt_hint: Option<String>,
    /// Agent-minted, opaque. Captured verbatim; never interpreted or
    /// synthesised. Bounding truncates deterministically, so equal ids stay
    /// equal and grouping by session survives.
    session_id: Option<String>,
    summary: Option<String>,
}

impl Provenance {
    fn from_args(args: &Value) -> Self {
        let p = args.get("provenance");
        let bounded = |v: Option<&Value>, max: usize| {
            v.and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.chars().take(max).collect::<String>())
        };
        Provenance {
            model: bounded(p.and_then(|p| p.get("model")), 120),
            prompt_hint: bounded(p.and_then(|p| p.get("prompt_hint")), 200),
            session_id: bounded(p.and_then(|p| p.get("session_id")), 128),
            summary: bounded(args.get("summary"), 120),
        }
    }
}

/// MCP content block for a successful tool result.
fn text_content(text: String) -> Value {
    json!({
        "content": [{"type": "text", "text": text}],
        "isError": false
    })
}

/// A tool-level error carrying a stable, agent-branchable `error_code` (the named
/// codes in the tool spec, e.g. `head_op_mismatch`, `note_not_found`) plus a human
/// message and optional structured `details`. MCP-idiomatic: it rides in an
/// `isError` content block as JSON, so an agent parses `error_code` and reacts,
/// while protocol-level failures (auth, invalid params) stay JSON-RPC errors.
fn error_content_named(code: &str, message: &str, details: Option<Value>) -> Value {
    let mut payload = json!({ "error_code": code, "message": message });
    if let Some(d) = details {
        payload["details"] = d;
    }
    json!({
        "content": [{"type": "text", "text": payload.to_string()}],
        "isError": true
    })
}

// ── list_notes ───────────────────────────────────────────────────────────────

pub async fn list_notes(agent: &AgentView<'_>, args: &Value) -> Result<Value, (i32, String)> {
    // Composed server-side filters over routing-visible columns (no decryption),
    // all AND-ed: `type`, `project` (frontmatter.project), `path_prefix` (folder),
    // `status` (frontmatter.status), `tags` (any-of), and `referenced_by` (the
    // reverse lookup). This is the saved-views agent-filter parity.
    let include_deleted = args
        .get("include_deleted")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let str_arg = |key: &str| {
        args.get(key)
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
    };
    let tags: Vec<String> = args
        .get("tags")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();

    let owned = |key: &str| str_arg(key).map(str::to_string);
    let scoped = agent
        .query_notes(&NoteQuery {
            include_deleted,
            note_type: owned("type"),
            project: owned("project"),
            path_prefix: owned("path_prefix"),
            status: owned("status"),
            tags,
            referenced_by: owned("referenced_by"),
            order_by: owned("order_by"),
            order_direction: owned("order_direction"),
            limit: args
                .get("limit")
                .and_then(|v| v.as_i64())
                .filter(|n| *n > 0),
        })
        .await
        .map_err(db_err)?;

    // The count of what the sharing rules removed rides along with the rows.
    // An agent handed a silently-filtered list will report that the vault has
    // nothing on a subject, when the truth is that it was not shown.
    let notes = serde_json::to_value(&scoped.rows)
        .map_err(|_| (-32000, "serialization error".to_string()))?;
    Ok(text_content(
        json!({ "notes": notes, "withheld_unshared": scoped.withheld }).to_string(),
    ))
}

// ── account_status ────────────────────────────────────────────────────────────

/// The account's state, so an agent can tell whether writes will succeed before
/// trying. A `closed` account never reaches here (auth fails); the rest map to
/// `active` (can propose) or `lapsed` (read-only).
pub async fn account_status(agent: &AgentView<'_>) -> Result<Value, (i32, String)> {
    let acct = agent
        .engine_unscoped()
        .get_account(agent.account_id())
        .await
        .map_err(db_err)?
        .ok_or((-32000, "account not found".to_string()))?;
    let active = acct.status == AccountStatus::Active;
    let status = if active { "active" } else { "lapsed" };
    // `can_read` used to be hardcoded true, which was a plain falsehood once a
    // folder could be withheld. It now answers the question an agent is really
    // asking: is there anything here for me at all -- and a vault that shares a
    // single note and no folders at all is still a vault with something in it.
    let sharing = agent.sharing_summary().await.map_err(db_err)?;
    Ok(text_content(
        json!({
            "status": status,
            "can_read": !sharing.readable_folders.is_empty() || !sharing.readable_files.is_empty(),
            "readable_folders": sharing.readable_folders,
            // Individual notes, kept apart from the folders. An agent that read
            // a note path as a folder would offer to file new notes inside it.
            "readable_files": sharing.readable_files,
            "excluded_folder_count": sharing.excluded_folders,
            "can_propose": active,
            "paid_through_at": acct.paid_through_at,
        })
        .to_string(),
    ))
}

// ── vault_info ────────────────────────────────────────────────────────────────

/// Basic vault statistics so an agent can adapt (e.g. not propose 100 notes into
/// a 3-note vault). All routing-visible; no decryption.
pub async fn vault_info(agent: &AgentView<'_>) -> Result<Value, (i32, String)> {
    // The whole summary is one engine read model. The adapter's job here is
    // naming: `VaultSummary`'s fields become this tool's wire keys, and the
    // status enum becomes the string agents match on.
    let summary = agent
        .engine_unscoped()
        .vault_summary(agent.account_id())
        .await
        .map_err(db_err)?;
    // The note statistics are recomputed over the shared set. The summary's own
    // totals span the whole vault, and reporting those to an agent would let it
    // infer the size and recent activity of folders it was never given.
    let scoped = agent.list_notes(false).await.map_err(db_err)?;
    let total_notes = scoped.rows.len();
    let last_modified_at = scoped.rows.iter().map(|n| n.updated_at.clone()).max();
    let embedding_status = match summary.embedding_status {
        EmbeddingStatus::CatchingUp => "catching_up",
        EmbeddingStatus::Current => "current",
        EmbeddingStatus::Unavailable => "unavailable",
    };
    Ok(text_content(
        json!({
            "total_notes": total_notes,
            "notes_withheld_unshared": scoped.withheld,
            "total_proposals_pending": summary.pending_proposals,
            "last_modified_at": last_modified_at,
            "embedding_status": embedding_status,
            "vault_created_at": summary.vault_created_at,
        })
        .to_string(),
    ))
}

// ── vault_get_types ───────────────────────────────────────────────────────────

/// The note-type catalogue (built-ins + the account's custom `note-type` notes)
/// with each type's frontmatter field shape, so an agent can see what to fill in
/// before proposing a typed note.
pub async fn vault_get_types(agent: &AgentView<'_>) -> Result<Value, (i32, String)> {
    let registry = schema_validate::load_registry(agent).await;
    let builtin = schema_validate::builtin_registry();
    let mut types: Vec<Value> = registry
        .iter()
        .map(|(type_id, schema)| {
            let fields: Vec<Value> = schema
                .fields
                .iter()
                .map(|f| {
                    json!({
                        "name": f.key,
                        "type": field_kind_str(f),
                        "required": f.required,
                        "values": f.options,
                    })
                })
                .collect();
            json!({
                "type_id": type_id,
                "fields": fields,
                "is_builtin": builtin.contains_key(type_id),
            })
        })
        .collect();
    // Stable order: a HashMap iterates arbitrarily; sort by type_id.
    types.sort_by(|a, b| a["type_id"].as_str().cmp(&b["type_id"].as_str()));
    Ok(text_content(json!({ "types": types }).to_string()))
}

/// Spec-facing string for a field kind (matches the type enum in the tool spec).
fn field_kind_str(f: &schema_validate::Field) -> &'static str {
    use schema_validate::FieldKind;
    match f.kind {
        FieldKind::Text => "string",
        FieldKind::Integer => "integer",
        FieldKind::Boolean => "boolean",
        FieldKind::Date => "date",
        FieldKind::Datetime => "datetime",
        FieldKind::Enum => "enum",
        FieldKind::Tags => "list[string]",
        FieldKind::Ref => {
            if f.multi {
                "list[link]"
            } else {
                "link"
            }
        }
    }
}

// ── vault_search ──────────────────────────────────────────────────────────────

/// A note's display title from its (plaintext) path — the last segment, or the
/// id when unfiled. The real title is encrypted; the path is routing-visible, so
/// this is the same fallback the explorer uses, with no decryption.
fn title_of(row: &NoteRow) -> String {
    match &row.path {
        Some(p) if !p.is_empty() => p.rsplit('/').next().unwrap_or(p).to_string(),
        _ => row.note_id.clone(),
    }
}

/// A lightweight note descriptor for the relation/search read tools.
fn note_brief(row: &NoteRow) -> Value {
    json!({ "note_id": row.note_id, "title": title_of(row), "type": row.note_type.0 })
}

/// Literal search over routing-visible text (path, headings, frontmatter) via
/// FTS5. Bodies are encrypted, so this is metadata search, not full-text — and
/// semantic/hybrid modes aren't wired yet, so the mode used is always `literal`
/// (agents branch on `search_mode_used`). An optional `type` post-filters.
pub async fn vault_search(agent: &AgentView<'_>, args: &Value) -> Result<Value, (i32, String)> {
    let query = args.get("query").and_then(|v| v.as_str()).unwrap_or("");
    if query.trim().is_empty() {
        return Ok(error_content_named(
            "search_query_empty",
            "query must not be empty",
            None,
        ));
    }
    if query.chars().count() > 500 {
        return Ok(error_content_named(
            "search_query_too_long",
            "query exceeds 500 characters",
            None,
        ));
    }
    let limit = args
        .get("limit")
        .and_then(|v| v.as_i64())
        .unwrap_or(10)
        .clamp(1, 50);
    let type_filter = args
        .get("type")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty());

    let scoped = agent
        .search_notes(query, type_filter, limit)
        .await
        .map_err(db_err)?;
    let results: Vec<Value> = scoped.rows.iter().map(note_brief).collect();
    Ok(text_content(
        json!({
            "results": results,
            "total_matched": results.len(),
            "withheld_unshared": scoped.withheld,
            "search_mode_used": "literal",
        })
        .to_string(),
    ))
}

// ── note_backlinks ──────────────────────────────────────────────────────────

/// Notes that reference the target via a frontmatter ref (project, parent,
/// supersedes, or related) — the Stage-4 reverse lookup over plaintext refs.
pub async fn note_backlinks(agent: &AgentView<'_>, args: &Value) -> Result<Value, (i32, String)> {
    let note_id = args
        .get("note_id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or((-32602i32, "missing required argument: note_id".to_string()))?;
    let limit = args
        .get("limit")
        .and_then(|v| v.as_i64())
        .unwrap_or(20)
        .clamp(1, 100);

    // Refuse a subject the agent may not read, on the same terms as reading it.
    // Filtering the referrers is not enough: answering at all confirms the note
    // exists and enumerates which readable notes point at it, which is the shape
    // of the unshared area seen through its edges. `note_related` already
    // refuses here, and the two must not disagree about the same boundary.
    if let ScopeCheck::Refused(refusal) = check_scope(agent, note_id).await? {
        return Ok(refusal);
    }

    let scoped = agent
        .query_notes(&NoteQuery {
            referenced_by: Some(note_id.to_string()),
            limit: Some(limit),
            ..Default::default()
        })
        .await
        .map_err(db_err)?;
    let backlinks: Vec<Value> = scoped.rows.iter().map(note_brief).collect();
    Ok(text_content(
        json!({ "backlinks": backlinks, "withheld_unshared": scoped.withheld }).to_string(),
    ))
}

// ── note_related ────────────────────────────────────────────────────────────

/// Notes related to the target by frontmatter refs: `links` (the target's own
/// outbound refs) and `backlinks` (notes pointing at it). `relation_types`
/// narrows which to include (default both). No body-derived graph and — for now
/// — no `similar` (semantic) edges, per the plaintext-refs relationship model.
pub async fn note_related(agent: &AgentView<'_>, args: &Value) -> Result<Value, (i32, String)> {
    let note_id = args
        .get("note_id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or((-32602i32, "missing required argument: note_id".to_string()))?;
    let limit = args
        .get("limit")
        .and_then(|v| v.as_i64())
        .unwrap_or(10)
        .clamp(1, 30);
    let want = |kind: &str| -> bool {
        match args.get("relation_types").and_then(|v| v.as_array()) {
            Some(arr) => arr.iter().any(|v| v.as_str() == Some(kind)),
            None => true, // default: all
        }
    };

    // Resolving refs and sharing the limit between the two relation kinds is
    // Named refusal before the read, so a withheld subject is not reported as a
    // database error by the generic mapping below.
    if let ScopeCheck::Refused(refusal) = check_scope(agent, note_id).await? {
        return Ok(refusal);
    }

    // domain logic, so it lives in the engine; this tool only names the result.
    let rows = agent
        .related_notes(note_id, want("links"), want("backlinks"), limit)
        .await
        .map_err(db_err)?;

    let related: Vec<Value> = rows
        .iter()
        .map(|r| {
            let mut b = note_brief(&r.note);
            b["relation"] = json!(match r.relation {
                RelationKind::Links => "links",
                RelationKind::Backlinks => "backlinks",
            });
            b
        })
        .collect();
    Ok(text_content(json!({ "related": related }).to_string()))
}

// ── read_note ────────────────────────────────────────────────────────────────

pub async fn read_note(
    agent: &AgentView<'_>,
    content_key: &[u8; 32],
    embedding_worker: &Option<Arc<EmbeddingWorker>>,
    payloads: crate::PayloadMode,
    args: &Value,
) -> Result<Value, (i32, String)> {
    let note_id = args
        .get("note_id")
        .and_then(|v| v.as_str())
        .ok_or((-32602i32, "missing required argument: note_id".to_string()))?;

    let section_id = args.get("section_id").and_then(|v| v.as_str());

    // Refusal and absence are answered differently on purpose. An explicit id
    // proves the caller already knew the note existed, so "no such note" would
    // be a lie about a note that is merely withheld.
    let note = match check_scope(agent, note_id).await? {
        ScopeCheck::Allowed(Some(note)) => *note,
        ScopeCheck::Allowed(None) => {
            return Ok(error_content_named("note_not_found", "no such note", None))
        }
        ScopeCheck::Refused(refusal) => return Ok(refusal),
    };

    if note.deleted_at.is_some() {
        return Ok(error_content_named(
            "note_deleted",
            "note has been deleted",
            None,
        ));
    }

    let snapshot = agent
        .get_head_snapshot(note_id)
        .await
        .map_err(|_| (-32000, "database error".to_string()))?
        .ok_or_else(|| (-32000, "note snapshot not found".to_string()))?;

    let body_bytes = note_body_bytes(&snapshot, content_key, payloads, "decryption failed")?;

    let body = String::from_utf8(body_bytes)
        .map_err(|_| (-32000, "content is not valid UTF-8".to_string()))?;

    let content = if let Some(sid) = section_id {
        let structure: Option<sections::NoteStructure> = note
            .structure
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok());
        sections::extract_section(&body, sid, structure.as_ref()).unwrap_or_else(|| body.clone())
    } else {
        body
    };

    // Compute and store the embedding if a worker is available. Compute and
    // seal here (this is where the content key is), persist through the engine.
    if let Some(worker) = embedding_worker {
        let worker_clone = Arc::clone(worker);
        // Writing an embedding for a note the agent has already been permitted
        // to read; the scope check happened above.
        let engine_clone = agent.engine_unscoped().clone();
        let account_id_str = agent.account_id().to_string();
        let note_id_str = note_id.to_string();
        let text_for_embedding = content.clone();
        let ck = Zeroizing::new(*content_key);
        tokio::spawn(async move {
            let sealed = match worker_clone.embed(&text_for_embedding).await {
                Ok(vector) => EmbeddingWorker::seal(&vector, &ck, &note_id_str),
                Err(e) => Err(e),
            };
            let result = match sealed {
                Ok(s) => engine_clone
                    .store_embedding(
                        &account_id_str,
                        EmbeddingStoreInput {
                            note_id: s.note_id,
                            model_version: s.model_version,
                            vector_ciphertext: s.vector_ciphertext,
                            associated_data: s.associated_data,
                        },
                    )
                    .await
                    .map_err(|e| e.to_string()),
                Err(e) => Err(e.to_string()),
            };
            if let Err(e) = result {
                tracing::warn!(note_id = %note_id_str, error = %e, "embedding computation failed");
            }
        });
    }

    // The head marker the agent should echo back on an edit for conflict
    // detection: the latest op id, else the head snapshot id (a note with no ops).
    let head_op_id = agent
        .engine_unscoped()
        .note_head_marker(agent.account_id(), note_id)
        .await
        .map_err(db_err)?
        // The note has a head snapshot in hand, so the marker is never `None`
        // here; the fallback keeps the same value the previous inline read
        // produced.
        .unwrap_or_else(|| snapshot.snapshot_id.clone());

    Ok(json!({
        "content": [{"type": "text", "text": content}],
        "isError": false,
        "note_id": note_id,
        "snapshot_id": snapshot.snapshot_id,
        "head_op_id": head_op_id
    }))
}

/// Cosine similarity above which two notes are flagged as overlapping.
const OVERLAP_THRESHOLD: f32 = 0.85;

/// Score every stored embedding against the target's vector and keep the close
/// ones, in the order supplied.
///
/// Pure: no database, no model. The similarity rule is the part worth testing,
/// and keeping it out of the async fetch path is what makes that possible.
/// Vectors that fail to decrypt are skipped rather than failing the propose —
/// a hint is an aid, not a precondition.
fn score_overlaps(
    embeddings: &[EmbeddingRow],
    target_id: &str,
    target_vec: &[f32],
    content_key: &[u8; 32],
) -> Vec<(String, f32)> {
    embeddings
        .iter()
        .filter(|emb| emb.note_id != target_id)
        .filter_map(|emb| {
            let vec =
                EmbeddingWorker::decrypt_vector(&emb.vector_ciphertext, content_key, &emb.note_id)?;
            let sim = EmbeddingWorker::cosine_similarity(target_vec, &vec);
            (sim > OVERLAP_THRESHOLD).then(|| (emb.note_id.clone(), sim))
        })
        .collect()
}

// ── propose_note ─────────────────────────────────────────────────────────────

/// Max plaintext proposal body, mirroring the snapshot/op body posture.
const MAX_PROPOSAL_BODY_BYTES: usize = 1_048_576; // 1 MiB

/// Max serialised proposed frontmatter — a generous ceiling for note metadata,
/// guarding the plaintext proposal row against an oversized blob.
const MAX_FRONTMATTER_BYTES: usize = 16_384; // 16 KiB

pub async fn propose_note(ctx: &ProposeCtx<'_>, args: &Value) -> Result<Value, (i32, String)> {
    let ProposeCtx {
        agent,
        pairing_id,
        content_key,
        embedding_worker,
        payloads,
        notes_root,
    } = ctx;
    // Writes are not scoped by the agent view: an agent proposes *into* the
    // vault, and what it may write is decided explicitly below rather than by a
    // filter. Both come from the same view, so they cannot drift apart.
    let engine = agent.engine_unscoped();
    let account_id = agent.account_id();

    // The MCP server is the crypto boundary: the agent holds no content key
    // (it already receives plaintext from read_note), so the proposal body
    // arrives as PLAINTEXT and is sealed here under the proposal AD. This also
    // lets a trusted-folder auto-accept re-seal the same plaintext into the
    // committed snapshot/op AD without the body ever resting as plaintext.
    // Propose-* refuse on a non-active (lapsed) account — writes won't succeed,
    // so fail fast with a named error instead of queuing an unservable proposal.
    let acct = engine
        .get_account(account_id)
        .await
        .map_err(db_err)?
        .ok_or((-32000, "account not found".to_string()))?;
    if acct.status != AccountStatus::Active {
        return Ok(error_content_named(
            "account_lapsed",
            "account is not active; proposals are read-only until it is renewed",
            None,
        ));
    }

    let body = args
        .get("body")
        .and_then(|v| v.as_str())
        .ok_or((-32602i32, "missing required argument: body".to_string()))?;

    if body.len() > MAX_PROPOSAL_BODY_BYTES {
        return Ok(error_content_named(
            "body_too_large",
            "body exceeds the 1 MiB limit",
            Some(json!({ "limit_bytes": MAX_PROPOSAL_BODY_BYTES })),
        ));
    }

    let target_note_id = args
        .get("target_note_id")
        .and_then(|v| v.as_str())
        .map(str::to_string);

    // For a NEW note proposal, the agent may suggest a destination path (and a
    // type). The path is what a trusted-folder check matches against; for an
    // EDIT, the path comes from the target note, not the agent.
    let proposed_path = args
        .get("path")
        .and_then(|v| v.as_str())
        .filter(|p| !p.is_empty())
        .map(str::to_string);
    let new_note_type = args
        .get("type")
        .and_then(|v| v.as_str())
        .filter(|t| !t.is_empty())
        .map(NoteType::new)
        .unwrap_or_else(NoteType::capture);

    // An agent may only propose where it can see. Proposing into a folder it was
    // not given would create a note it could never read back, and would let it
    // write into an area the user deliberately withheld.
    match &target_note_id {
        // An edit: the target decides, and asking for it through the view
        // refuses an unshared one on exactly the terms a read would.
        Some(target) => match agent.get_note(target).await {
            Ok(_) => {}
            Err(EngineError::NotAuthorized(msg)) => {
                return Ok(error_content_named("propose_not_permitted", &msg, None))
            }
            Err(_) => return Err((-32000, "database error".to_string())),
        },
        // A new note: the destination decides. Validate the path *first*, so a
        // traversal segment is rejected outright rather than being matched
        // against a shared ancestor it does not actually resolve inside.
        None => {
            if let Some(path) = proposed_path.as_deref() {
                if let Err(e) = remstow_engine::validation::validate_path(Some(path)) {
                    return Ok(error_content_named("invalid_path", &e.to_string(), None));
                }
                if !agent.may_read_path(Some(path)).await.map_err(db_err)? {
                    return Ok(error_content_named(
                        "propose_not_permitted",
                        "that folder has not been shared with agents",
                        None,
                    ));
                }
            }
        }
    }

    // The agent's proposed frontmatter, stored plaintext so the triage gate can
    // validate it and accept can materialise it. Must be a JSON object (the
    // wire/FE contract is a map) and bounded — reject a non-object or oversized
    // blob rather than store something the FE will mistype or that bloats the row.
    let frontmatter_json = match args.get("frontmatter") {
        None => None,
        Some(v) if v.is_null() => None,
        Some(v) if v.is_object() => {
            let s = v.to_string();
            if s.len() > MAX_FRONTMATTER_BYTES {
                return Err((-32602, "frontmatter exceeds size limit".to_string()));
            }
            Some(s)
        }
        Some(_) => return Err((-32602, "frontmatter must be a JSON object".to_string())),
    };

    // Agent provenance: optional model + one-line prompt_hint + an opaque
    // session_id for the agent run + a short summary for the queue card.
    // Plaintext metadata; bounded; surfaced in History.
    let prov = Provenance::from_args(args);

    // Type is meaningful for a new note; an edit's type comes from its target.
    let proposed_note_type = if target_note_id.is_none() {
        Some(new_note_type.0.clone())
    } else {
        None
    };

    // Server-side schema validation of the proposed type + frontmatter (new-note
    // proposals only — an edit's type lives on the target). Authoritative: stored
    // on the row and returned to the agent for self-correction.
    let validation = if target_note_id.is_none() {
        let registry = crate::schema_validate::load_registry(agent).await;
        let ref_targets = crate::schema_validate::load_ref_targets(agent).await;
        let fm_value: Value = frontmatter_json
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_else(|| json!({}));
        Some(crate::schema_validate::validate_note(
            &new_note_type.0,
            &fm_value,
            &registry,
            &ref_targets,
        ))
    } else {
        None
    };
    let schema_status = validation
        .as_ref()
        .map(|v| v.schema_status.as_str().to_string());
    let issues_json = validation
        .as_ref()
        .and_then(|v| serde_json::to_string(&v.issues).ok());
    let issues_value = validation
        .as_ref()
        .and_then(|v| serde_json::to_value(&v.issues).ok())
        .unwrap_or(Value::Null);

    // If a target_note_id is given, verify the note exists and belongs to this
    // account, capture its path for the trust check, and remember the snapshot
    // the agent was reading so a later review can say when that copy is stale.
    let mut target_path: Option<String> = None;
    let mut base_snapshot_id: Option<String> = None;
    if let Some(ref nid) = target_note_id {
        let note = engine
            .get_note(account_id, nid)
            .await
            .map_err(|_| (-32000, "database error".to_string()))?
            .ok_or((-32602i32, "target_note_id not found".to_string()))?;
        target_path = note.path;
        base_snapshot_id = engine
            .get_head_snapshot(account_id, nid)
            .await
            .map_err(db_err)?
            .map(|s| s.snapshot_id);
    }
    let sealed_under = match payloads {
        crate::PayloadMode::Sealed => remstow_db::proposals::SEALED_UNDER_SHARED,
        crate::PayloadMode::Plaintext => remstow_db::proposals::SEALED_UNDER_CONTENT,
    };

    let proposal_id = remstow_core::new_proposal_id();
    let now_dt = OffsetDateTime::now_utc();
    let now = now_dt.format(&Rfc3339).unwrap_or_default();

    // Seal the proposal body under the proposal AD for the review path.
    let proposal_ad = remstow_core::ad_for_proposal(&proposal_id, pairing_id);
    let body_ciphertext =
        remstow_core::encrypt_envelope(body.as_bytes(), content_key, &proposal_ad)
            .map_err(|_| (-32000, "encryption failed".to_string()))?;

    // The path the trust decision is anchored to: the target note's path for an
    // edit, the proposed destination for a new note. Unfiled (None) is never
    // trusted.
    let effective_path = if target_note_id.is_some() {
        target_path.clone()
    } else {
        proposed_path.clone()
    };

    // Decide auto-accept: the folder is trusted AND the pairing is under its
    // rolling-hour budget AND the proposal has no hard schema issue. Any failing
    // falls the proposal back to the normal pending review queue — a hard
    // new-note violation is never committed unreviewed (the user resolves it in
    // triage). Edits aren't schema-validated here, so they're unaffected.
    //
    // The trust lookup and the rolling budget both need the database, so the
    // engine owns them; the schema verdict needs the body and the account's type
    // registry, so it stays here and arrives as a parameter. MCP previously kept
    // its own copy of this decision, which is what the engine's version was
    // written to replace.
    let verdict = if validation
        .as_ref()
        .is_some_and(|v| v.schema_status == crate::schema_validate::SchemaStatus::Hard)
    {
        SchemaVerdict::HardIssue
    } else {
        SchemaVerdict::Clean
    };
    // A remote copy has no files and no reviewer in front of it. Trusted-folder
    // auto-accept needs the real vault, so sealed deployments always queue.
    let auto_accept = if *payloads == crate::PayloadMode::Sealed {
        false
    } else {
        engine
            .auto_accept_decision(account_id, pairing_id, effective_path.as_deref(), verdict)
            .await
            .map_err(db_err)?
    };

    if auto_accept {
        return auto_accept_proposal(
            engine,
            account_id,
            pairing_id,
            content_key,
            *payloads,
            *notes_root,
            &proposal_id,
            target_note_id.as_deref(),
            effective_path.as_deref(),
            &new_note_type,
            frontmatter_json.as_deref(),
            schema_status.as_deref(),
            issues_json.as_deref(),
            &prov,
            body,
            &body_ciphertext,
            &now,
            base_snapshot_id.as_deref(),
            sealed_under,
        )
        .await;
    }

    // ── Pending path (untrusted folder, or budget exhausted) ─────────────────
    let row = ProposalRow {
        proposal_id: proposal_id.clone(),
        account_id: account_id.to_string(),
        target_note_id,
        pairing_id: pairing_id.to_string(),
        body_ciphertext: body_ciphertext.clone(),
        nonce: String::new(),
        associated_data: String::new(),
        status: ProposalStatus::Pending,
        resolution_reason_ciphertext: None,
        created_at: now.clone(),
        resolved_at: None,
        hints_json: None,
        auto_accepted: false,
        note_type: proposed_note_type,
        frontmatter_json,
        // The destination the agent asked for, carried so the reviewed-accept
        // path files the note where it was proposed rather than naming it after
        // its title. Validated and permission-checked above. New notes only:
        // an edit lands wherever its target lives *at accept time*, so a copy
        // taken now would be a path that goes stale the moment the note moves.
        path: proposed_path.clone(),
        schema_status: schema_status.clone(),
        issues_json: issues_json.clone(),
        model: prov.model.clone(),
        prompt_hint: prov.prompt_hint.clone(),
        summary: prov.summary.clone(),
        session_id: prov.session_id.clone(),
        base_snapshot_id,
        sealed_under: sealed_under.into(),
    };

    engine
        .create_proposal(account_id, &row)
        .await
        .map_err(|_| (-32000, "database error".to_string()))?;

    // Compute overlap hints if embeddings available.
    let mut computed_hints: Vec<serde_json::Value> = vec![];
    if let (Some(_worker), Some(ref target_id)) = (embedding_worker, &row.target_note_id) {
        if let Ok(Some(target_emb)) = engine.get_note_embedding(account_id, target_id).await {
            if let Some(target_vec) = EmbeddingWorker::decrypt_vector(
                &target_emb.vector_ciphertext,
                content_key,
                target_id,
            ) {
                if let Ok(all_embs) = engine.list_embeddings(account_id).await {
                    let scored = score_overlaps(&all_embs, target_id, &target_vec, content_key);
                    // One fetch for every match, rather than one per match: this
                    // runs on the propose path, so its cost tracked vault size.
                    let ids: Vec<&str> = scored.iter().map(|(id, _)| id.as_str()).collect();
                    // Through the agent view, not the engine. This block reports
                    // which existing notes resemble what is being proposed, and
                    // it reports their PATHS -- so unscoped it hands over the
                    // shape of the unshared vault without any read tool being
                    // called. A scored id with no readable row simply drops out
                    // below, exactly as a deleted one does.
                    let paths: std::collections::HashMap<String, String> = agent
                        .get_notes_by_ids(&ids)
                        .await
                        .unwrap_or_default()
                        .into_iter()
                        .map(|n| (n.note_id, n.path.unwrap_or_default()))
                        .collect();
                    // A scored id with no row (deleted since indexing) is
                    // dropped, as it was when each was fetched individually.
                    let similar: Vec<Value> = scored
                        .iter()
                        .filter_map(|(id, sim)| {
                            paths.get(id).map(|path| {
                                serde_json::json!({
                                    "note_id": id,
                                    "path": path,
                                    "similarity": sim
                                })
                            })
                        })
                        .collect();
                    if !similar.is_empty() {
                        computed_hints.push(serde_json::json!({
                            "kind": "overlap",
                            "similar_notes": similar
                        }));
                    }
                }
            }
        }
    }
    // Store hints in proposal row if computed.
    if !computed_hints.is_empty() {
        let hints_json = serde_json::to_string(&computed_hints).unwrap_or_default();
        let _ = engine
            .set_proposal_hints(account_id, &proposal_id, &hints_json)
            .await;
    }

    // Emit a proposal.created event through the engine (durable ring-buffer for
    // WS replay + live fan-out to connected clients). Best-effort: an emit
    // failure must not fail the accepted-into-queue proposal.
    let event_payload = json!({
        "type": "proposal.created",
        "proposal": {
            "proposal_id": &proposal_id,
            "account_id": account_id,
            "target_note_id": row.target_note_id,
            "pairing_id": pairing_id,
            "body_ciphertext": body_ciphertext,
            "nonce": row.nonce,
            "associated_data": row.associated_data,
            "status": "pending",
            "created_at": &now,
            "resolved_at": null,
            "resolution_reason_ciphertext": null,
            "schema_status": schema_status,
            "issues": issues_value
        }
    });
    let _ = engine
        .emit_event(account_id, "proposal.created", &event_payload, &now)
        .await;

    Ok(json!({
        "content": [{
            "type": "text",
            "text": serde_json::to_string(&json!({
                "proposal_id": &proposal_id,
                "status": "pending",
                "created_at": now,
                // Returned so the agent can self-correct a flagged proposal.
                "schema_status": schema_status,
                "issues": issues_value
            })).unwrap_or_default()
        }],
        "isError": false,
        "proposal_id": &proposal_id
    }))
}

// ── propose_note_create / _edit / _append (the explicit write split) ──────────
//
// All three normalise their args into the shared `propose_note` shape and
// delegate — so validation, trusted-folder auto-accept, provenance, and the
// Wave-2 snapshot materialisation are inherited, not duplicated.

/// Propose a NEW note. Ignores any `target_note_id`; carries type/frontmatter/
/// body/path/summary/provenance straight through.
pub async fn propose_note_create(
    ctx: &ProposeCtx<'_>,
    args: &Value,
) -> Result<Value, (i32, String)> {
    let mut a = args.clone();
    if let Some(o) = a.as_object_mut() {
        o.remove("target_note_id");
    }
    propose_note(ctx, &a).await
}

/// Propose an EDIT (whole-body) to an existing note. `note_id` becomes the
/// target; an edit's type/frontmatter/path come from the target, not the agent.
pub async fn propose_note_edit(ctx: &ProposeCtx<'_>, args: &Value) -> Result<Value, (i32, String)> {
    let agent = ctx.agent;
    let note_id = args
        .get("note_id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or((-32602i32, "missing required argument: note_id".to_string()))?
        .to_string();

    // Conflict detection: if the agent echoes a head_op_id and the note's head
    // has since moved, refuse — the agent must re-read and re-propose. Absent =>
    // skip the check (the proposal is created and the user resolves any race).
    if let Some(expected) = args.get("head_op_id").and_then(|v| v.as_str()) {
        // Refuse first. Answering "the head moved" for an unshared note would
        // report a fact about it, which is disclosure by another route.
        match agent.get_note(&note_id).await {
            Ok(_) => {}
            Err(EngineError::NotAuthorized(msg)) => {
                return Ok(error_content_named("propose_not_permitted", &msg, None))
            }
            Err(_) => return Err((-32000, "database error".to_string())),
        }
        let head = agent
            .engine_unscoped()
            .note_head_marker(agent.account_id(), &note_id)
            .await
            .map_err(db_err)?;
        if head.as_deref() != Some(expected) {
            return Ok(error_content_named(
                "head_op_mismatch",
                "the note changed since you read it; re-read and re-propose",
                head.map(|h| json!({ "current_head_op_id": h })),
            ));
        }
    }

    let mut a = args.clone();
    if let Some(o) = a.as_object_mut() {
        o.insert("target_note_id".into(), json!(note_id));
        o.remove("note_id");
        o.remove("head_op_id");
        o.remove("type");
        o.remove("frontmatter");
        o.remove("path");
    }
    propose_note(ctx, &a).await
}

/// Propose appending `content` to a note — the common "add to the end" pattern.
/// Reads the current body (the MCP layer holds the content key), produces the
/// appended whole body, and routes it through the edit path.
pub async fn propose_note_append(
    ctx: &ProposeCtx<'_>,
    args: &Value,
) -> Result<Value, (i32, String)> {
    let (agent, content_key) = (ctx.agent, ctx.content_key);
    let note_id = args
        .get("note_id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or((-32602i32, "missing required argument: note_id".to_string()))?;
    let content = args
        .get("content")
        .and_then(|v| v.as_str())
        .ok_or((-32602i32, "missing required argument: content".to_string()))?;
    // Bound `content` up front: the appended body is capped inside propose_note,
    // but reject an oversized append before doing the snapshot decrypt + concat.
    if content.len() > MAX_PROPOSAL_BODY_BYTES {
        return Ok(error_content_named(
            "body_too_large",
            "content exceeds the 1 MiB limit",
            Some(json!({ "limit_bytes": MAX_PROPOSAL_BODY_BYTES })),
        ));
    }
    let section_heading = args
        .get("section_heading")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty());

    // Appending decrypts the note's current body, so this is a read as much as
    // a write and is scoped as one.
    let note = match agent.get_note(note_id).await {
        Ok(Some(note)) => note,
        Ok(None) => return Ok(error_content_named("note_not_found", "no such note", None)),
        Err(EngineError::NotAuthorized(msg)) => {
            return Ok(error_content_named("propose_not_permitted", &msg, None))
        }
        Err(_) => return Err((-32000, "database error".to_string())),
    };
    if note.deleted_at.is_some() {
        return Ok(error_content_named(
            "note_deleted",
            "note has been deleted",
            None,
        ));
    }
    let snapshot = agent
        .get_head_snapshot(note_id)
        .await
        .map_err(db_err)?
        .ok_or((-32000, "note snapshot not found".to_string()))?;
    let body_bytes = note_body_bytes(
        &snapshot,
        content_key,
        ctx.payloads,
        "could not decrypt note",
    )?;
    let body =
        String::from_utf8(body_bytes).map_err(|_| (-32000, "note is not utf-8".to_string()))?;
    let new_body = append_to_body(&body, section_heading, content);

    let mut a = json!({ "target_note_id": note_id, "body": new_body });
    if let Some(s) = args.get("summary") {
        a["summary"] = s.clone();
    }
    if let Some(p) = args.get("provenance") {
        a["provenance"] = p.clone();
    }
    propose_note(ctx, &a).await
}

/// Append `content` to a markdown body. With no `section_heading`, it goes at
/// the end. With one, it's appended to the end of the section with exactly that
/// heading (before the next heading), or a new `## heading` section is created
/// at the end if none matches.
fn append_to_body(body: &str, section_heading: Option<&str>, content: &str) -> String {
    let trimmed = body.trim_end();
    let Some(heading) = section_heading else {
        return if trimmed.is_empty() {
            content.to_string()
        } else {
            format!("{trimmed}\n\n{content}")
        };
    };
    let lines: Vec<&str> = body.lines().collect();
    let heading_idx = lines
        .iter()
        .position(|l| l.starts_with('#') && l.trim_start_matches('#').trim() == heading);
    match heading_idx {
        Some(i) => {
            // End of that section = the next heading line, or end of body.
            let next = lines[i + 1..]
                .iter()
                .position(|l| l.starts_with('#'))
                .map(|p| i + 1 + p)
                .unwrap_or(lines.len());
            let mut out: Vec<String> = lines[..next].iter().map(|s| (*s).to_string()).collect();
            while out.last().is_some_and(|l| l.trim().is_empty()) {
                out.pop();
            }
            out.push(String::new());
            out.push(content.to_string());
            if next < lines.len() {
                out.push(String::new());
                out.extend(lines[next..].iter().map(|s| (*s).to_string()));
            }
            out.join("\n")
        }
        None => {
            if trimmed.is_empty() {
                format!("## {heading}\n\n{content}")
            } else {
                format!("{trimmed}\n\n## {heading}\n\n{content}")
            }
        }
    }
}

/// Commit a proposal that targets a trusted folder, server-side, without it
/// ever entering the pending review queue. The SAME plaintext is re-sealed
/// under the committed-note AD (snapshot for a new note, `replace_body` op for
/// an edit) — byte-identical to what the browser's `materializeProposal`
/// produces — so the server never persists plaintext and the committed
/// ciphertext decrypts cleanly on the client. The proposal row is still written
/// (status `accepted`, `auto_accepted = true`) for the History audit trail and
/// the Undo affordance.
#[allow(clippy::too_many_arguments)]
async fn auto_accept_proposal(
    engine: &Engine,
    account_id: &str,
    pairing_id: &str,
    content_key: &[u8; 32],
    payloads: crate::PayloadMode,
    notes_root: Option<&std::path::Path>,
    proposal_id: &str,
    target_note_id: Option<&str>,
    effective_path: Option<&str>,
    new_note_type: &NoteType,
    frontmatter_json: Option<&str>,
    schema_status: Option<&str>,
    issues_json: Option<&str>,
    prov: &Provenance,
    body: &str,
    proposal_body_ciphertext: &str,
    now: &str,
    base_snapshot_id: Option<&str>,
    sealed_under: &str,
) -> Result<Value, (i32, String)> {
    // Materialise what the engine will persist. On the relay the SAME plaintext
    // is re-sealed under the committed AD (a fresh snapshot for a new note,
    // plus a `replace_body` op for an edit) so the server never rests
    // plaintext and the committed ciphertext decrypts cleanly on the client.
    // On the desktop loopback the vault is files on disk: the payload stays
    // plaintext, exactly as the user's own writes do. MCP mints the ids and
    // (when sealing) seals here; the engine persists them verbatim in one
    // transaction.
    // The new note's file, built once and used twice: its frontmatter is what the
    // index row records, and (on the desktop) it is what lands on disk. Deriving
    // the two separately is how they drift, and the next rescan then rewrites
    // the index to match the file. `None` for an edit, whose frontmatter belongs
    // to the target note and is never the agent's to set.
    let mut new_note_file: Option<remstow_files::NoteFile> = None;
    let (commit, committed_note_id): (AutoAcceptCommit, String) =
        if let Some(note_id) = target_note_id {
            let op_ciphertext = match payloads {
                crate::PayloadMode::Sealed => {
                    let op_ad = remstow_core::ad_for_op_under_proposal(proposal_id);
                    remstow_core::encrypt_envelope(body.as_bytes(), content_key, &op_ad)
                        .map_err(|_| (-32000, "encryption failed".to_string()))?
                }
                crate::PayloadMode::Plaintext => body.to_string(),
            };
            // Materialise a fresh snapshot too, so reads reflect the accepted edit;
            // same `now` as the op so undo (which deletes both by timestamp) reverts
            // them together.
            let snapshot_id = remstow_core::new_snapshot_id();
            let snap_ciphertext = match payloads {
                crate::PayloadMode::Sealed => {
                    let snap_ad = remstow_core::ad_for_snapshot(note_id, &snapshot_id);
                    remstow_core::encrypt_envelope(body.as_bytes(), content_key, &snap_ad)
                        .map_err(|_| (-32000, "encryption failed".to_string()))?
                }
                crate::PayloadMode::Plaintext => body.to_string(),
            };
            let commit = AutoAcceptCommit::Edit {
                note_id: note_id.to_string(),
                // The accepted edit carries its agent provenance as immutable history.
                ops: vec![OpInput {
                    kind: "replace_body".to_string(),
                    payload_ciphertext: op_ciphertext,
                    nonce: String::new(),
                    associated_data: String::new(),
                }],
                provenance: OwnedOpProvenance {
                    pairing_id: Some(pairing_id.to_string()),
                    model: prov.model.clone(),
                    prompt_hint: prov.prompt_hint.clone(),
                    session_id: prov.session_id.clone(),
                },
                snapshot: MaterializedSnapshotInput {
                    snapshot_id,
                    payload: snap_ciphertext,
                },
            };
            (commit, note_id.to_string())
        } else {
            let note_id = remstow_core::new_note_id();
            let snapshot_id = remstow_core::new_snapshot_id();
            let ciphertext = match payloads {
                crate::PayloadMode::Sealed => {
                    let snap_ad = remstow_core::ad_for_snapshot(&note_id, &snapshot_id);
                    remstow_core::encrypt_envelope(body.as_bytes(), content_key, &snap_ad)
                        .map_err(|_| (-32000, "encryption failed".to_string()))?
                }
                crate::PayloadMode::Plaintext => body.to_string(),
            };
            // The agent's frontmatter materialises onto the note, exactly as it
            // does when a person accepts the same proposal from the queue.
            // Auto-accept is only reached with a clean schema verdict, so this
            // is frontmatter the type already validated.
            let supplied: Option<Value> = frontmatter_json
                .map(serde_json::from_str)
                .transpose()
                .map_err(|_| (-32000, "stored frontmatter is not valid JSON".to_string()))?;
            let mut file = remstow_files::NoteFile {
                frontmatter: remstow_files::Frontmatter::for_new_note(
                    &new_note_type.0,
                    supplied.as_ref(),
                ),
                body: body.to_string(),
            };
            file.stamp_id(&note_id);
            let frontmatter = Value::Object(file.frontmatter.to_json()).to_string();
            new_note_file = Some(file);
            let note_row = NoteRow {
                note_id: note_id.clone(),
                account_id: account_id.to_string(),
                note_type: new_note_type.clone(),
                path: effective_path.map(str::to_string),
                frontmatter,
                structure: None,
                created_at: now.to_string(),
                updated_at: now.to_string(),
                deleted_at: None,
                // New notes have no op to carry provenance — record it on the note.
                origin_pairing_id: Some(pairing_id.to_string()),
                origin_model: prov.model.clone(),
                origin_prompt_hint: prov.prompt_hint.clone(),
                origin_session_id: prov.session_id.clone(),
            };
            let commit = AutoAcceptCommit::NewNote {
                note: note_row,
                snapshot: MaterializedSnapshotInput {
                    snapshot_id,
                    payload: ciphertext,
                },
            };
            (commit, note_id)
        };

    // A local vault is files on disk: the index row alone is a note a rescan
    // would tombstone, so the file is written here, before the engine commit —
    // the desktop's own create path uses the same order (file first, then the
    // index; a rescan heals either survivor). Frontmatter the app does not
    // model is preserved on an edit by reading the file and replacing only its
    // body.
    if let Some(root) = notes_root {
        match (payloads, target_note_id, effective_path) {
            (crate::PayloadMode::Plaintext, Some(note_id), Some(path)) => {
                let mut file = match remstow_files::read_note(root, path) {
                    Ok(file) => file,
                    Err(e) => {
                        return Err((-32000, format!("could not read the note to edit: {e}")))
                    }
                };
                file.body = body.to_string();
                remstow_files::write_note(root, path, &file)
                    .map_err(|e| (-32000, format!("could not write the note: {e}")))?;
                let _ = note_id;
            }
            (crate::PayloadMode::Plaintext, None, Some(path)) => {
                if let Some(file) = &new_note_file {
                    remstow_files::write_note(root, path, file)
                        .map_err(|e| (-32000, format!("could not write the note: {e}")))?;
                }
            }
            _ => {}
        }
    }

    // Record the proposal as already-accepted for the History audit trail.
    let row = ProposalRow {
        proposal_id: proposal_id.to_string(),
        account_id: account_id.to_string(),
        target_note_id: target_note_id.map(str::to_string),
        // New notes only, matching the pending path: for an edit,
        // `effective_path` is the target note's current path, not something the
        // agent proposed, and it goes stale the moment the note is moved.
        path: match target_note_id {
            Some(_) => None,
            None => effective_path.map(str::to_string),
        },
        pairing_id: pairing_id.to_string(),
        body_ciphertext: proposal_body_ciphertext.to_string(),
        nonce: String::new(),
        associated_data: String::new(),
        status: ProposalStatus::Accepted,
        resolution_reason_ciphertext: None,
        created_at: now.to_string(),
        resolved_at: Some(now.to_string()),
        hints_json: None,
        auto_accepted: true,
        note_type: if target_note_id.is_none() {
            Some(new_note_type.0.clone())
        } else {
            None
        },
        frontmatter_json: frontmatter_json.map(str::to_string),
        schema_status: schema_status.map(str::to_string),
        issues_json: issues_json.map(str::to_string),
        model: prov.model.clone(),
        prompt_hint: prov.prompt_hint.clone(),
        summary: prov.summary.clone(),
        session_id: prov.session_id.clone(),
        base_snapshot_id: base_snapshot_id.map(str::to_string),
        sealed_under: sealed_under.to_string(),
    };
    // Persist the materialisation + the accepted proposal + both events in one
    // transaction. MCP's minted ids are used verbatim (they bind the sealed AD).
    // The proposal.resolved payload (transport shape) is projected from the
    // persisted row; the engine emits it plus a note.updated, both durable in the
    // transaction and fanned out after commit.
    engine
        .commit_auto_accepted(
            account_id,
            row,
            commit,
            |p| {
                json!({
                    "type": "proposal.resolved",
                    "proposal": {
                        "proposal_id": p.proposal_id,
                        "account_id": p.account_id,
                        "target_note_id": p.target_note_id,
                        "pairing_id": p.pairing_id,
                        "body_ciphertext": p.body_ciphertext,
                        "nonce": p.nonce,
                        "associated_data": p.associated_data,
                        "status": p.status,
                        "created_at": p.created_at,
                        "resolved_at": p.resolved_at,
                        "resolution_reason_ciphertext": p.resolution_reason_ciphertext,
                        "auto_accepted": p.auto_accepted
                    }
                })
            },
            now,
        )
        .await
        .map_err(|_| (-32000, "database error".to_string()))?;

    Ok(json!({
        "content": [{
            "type": "text",
            "text": serde_json::to_string(&json!({
                "proposal_id": proposal_id,
                "status": "accepted",
                "auto_accepted": true,
                "note_id": committed_note_id,
                "created_at": now
            })).unwrap_or_default()
        }],
        "isError": false,
        "proposal_id": proposal_id,
        "auto_accepted": true
    }))
}

#[cfg(test)]
mod append_tests {
    use super::append_to_body;

    #[test]
    fn appends_at_the_end_with_no_heading() {
        assert_eq!(append_to_body("a\n\nb", None, "c"), "a\n\nb\n\nc");
        assert_eq!(append_to_body("", None, "c"), "c");
    }

    #[test]
    fn creates_a_new_section_when_heading_is_absent() {
        assert_eq!(
            append_to_body("intro", Some("Log"), "entry"),
            "intro\n\n## Log\n\nentry"
        );
    }

    #[test]
    fn appends_into_an_existing_section_before_the_next_heading() {
        let body = "## Log\n\nfirst\n\n## Notes\n\nx";
        let out = append_to_body(body, Some("Log"), "second");
        // The new line lands at the end of the Log section, before ## Notes.
        assert!(out.contains("first\n\nsecond"));
        assert!(out.find("second").unwrap() < out.find("## Notes").unwrap());
    }
}

#[cfg(test)]
mod propose_tests {
    use super::*;
    use remstow_db::{accounts::AccountRow, pairings::PairingRow, AccountStatus};
    use serde_json::json;

    /// Build a stored embedding row the way the worker would, so the scan is
    /// exercised against real ciphertext rather than a stub.
    fn sealed_row(note_id: &str, vector: &[f32], key: &[u8; 32]) -> EmbeddingRow {
        let sealed = EmbeddingWorker::seal(vector, key, note_id).unwrap();
        EmbeddingRow {
            note_id: sealed.note_id,
            account_id: "ACRN-T".into(),
            model_version: sealed.model_version,
            vector_ciphertext: sealed.vector_ciphertext,
            associated_data: sealed.associated_data,
            created_at: "2026-01-01T00:00:00Z".into(),
            updated_at: "2026-01-01T00:00:00Z".into(),
        }
    }

    #[test]
    fn score_overlaps_keeps_only_close_vectors_and_skips_the_target() {
        let key = [0x77u8; 32];
        let target = vec![1.0f32, 0.0, 0.0];

        let rows = vec![
            // Identical direction: similarity 1.0, well over the threshold.
            sealed_row("note-same", &[2.0, 0.0, 0.0], &key),
            // Orthogonal: similarity 0.0, nowhere near it.
            sealed_row("note-far", &[0.0, 1.0, 0.0], &key),
            // The target itself must never appear in its own overlap hint.
            sealed_row("note-target", &target, &key),
        ];

        let scored = score_overlaps(&rows, "note-target", &target, &key);
        let ids: Vec<&str> = scored.iter().map(|(id, _)| id.as_str()).collect();
        assert_eq!(ids, vec!["note-same"]);
        assert!(scored[0].1 > OVERLAP_THRESHOLD);
    }

    /// A row sealed for a different note (or under another key) cannot be
    /// decrypted here; it must be skipped, not treated as a match.
    #[test]
    fn score_overlaps_skips_vectors_it_cannot_decrypt() {
        let key = [0x77u8; 32];
        let target = vec![1.0f32, 0.0, 0.0];

        let mut row = sealed_row("note-a", &[1.0, 0.0, 0.0], &key);
        row.note_id = "note-relabelled".into(); // AD no longer matches

        assert!(score_overlaps(&[row], "note-target", &target, &key).is_empty());
    }

    /// In-memory engine (no live sink) with one account + pairing and a
    /// throwaway content key — the minimum propose_note needs. Returns the pool
    /// too, for read-back assertions.
    async fn harness() -> (Engine, remstow_db::DbPool, [u8; 32]) {
        let db = remstow_db::pool::test_pool().await;
        remstow_db::accounts::insert(
            &db,
            &AccountRow {
                account_id: "ACRN-T".into(),
                passphrase_hash: "h".into(),
                kdf_params: "{}".into(),
                status: AccountStatus::Active,
                paid_through_at: None,
                last_login_at: None,
                polar_customer_id: None,
                created_at: "2026-01-01T00:00:00Z".into(),
            },
        )
        .await
        .unwrap();
        remstow_db::pairings::insert(
            &db,
            &PairingRow {
                pairing_id: "pair-t".into(),
                account_id: "ACRN-T".into(),
                label: "Test".into(),
                wrapped_content_key: Some("w".into()),
                pairing_key: Some("k".into()),
                bearer_token_hash: Some("b".into()),
                expires_at: None,
                created_at: "2026-01-01T00:00:00Z".into(),
                last_used_at: None,
                revoked_at: None,
                rate_limit_per_minute: None,
                auto_accept_hourly_cap: None,
            },
        )
        .await
        .unwrap();
        let engine = Engine::without_sink(db.clone());
        (engine, db, [7u8; 32])
    }

    fn response_text(res: &Value) -> Value {
        let text = res["content"][0]["text"].as_str().unwrap();
        serde_json::from_str(text).unwrap()
    }

    /// The four things a propose call needs, for a test that only varies args.
    ///
    /// Takes the view by reference rather than making one: it borrows the
    /// engine, so it has to outlive the context and therefore has to live in
    /// the test's own scope.
    fn ctx<'a>(agent: &'a AgentView<'a>, key: &'a [u8; 32]) -> ProposeCtx<'a> {
        ctx_mode(agent, key, crate::PayloadMode::Plaintext)
    }

    fn ctx_sealed<'a>(agent: &'a AgentView<'a>, key: &'a [u8; 32]) -> ProposeCtx<'a> {
        ctx_mode(agent, key, crate::PayloadMode::Sealed)
    }

    fn ctx_mode<'a>(
        agent: &'a AgentView<'a>,
        key: &'a [u8; 32],
        payloads: crate::PayloadMode,
    ) -> ProposeCtx<'a> {
        ProposeCtx {
            agent,
            pairing_id: "pair-t",
            content_key: key,
            embedding_worker: &None,
            payloads,
            notes_root: None,
        }
    }

    /// Share a folder with agents. Tests that expect an agent to see or write
    /// anything have to say so now: the default is that it sees nothing.
    async fn share(db: &remstow_db::DbPool, folder: &str) {
        remstow_db::folder_settings::set_agent_readable(
            db,
            "ACRN-T",
            folder,
            Some(true),
            remstow_db::folder_settings::RuleKind::Folder,
            "2026-01-01T00:00:00Z",
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn returns_and_stores_schema_status_for_a_flagged_proposal() {
        let (engine, db, key) = harness().await;
        let agent = engine.as_agent("ACRN-T");
        // A new decision note missing its required `status` → hard.
        let args = json!({
            "type": "decision",
            "body": "the body",
            "frontmatter": { "date": "2026-01-01" }
        });
        let res = propose_note(&ctx(&agent, &key), &args).await.unwrap();

        // Returned to the agent for self-correction.
        let parsed = response_text(&res);
        assert_eq!(parsed["schema_status"], "hard");
        assert!(parsed["issues"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["key"] == "status" && i["kind"] == "missing_required"));

        // Persisted on the row.
        let pid = res["proposal_id"].as_str().unwrap();
        let row = remstow_db::proposals::get_by_id(&db, pid, "ACRN-T")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.schema_status.as_deref(), Some("hard"));
        assert!(row.issues_json.unwrap().contains("missing_required"));
    }

    #[tokio::test]
    async fn clean_proposal_has_clean_status() {
        let (engine, _db, key) = harness().await;
        let agent = engine.as_agent("ACRN-T");
        let args = json!({
            "type": "capture",
            "body": "b",
            "frontmatter": { "date": "2026-01-01" }
        });
        let res = propose_note(&ctx(&agent, &key), &args).await.unwrap();
        assert_eq!(response_text(&res)["schema_status"], "clean");
    }

    #[tokio::test]
    async fn hard_invalid_into_trusted_folder_falls_back_to_pending() {
        let (engine, db, key) = harness().await;
        let agent = engine.as_agent("ACRN-T");
        remstow_db::folder_settings::upsert(
            &db,
            "ACRN-T",
            "captures",
            true,
            remstow_db::folder_settings::RuleKind::Folder,
            "2026-01-01T00:00:00Z",
        )
        .await
        .unwrap();
        // Trusted is not the same as shared, and an agent may only propose
        // where it can see. A folder that is trusted but unshared cannot be
        // proposed into at all, which is why the two are set together here.
        share(&db, "captures").await;
        // A decision missing its required `status` is hard → must not auto-accept.
        let args = json!({
            "type": "decision",
            "path": "captures/x.md",
            "body": "b",
            "frontmatter": { "date": "2026-01-01" }
        });
        let res = propose_note(&ctx(&agent, &key), &args).await.unwrap();

        assert_eq!(response_text(&res)["status"], "pending");
        assert!(res.get("auto_accepted").and_then(Value::as_bool) != Some(true));
        let pid = res["proposal_id"].as_str().unwrap();
        let row = remstow_db::proposals::get_by_id(&db, pid, "ACRN-T")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.status, remstow_db::ProposalStatus::Pending);
        assert!(!row.auto_accepted);
    }

    /// A queued proposal keeps the destination the agent asked for.
    ///
    /// The path was read here (to check the folder was shared, and to decide
    /// auto-accept) and then thrown away -- there was no column for it. Every
    /// proposal that reached the review queue therefore lost its destination,
    /// and accept named the note after its frontmatter title instead, or
    /// "Untitled" at the vault root when there was no title.
    #[tokio::test]
    async fn a_queued_proposal_keeps_its_proposed_path() {
        let (engine, db, key) = harness().await;
        let agent = engine.as_agent("ACRN-T");
        // Shared but NOT trusted: the proposal queues rather than auto-accepting,
        // which is the route that dropped the path (and the only route a relay
        // proposal can take, since a sealed payload never auto-accepts).
        share(&db, "captures").await;
        let args = json!({
            "type": "capture",
            "path": "captures/mcp-connection-test",
            "body": "b",
        });
        let res = propose_note(&ctx(&agent, &key), &args).await.unwrap();
        assert_eq!(response_text(&res)["status"], "pending");

        let pid = res["proposal_id"].as_str().unwrap();
        let row = remstow_db::proposals::get_by_id(&db, pid, "ACRN-T")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.path.as_deref(), Some("captures/mcp-connection-test"));
    }

    /// An edit stores no path: it lands wherever its target note lives at
    /// accept time, so a copy taken now would go stale the moment the note is
    /// moved. The target's own path is the answer, not a snapshot of it.
    #[tokio::test]
    async fn an_edit_proposal_stores_no_path() {
        let (engine, db, key) = harness().await;
        let agent = engine.as_agent("ACRN-T");
        share(&db, "captures").await;
        remstow_db::notes::insert(
            &db,
            &remstow_db::notes::NoteRow {
                note_id: "note-pathless-edit".into(),
                account_id: "ACRN-T".into(),
                note_type: NoteType::new("capture"),
                path: Some("captures/target".into()),
                frontmatter: "{}".into(),
                structure: None,
                created_at: "2026-01-01T00:00:00Z".into(),
                updated_at: "2026-01-01T00:00:00Z".into(),
                deleted_at: None,
                origin_pairing_id: None,
                origin_model: None,
                origin_prompt_hint: None,
                origin_session_id: None,
            },
        )
        .await
        .unwrap();

        let res = propose_note(
            &ctx(&agent, &key),
            &json!({ "target_note_id": "note-pathless-edit", "body": "edited" }),
        )
        .await
        .unwrap();
        let pid = res["proposal_id"].as_str().unwrap();
        let row = remstow_db::proposals::get_by_id(&db, pid, "ACRN-T")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.target_note_id.as_deref(), Some("note-pathless-edit"));
        assert!(
            row.path.is_none(),
            "an edit must not snapshot its target's path, got {:?}",
            row.path
        );
    }

    #[tokio::test]
    async fn clean_into_trusted_folder_auto_accepts() {
        let (engine, db, key) = harness().await;
        let agent = engine.as_agent("ACRN-T");
        remstow_db::folder_settings::upsert(
            &db,
            "ACRN-T",
            "captures",
            true,
            remstow_db::folder_settings::RuleKind::Folder,
            "2026-01-01T00:00:00Z",
        )
        .await
        .unwrap();
        // Trusted is not the same as shared, and an agent may only propose
        // where it can see. A folder that is trusted but unshared cannot be
        // proposed into at all, which is why the two are set together here.
        share(&db, "captures").await;
        let args = json!({
            "type": "capture",
            "path": "captures/x.md",
            "body": "b",
            "frontmatter": { "date": "2026-01-01" }
        });
        let res = propose_note(&ctx(&agent, &key), &args).await.unwrap();
        assert_eq!(res["auto_accepted"], json!(true));
        assert_eq!(response_text(&res)["status"], "accepted");

        // The agent's frontmatter materialises onto the note, the same as when
        // a person accepts the proposal from the queue. This used to assert the
        // opposite -- a "deferral guard" pinning `{}` in place -- which is how an
        // agent's `date` came to vanish in exactly the folders a user trusts.
        let text = response_text(&res);
        let note_id = text["note_id"].as_str().unwrap();
        let note = remstow_db::notes::get_by_id(&db, note_id, "ACRN-T")
            .await
            .unwrap()
            .unwrap();
        let fm: Value = serde_json::from_str(&note.frontmatter).unwrap();
        assert_eq!(fm["date"], "2026-01-01");
        assert_eq!(fm["type"], "capture");
        // The proposal row keeps its own copy for History, unchanged.
        let pid = res["proposal_id"].as_str().unwrap();
        let row = remstow_db::proposals::get_by_id(&db, pid, "ACRN-T")
            .await
            .unwrap()
            .unwrap();
        assert!(row.frontmatter_json.unwrap().contains("date"));
    }

    /// The desktop half: the vault is files on disk, and the file is the truth.
    ///
    /// An index row carrying frontmatter the file lacks is rewritten to match
    /// the file on the next rescan, so the frontmatter has to reach the FILE --
    /// and so does `type:`, or a rescan has nothing to read the type back from.
    /// No test passed a notes directory before this one, which is how the file
    /// write shipped with an empty frontmatter unnoticed.
    #[tokio::test]
    async fn auto_accept_writes_the_agents_frontmatter_into_the_file() {
        let (engine, db, key) = harness().await;
        let agent = engine.as_agent("ACRN-T");
        remstow_db::folder_settings::upsert(
            &db,
            "ACRN-T",
            "decisions",
            true,
            remstow_db::folder_settings::RuleKind::Folder,
            "2026-01-01T00:00:00Z",
        )
        .await
        .unwrap();
        share(&db, "decisions").await;
        let dir = tempfile::tempdir().unwrap();
        let mut ctx = ctx(&agent, &key);
        ctx.notes_root = Some(dir.path());

        // Not the default type, so a missing `type:` line would be visible:
        // a rescan would read the note back as a capture.
        let args = json!({
            "type": "decision",
            "path": "decisions/pick-a-db",
            "body": "We picked SQLite.",
            "frontmatter": { "status": "accepted", "date": "2026-01-01" }
        });
        let res = propose_note(&ctx, &args).await.unwrap();
        assert_eq!(res["auto_accepted"], json!(true));
        let note_id = response_text(&res)["note_id"].as_str().unwrap().to_string();

        let file = remstow_files::read_note(dir.path(), "decisions/pick-a-db").unwrap();
        assert_eq!(file.frontmatter.get("type"), Some(json!("decision")));
        assert_eq!(file.frontmatter.get("status"), Some(json!("accepted")));
        assert_eq!(file.frontmatter.get("date"), Some(json!("2026-01-01")));
        assert_eq!(file.stamped_id().as_deref(), Some(note_id.as_str()));
        assert_eq!(file.body.trim(), "We picked SQLite.");

        // And the index agrees with the file from the first moment, so the next
        // rescan finds nothing to change.
        let note = remstow_db::notes::get_by_id(&db, &note_id, "ACRN-T")
            .await
            .unwrap()
            .unwrap();
        let indexed: Value = serde_json::from_str(&note.frontmatter).unwrap();
        assert_eq!(
            indexed,
            Value::Object(file.frontmatter.to_json()),
            "the index mirrors the file exactly"
        );
    }

    #[tokio::test]
    async fn sealed_mode_never_auto_accepts_even_into_a_trusted_folder() {
        let (engine, db, key) = harness().await;
        let agent = engine.as_agent("ACRN-T");
        remstow_db::folder_settings::upsert(
            &db,
            "ACRN-T",
            "captures",
            true,
            remstow_db::folder_settings::RuleKind::Folder,
            "2026-01-01T00:00:00Z",
        )
        .await
        .unwrap();
        share(&db, "captures").await;
        let args = json!({
            "type": "capture",
            "path": "captures/x.md",
            "body": "b",
            "frontmatter": { "date": "2026-01-01" }
        });
        let res = propose_note(&ctx_sealed(&agent, &key), &args)
            .await
            .unwrap();
        assert_eq!(response_text(&res)["status"], "pending");
        assert!(res.get("auto_accepted").and_then(Value::as_bool) != Some(true));
        let pid = res["proposal_id"].as_str().unwrap();
        let row = remstow_db::proposals::get_by_id(&db, pid, "ACRN-T")
            .await
            .unwrap()
            .unwrap();
        assert!(!row.auto_accepted);
        assert_eq!(row.sealed_under, remstow_db::proposals::SEALED_UNDER_SHARED);
    }

    #[tokio::test]
    async fn validates_against_a_user_defined_type() {
        let (engine, db, key) = harness().await;
        let agent = engine.as_agent("ACRN-T");
        // Seed a custom "event" type whose `when` (datetime) is required.
        remstow_db::notes::insert(
            &db,
            &remstow_db::notes::NoteRow {
                note_id: "nt-event".into(),
                account_id: "ACRN-T".into(),
                note_type: NoteType::new("note-type"),
                // Filed and shared on purpose. The type catalogue is scoped like
                // everything else, so a type definition the agent cannot read is
                // a type it cannot propose against.
                path: Some("types/event".into()),
                frontmatter: json!({
                    "type_id": "event",
                    "fields": [{ "name": "when", "type": "datetime", "required": true }]
                })
                .to_string(),
                structure: None,
                created_at: "2026-01-01T00:00:00Z".into(),
                updated_at: "2026-01-01T00:00:00Z".into(),
                deleted_at: None,
                origin_pairing_id: None,
                origin_model: None,
                origin_prompt_hint: None,
                origin_session_id: None,
            },
        )
        .await
        .unwrap();

        share(&db, "types").await;

        // Missing the required `when` → hard (proves the custom schema is enforced).
        let bad = json!({ "type": "event", "body": "b", "frontmatter": {} });
        let res = propose_note(&ctx(&agent, &key), &bad).await.unwrap();
        let parsed = response_text(&res);
        assert_eq!(parsed["schema_status"], "hard");
        assert!(parsed["issues"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["key"] == "when" && i["kind"] == "missing_required"));

        // A conformant event is clean — proves the type loaded (not unknown_type).
        let good =
            json!({ "type": "event", "body": "b", "frontmatter": { "when": "2026-01-01T10:00" } });
        let res2 = propose_note(&ctx(&agent, &key), &good).await.unwrap();
        assert_eq!(response_text(&res2)["schema_status"], "clean");
    }

    #[tokio::test]
    async fn list_notes_filters_by_project_and_path() {
        let (engine, db, _key) = harness().await;
        let mk = |id: &str, path: &str, project: &str| remstow_db::notes::NoteRow {
            note_id: id.into(),
            account_id: "ACRN-T".into(),
            note_type: NoteType::new("capture"),
            path: Some(path.into()),
            frontmatter: json!({ "project": project }).to_string(),
            structure: None,
            created_at: "2026-01-01T00:00:00Z".into(),
            updated_at: "2026-01-01T00:00:00Z".into(),
            deleted_at: None,
            origin_pairing_id: None,
            origin_model: None,
            origin_prompt_hint: None,
            origin_session_id: None,
        };
        remstow_db::notes::insert(&db, &mk("n-a", "projects/alpha/x", "proj-1"))
            .await
            .unwrap();
        remstow_db::notes::insert(&db, &mk("n-b", "inbox/y", "proj-2"))
            .await
            .unwrap();
        share(&db, "projects").await;
        share(&db, "inbox").await;

        let ids = |res: &Value| -> Vec<String> {
            let text = res["content"][0]["text"].as_str().unwrap();
            let payload: Value = serde_json::from_str(text).unwrap();
            payload["notes"]
                .as_array()
                .unwrap()
                .iter()
                .map(|n| n["note_id"].as_str().unwrap().to_string())
                .collect()
        };

        let by_project = list_notes(&engine.as_agent("ACRN-T"), &json!({ "project": "proj-1" }))
            .await
            .unwrap();
        assert_eq!(ids(&by_project), vec!["n-a"]);

        let by_path = list_notes(
            &engine.as_agent("ACRN-T"),
            &json!({ "path_prefix": "inbox" }),
        )
        .await
        .unwrap();
        assert_eq!(ids(&by_path), vec!["n-b"]);
    }

    #[tokio::test]
    async fn list_notes_reverse_lookup_by_referenced_by() {
        let (engine, db, _key) = harness().await;
        let mk = |id: &str, fm: Value| remstow_db::notes::NoteRow {
            note_id: id.into(),
            account_id: "ACRN-T".into(),
            note_type: NoteType::new("capture"),
            // Under a folder the agent is given, since it can only list what it
            // may read.
            path: Some(format!("shared/{id}")),
            frontmatter: fm.to_string(),
            structure: None,
            created_at: "2026-01-01T00:00:00Z".into(),
            updated_at: "2026-01-01T00:00:00Z".into(),
            deleted_at: None,
            origin_pairing_id: None,
            origin_model: None,
            origin_prompt_hint: None,
            origin_session_id: None,
        };
        // The target, plus notes referencing it via project (scalar), related
        // (list member), and one that doesn't reference it at all.
        remstow_db::notes::insert(&db, &mk("proj-1", json!({ "type": "project" })))
            .await
            .unwrap();
        remstow_db::notes::insert(&db, &mk("via-project", json!({ "project": "proj-1" })))
            .await
            .unwrap();
        remstow_db::notes::insert(
            &db,
            &mk("via-related", json!({ "related": ["x", "proj-1"] })),
        )
        .await
        .unwrap();
        remstow_db::notes::insert(&db, &mk("unrelated", json!({ "project": "proj-2" })))
            .await
            .unwrap();
        share(&db, "shared").await;

        let res = list_notes(
            &engine.as_agent("ACRN-T"),
            &json!({ "referenced_by": "proj-1" }),
        )
        .await
        .unwrap();
        let text = res["content"][0]["text"].as_str().unwrap();
        let payload: Value = serde_json::from_str(text).unwrap();
        let mut ids: Vec<String> = payload["notes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|n| n["note_id"].as_str().unwrap().to_string())
            .collect();
        ids.sort();
        assert_eq!(ids, vec!["via-project", "via-related"]);
    }

    #[tokio::test]
    async fn validates_a_ref_against_existing_notes_of_its_target_type() {
        let (engine, db, key) = harness().await;
        let agent = engine.as_agent("ACRN-T");
        // Seed a real decision to reference. `supersedes` is the single-value
        // ref example now that the built-in `project` type, and the `project`
        // ref field that pointed at it, are gone.
        remstow_db::notes::insert(
            &db,
            &remstow_db::notes::NoteRow {
                note_id: "dec-real".into(),
                account_id: "ACRN-T".into(),
                note_type: NoteType::new("decision"),
                path: Some("decisions/real".into()),
                frontmatter: "{}".into(),
                structure: None,
                created_at: "2026-01-01T00:00:00Z".into(),
                updated_at: "2026-01-01T00:00:00Z".into(),
                deleted_at: None,
                origin_pairing_id: None,
                origin_model: None,
                origin_prompt_hint: None,
                origin_session_id: None,
            },
        )
        .await
        .unwrap();

        share(&db, "decisions").await;

        // A decision superseding the real one → clean.
        let good = json!({
            "type": "decision",
            "body": "b",
            "frontmatter": { "status": "accepted", "date": "2026-01-01", "supersedes": "dec-real" }
        });
        let r1 = propose_note(&ctx(&agent, &key), &good).await.unwrap();
        assert_eq!(response_text(&r1)["schema_status"], "clean");

        // Referencing a non-existent decision → hard unknown_ref.
        let bad = json!({
            "type": "decision",
            "body": "b",
            "frontmatter": { "status": "accepted", "date": "2026-01-01", "supersedes": "ghost" }
        });
        let r2 = propose_note(&ctx(&agent, &key), &bad).await.unwrap();
        let parsed = response_text(&r2);
        assert_eq!(parsed["schema_status"], "hard");
        assert!(parsed["issues"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["key"] == "supersedes" && i["kind"] == "unknown_ref"));
    }

    #[tokio::test]
    async fn edit_proposal_is_not_schema_validated() {
        let (engine, db, key) = harness().await;
        let agent = engine.as_agent("ACRN-T");
        // Seed a target note to edit.
        let note_id = "note-edit";
        remstow_db::notes::insert(
            &db,
            &remstow_db::notes::NoteRow {
                note_id: note_id.into(),
                account_id: "ACRN-T".into(),
                note_type: NoteType::new("capture"),
                path: None,
                frontmatter: "{}".into(),
                structure: None,
                created_at: "2026-01-01T00:00:00Z".into(),
                updated_at: "2026-01-01T00:00:00Z".into(),
                deleted_at: None,
                origin_pairing_id: None,
                origin_model: None,
                origin_prompt_hint: None,
                origin_session_id: None,
            },
        )
        .await
        .unwrap();
        let args = json!({ "target_note_id": note_id, "body": "edited" });
        let res = propose_note(&ctx(&agent, &key), &args).await.unwrap();
        // No type proposed for an edit → no server verdict.
        assert!(response_text(&res)["schema_status"].is_null());
    }

    #[tokio::test]
    async fn edit_proposal_records_the_snapshot_it_was_written_against() {
        let (engine, db, key) = harness().await;
        let agent = engine.as_agent("ACRN-T");
        share(&db, "work").await;
        remstow_db::notes::insert(
            &db,
            &remstow_db::notes::NoteRow {
                note_id: "note-edit-base".into(),
                account_id: "ACRN-T".into(),
                note_type: NoteType::new("capture"),
                path: Some("work/plan".into()),
                frontmatter: "{}".into(),
                structure: None,
                created_at: "2026-01-01T00:00:00Z".into(),
                updated_at: "2026-01-01T00:00:00Z".into(),
                deleted_at: None,
                origin_pairing_id: None,
                origin_model: None,
                origin_prompt_hint: None,
                origin_session_id: None,
            },
        )
        .await
        .unwrap();
        remstow_db::snapshots::insert(
            &db,
            &remstow_db::snapshots::SnapshotRow {
                snapshot_id: "snap_monday".into(),
                note_id: "note-edit-base".into(),
                payload: "the monday body".into(),
                nonce: String::new(),
                associated_data: String::new(),
                op_count: 0,
                created_at: "2026-01-01T00:00:00Z".into(),
            },
        )
        .await
        .unwrap();

        let args = json!({ "target_note_id": "note-edit-base", "body": "tuesday edit" });
        let res = propose_note(&ctx_sealed(&agent, &key), &args)
            .await
            .unwrap();
        let pid = res["proposal_id"].as_str().unwrap();
        let row = remstow_db::proposals::get_by_id(&db, pid, "ACRN-T")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.base_snapshot_id.as_deref(), Some("snap_monday"));
        assert_eq!(row.sealed_under, remstow_db::proposals::SEALED_UNDER_SHARED);
    }

    #[tokio::test]
    async fn a_new_note_proposal_has_no_base_snapshot() {
        let (engine, db, key) = harness().await;
        let agent = engine.as_agent("ACRN-T");
        let args = json!({ "body": "a thought", "type": "capture" });
        let res = propose_note(&ctx(&agent, &key), &args).await.unwrap();
        let pid = res["proposal_id"].as_str().unwrap();
        let row = remstow_db::proposals::get_by_id(&db, pid, "ACRN-T")
            .await
            .unwrap()
            .unwrap();
        assert!(row.base_snapshot_id.is_none());
    }
}
