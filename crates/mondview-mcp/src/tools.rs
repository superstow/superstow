//! MCP tool implementations. Core loop: list_notes, read_note, propose_note.
//! Read catalogue: account_status, vault_info, vault_get_types, vault_search,
//! note_backlinks, note_related. Write split: propose_note_create / _edit /
//! _append (thin wrappers over propose_note).

use std::sync::Arc;

use mondview_db::{
    accounts, embedding_jobs, embeddings, events, folder_settings, notes, notes::NoteFilter,
    notes::NoteRow, ops::OpRow, proposals, proposals::ProposalRow, snapshots,
    snapshots::SnapshotRow, AccountStatus, DbPool, NoteType, ProposalStatus,
};
use mondview_embeddings::EmbeddingWorker;
use serde_json::{json, Value};
use time::{format_description::well_known::Rfc3339, Duration, OffsetDateTime};
use zeroize::Zeroizing;

use crate::{schema_validate, sections, EventPublisher};

/// Map a DB error to the generic MCP server-error tuple.
fn db_err<E>(_: E) -> (i32, String) {
    (-32000, "database error".to_string())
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

pub async fn list_notes(
    db: &DbPool,
    account_id: &str,
    args: &Value,
) -> Result<Value, (i32, String)> {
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

    let rows = notes::list_filtered(
        db,
        account_id,
        &NoteFilter {
            include_deleted,
            note_type: str_arg("type"),
            project: str_arg("project"),
            path_prefix: str_arg("path_prefix"),
            status: str_arg("status"),
            tags: &tags,
            referenced_by: str_arg("referenced_by"),
            order_by: str_arg("order_by"),
            order_direction: str_arg("order_direction"),
            limit: args
                .get("limit")
                .and_then(|v| v.as_i64())
                .filter(|n| *n > 0),
        },
    )
    .await
    .map_err(db_err)?;

    let text =
        serde_json::to_string(&rows).map_err(|_| (-32000, "serialization error".to_string()))?;

    Ok(text_content(text))
}

// ── account_status ────────────────────────────────────────────────────────────

/// The account's state, so an agent can tell whether writes will succeed before
/// trying. A `closed` account never reaches here (auth fails); the rest map to
/// `active` (can propose) or `lapsed` (read-only).
pub async fn account_status(db: &DbPool, account_id: &str) -> Result<Value, (i32, String)> {
    let acct = accounts::get_by_id(db, account_id)
        .await
        .map_err(db_err)?
        .ok_or((-32000, "account not found".to_string()))?;
    let active = acct.status == AccountStatus::Active;
    let status = if active { "active" } else { "lapsed" };
    Ok(text_content(
        json!({
            "status": status,
            "can_read": true,
            "can_propose": active,
            "paid_through_at": acct.paid_through_at,
        })
        .to_string(),
    ))
}

// ── vault_info ────────────────────────────────────────────────────────────────

/// Basic vault statistics so an agent can adapt (e.g. not propose 100 notes into
/// a 3-note vault). All routing-visible; no decryption.
pub async fn vault_info(db: &DbPool, account_id: &str) -> Result<Value, (i32, String)> {
    let acct = accounts::get_by_id(db, account_id)
        .await
        .map_err(db_err)?
        .ok_or((-32000, "account not found".to_string()))?;
    let live = notes::list_for_account(db, account_id, false)
        .await
        .map_err(db_err)?;
    let last_modified = live.iter().map(|n| n.updated_at.clone()).max();
    let pending = proposals::list_for_account(db, account_id, Some(ProposalStatus::Pending))
        .await
        .map_err(db_err)?
        .len();
    // Embedding freshness: jobs still queued => catching up; none indexed and
    // none queued => the feature isn't producing vectors for this account. A DB
    // error propagates (not swallowed to a false "unavailable").
    let indexed = embeddings::count(db, account_id).await.map_err(db_err)?;
    let queued = embedding_jobs::count_pending(db, account_id)
        .await
        .map_err(db_err)?;
    let embedding_status = if queued > 0 {
        "catching_up"
    } else if indexed > 0 {
        "current"
    } else {
        "unavailable"
    };
    Ok(text_content(
        json!({
            "total_notes": live.len(),
            "total_proposals_pending": pending,
            "last_modified_at": last_modified,
            "embedding_status": embedding_status,
            "vault_created_at": acct.created_at,
        })
        .to_string(),
    ))
}

// ── vault_get_types ───────────────────────────────────────────────────────────

/// The note-type catalogue (built-ins + the account's custom `note-type` notes)
/// with each type's frontmatter field shape, so an agent can see what to fill in
/// before proposing a typed note.
pub async fn vault_get_types(db: &DbPool, account_id: &str) -> Result<Value, (i32, String)> {
    let registry = schema_validate::load_registry(db, account_id).await;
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
pub async fn vault_search(
    db: &DbPool,
    account_id: &str,
    args: &Value,
) -> Result<Value, (i32, String)> {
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

    let mut rows = notes::search(db, account_id, query, limit)
        .await
        .map_err(db_err)?;
    if let Some(t) = type_filter {
        rows.retain(|r| r.note_type.0 == t);
    }
    let results: Vec<Value> = rows.iter().map(note_brief).collect();
    Ok(text_content(
        json!({
            "results": results,
            "total_matched": results.len(),
            "search_mode_used": "literal",
        })
        .to_string(),
    ))
}

// ── note_backlinks ──────────────────────────────────────────────────────────

/// Notes that reference the target via a frontmatter ref (project, parent,
/// supersedes, or related) — the Stage-4 reverse lookup over plaintext refs.
pub async fn note_backlinks(
    db: &DbPool,
    account_id: &str,
    args: &Value,
) -> Result<Value, (i32, String)> {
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

    let rows = notes::list_filtered(
        db,
        account_id,
        &NoteFilter {
            referenced_by: Some(note_id),
            limit: Some(limit),
            ..Default::default()
        },
    )
    .await
    .map_err(db_err)?;
    let backlinks: Vec<Value> = rows.iter().map(note_brief).collect();
    Ok(text_content(json!({ "backlinks": backlinks }).to_string()))
}

// ── note_related ────────────────────────────────────────────────────────────

/// The frontmatter ref keys that point at another note. Mirrors the reverse
/// lookup's `SCALAR_REF_KEYS` plus the `related` list.
const OUTBOUND_REF_KEYS: [&str; 3] = ["project", "parent", "supersedes"];

/// Notes related to the target by frontmatter refs: `links` (the target's own
/// outbound refs) and `backlinks` (notes pointing at it). `relation_types`
/// narrows which to include (default both). No body-derived graph and — for now
/// — no `similar` (semantic) edges, per the plaintext-refs relationship model.
pub async fn note_related(
    db: &DbPool,
    account_id: &str,
    args: &Value,
) -> Result<Value, (i32, String)> {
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

    let mut related: Vec<Value> = Vec::new();

    // links: resolve the target note's own outbound refs to notes.
    if want("links") {
        let self_rows = notes::get_by_ids_for_account(db, &[note_id], account_id)
            .await
            .map_err(db_err)?;
        if let Some(row) = self_rows.first() {
            if let Ok(fm) = serde_json::from_str::<Value>(&row.frontmatter) {
                let mut ids: Vec<String> = Vec::new();
                for key in OUTBOUND_REF_KEYS {
                    if let Some(id) = fm.get(key).and_then(|v| v.as_str()) {
                        ids.push(id.to_string());
                    }
                }
                if let Some(arr) = fm.get("related").and_then(|v| v.as_array()) {
                    ids.extend(arr.iter().filter_map(|v| v.as_str().map(str::to_string)));
                }
                let refs: Vec<&str> = ids.iter().map(String::as_str).collect();
                if !refs.is_empty() {
                    let targets = notes::get_by_ids_for_account(db, &refs, account_id)
                        .await
                        .map_err(db_err)?;
                    for t in &targets {
                        let mut b = note_brief(t);
                        b["relation"] = json!("links");
                        related.push(b);
                    }
                }
            }
        }
    }

    // backlinks: notes whose refs point at the target. Bounded in SQL so a
    // heavily-referenced note doesn't load its full backlink set just to truncate.
    if want("backlinks") {
        let rows = notes::list_filtered(
            db,
            account_id,
            &NoteFilter {
                referenced_by: Some(note_id),
                limit: Some(limit),
                ..Default::default()
            },
        )
        .await
        .map_err(db_err)?;
        for r in &rows {
            let mut b = note_brief(r);
            b["relation"] = json!("backlinks");
            related.push(b);
        }
    }

    related.truncate(limit as usize);
    Ok(text_content(json!({ "related": related }).to_string()))
}

// ── read_note ────────────────────────────────────────────────────────────────

pub async fn read_note(
    db: &DbPool,
    account_id: &str,
    content_key: &[u8; 32],
    embedding_worker: &Option<Arc<EmbeddingWorker>>,
    args: &Value,
) -> Result<Value, (i32, String)> {
    let note_id = args
        .get("note_id")
        .and_then(|v| v.as_str())
        .ok_or((-32602i32, "missing required argument: note_id".to_string()))?;

    let section_id = args.get("section_id").and_then(|v| v.as_str());

    let Some(note) = notes::get_by_id(db, note_id, account_id)
        .await
        .map_err(|_| (-32000, "database error".to_string()))?
    else {
        return Ok(error_content_named("note_not_found", "no such note", None));
    };

    if note.deleted_at.is_some() {
        return Ok(error_content_named(
            "note_deleted",
            "note has been deleted",
            None,
        ));
    }

    let snapshot = snapshots::get_latest_for_note(db, note_id, account_id)
        .await
        .map_err(|_| (-32000, "database error".to_string()))?
        .ok_or_else(|| (-32000, "note snapshot not found".to_string()))?;

    let ad = mondview_core::ad_for_snapshot(note_id, &snapshot.snapshot_id);
    let plaintext_bytes = mondview_core::decrypt_envelope(&snapshot.ciphertext, content_key, &ad)
        .map_err(|_| (-32000, "decryption failed".to_string()))?;

    let body = String::from_utf8(plaintext_bytes)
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

    // Compute and store embedding if worker available.
    if let Some(worker) = embedding_worker {
        let worker_clone = Arc::clone(worker);
        let db_clone = db.clone();
        let account_id_str = account_id.to_string();
        let note_id_str = note_id.to_string();
        let text_for_embedding = content.clone();
        let ck = Zeroizing::new(*content_key);
        tokio::spawn(async move {
            if let Err(e) = worker_clone
                .embed_and_store(
                    &db_clone,
                    &account_id_str,
                    &note_id_str,
                    &text_for_embedding,
                    &ck,
                )
                .await
            {
                tracing::warn!(note_id = %note_id_str, error = %e, "embedding computation failed");
            }
        });
    }

    // The head marker the agent should echo back on an edit for conflict
    // detection: the latest op id, else the head snapshot id (a note with no ops).
    let head_op_id = mondview_db::ops::list_since(db, note_id, account_id, "")
        .await
        .map_err(db_err)?
        .last()
        .map(|o| o.op_id.clone())
        .unwrap_or_else(|| snapshot.snapshot_id.clone());

    Ok(json!({
        "content": [{"type": "text", "text": content}],
        "isError": false,
        "note_id": note_id,
        "snapshot_id": snapshot.snapshot_id,
        "head_op_id": head_op_id
    }))
}

/// The note's current head marker (latest op id, else head snapshot id, else
/// `None` if the note has no state). Mirrors `read_note`'s `head_op_id`, so an
/// agent's `head_op_id` from a prior read can be compared at propose time.
async fn current_head(
    db: &DbPool,
    note_id: &str,
    account_id: &str,
) -> Result<Option<String>, (i32, String)> {
    let ops = mondview_db::ops::list_since(db, note_id, account_id, "")
        .await
        .map_err(db_err)?;
    if let Some(op) = ops.last() {
        return Ok(Some(op.op_id.clone()));
    }
    let snap = snapshots::get_latest_for_note(db, note_id, account_id)
        .await
        .map_err(db_err)?;
    Ok(snap.map(|s| s.snapshot_id))
}

// ── propose_note ─────────────────────────────────────────────────────────────

/// Proposals auto-accepted per pairing per rolling hour. Auto-accept removes
/// the human backpressure of the review queue, so this caps an unbounded or
/// misbehaving agent stream. Past the cap, trusted-folder proposals fall back
/// to the pending queue (never dropped) — the user just reviews the overflow.
const AUTO_ACCEPT_HOURLY_CAP: i64 = 240;

/// Max plaintext proposal body, mirroring the snapshot/op body posture.
const MAX_PROPOSAL_BODY_BYTES: usize = 1_048_576; // 1 MiB

/// Max serialised proposed frontmatter — a generous ceiling for note metadata,
/// guarding the plaintext proposal row against an oversized blob.
const MAX_FRONTMATTER_BYTES: usize = 16_384; // 16 KiB

pub async fn propose_note(
    db: &DbPool,
    account_id: &str,
    pairing_id: &str,
    content_key: &[u8; 32],
    event_publisher: &EventPublisher,
    embedding_worker: &Option<Arc<EmbeddingWorker>>,
    args: &Value,
) -> Result<Value, (i32, String)> {
    // The MCP server is the crypto boundary: the agent holds no content key
    // (it already receives plaintext from read_note), so the proposal body
    // arrives as PLAINTEXT and is sealed here under the proposal AD. This also
    // lets a trusted-folder auto-accept re-seal the same plaintext into the
    // committed snapshot/op AD without the body ever resting as plaintext.
    // Propose-* refuse on a non-active (lapsed) account — writes won't succeed,
    // so fail fast with a named error instead of queuing an unservable proposal.
    let acct = accounts::get_by_id(db, account_id)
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
        let registry = crate::schema_validate::load_registry(db, account_id).await;
        let ref_targets = crate::schema_validate::load_ref_targets(db, account_id).await;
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
    // account, and capture its (plaintext) path for the trust check.
    let mut target_path: Option<String> = None;
    if let Some(ref nid) = target_note_id {
        let note = notes::get_by_id(db, nid, account_id)
            .await
            .map_err(|_| (-32000, "database error".to_string()))?
            .ok_or((-32602i32, "target_note_id not found".to_string()))?;
        target_path = note.path;
    }

    let proposal_id = mondview_core::new_proposal_id();
    let now_dt = OffsetDateTime::now_utc();
    let now = now_dt.format(&Rfc3339).unwrap_or_default();

    // Seal the proposal body under the proposal AD for the review path.
    let proposal_ad = mondview_core::ad_for_proposal(&proposal_id, pairing_id);
    let body_ciphertext =
        mondview_core::encrypt_envelope(body.as_bytes(), content_key, &proposal_ad)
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
    let has_hard_issue = validation
        .as_ref()
        .is_some_and(|v| v.schema_status == crate::schema_validate::SchemaStatus::Hard);
    let folder_trusted =
        folder_settings::is_path_trusted(db, account_id, effective_path.as_deref())
            .await
            .map_err(|_| (-32000, "database error".to_string()))?;
    let under_budget = if folder_trusted {
        let since = (now_dt - Duration::hours(1))
            .format(&Rfc3339)
            .unwrap_or_default();
        let used = proposals::count_auto_accepted_since(db, pairing_id, &since)
            .await
            .map_err(|_| (-32000, "database error".to_string()))?;
        // The hourly cap is per-pairing (tunable in Settings); fall back to the
        // default when unset/NULL.
        let cap = mondview_db::pairings::get_by_id_no_account_check(db, pairing_id)
            .await
            .ok()
            .flatten()
            .and_then(|p| p.auto_accept_hourly_cap)
            .filter(|n| *n >= 0)
            .unwrap_or(AUTO_ACCEPT_HOURLY_CAP);
        used < cap
    } else {
        false
    };
    let auto_accept = folder_trusted && under_budget && !has_hard_issue;

    if auto_accept {
        return auto_accept_proposal(
            db,
            account_id,
            pairing_id,
            content_key,
            event_publisher,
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
        schema_status: schema_status.clone(),
        issues_json: issues_json.clone(),
        model: prov.model.clone(),
        prompt_hint: prov.prompt_hint.clone(),
        summary: prov.summary.clone(),
        session_id: prov.session_id.clone(),
    };

    mondview_db::proposals::insert(db, &row)
        .await
        .map_err(|_| (-32000, "database error".to_string()))?;

    // Compute overlap hints if embeddings available.
    let mut computed_hints: Vec<serde_json::Value> = vec![];
    if let (Some(worker), Some(ref target_id)) = (embedding_worker, &row.target_note_id) {
        if let Ok(Some(target_emb)) = mondview_db::embeddings::get_for_note(db, target_id).await {
            if let Some(target_vec) = EmbeddingWorker::decrypt_vector(
                &target_emb.vector_ciphertext,
                content_key,
                target_id,
            ) {
                if let Ok(all_embs) =
                    mondview_db::embeddings::list_for_account(db, account_id).await
                {
                    let mut similar = vec![];
                    for emb in &all_embs {
                        if emb.note_id == *target_id {
                            continue;
                        }
                        if let Some(vec) = EmbeddingWorker::decrypt_vector(
                            &emb.vector_ciphertext,
                            content_key,
                            &emb.note_id,
                        ) {
                            let sim = EmbeddingWorker::cosine_similarity(&target_vec, &vec);
                            if sim > 0.85 {
                                if let Ok(Some(note)) =
                                    mondview_db::notes::get_by_id(db, &emb.note_id, account_id)
                                        .await
                                {
                                    similar.push(serde_json::json!({
                                        "note_id": &emb.note_id,
                                        "path": note.path.unwrap_or_default(),
                                        "similarity": sim
                                    }));
                                }
                            }
                        }
                    }
                    if !similar.is_empty() {
                        computed_hints.push(serde_json::json!({
                            "kind": "overlap",
                            "similar_notes": similar
                        }));
                    }
                }
            }
        }
        let _ = worker; // suppress unused warning when hints path not taken
    }
    // Store hints in proposal row if computed.
    if !computed_hints.is_empty() {
        let hints_json = serde_json::to_string(&computed_hints).unwrap_or_default();
        let _ = mondview_db::proposals::set_hints(db, &proposal_id, account_id, &hints_json).await;
    }

    // Emit a proposal.created event to the events ring-buffer so WS clients
    // can replay it on reconnect, and publish to the in-process event bus for
    // clients that are currently connected.
    let event_payload = serde_json::to_string(&json!({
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
    }))
    .unwrap_or_default();

    let _ = events::insert(db, account_id, "proposal.created", &event_payload, &now).await;
    event_publisher(account_id.to_string(), Arc::new(event_payload));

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
    db: &DbPool,
    account_id: &str,
    pairing_id: &str,
    content_key: &[u8; 32],
    event_publisher: &EventPublisher,
    embedding_worker: &Option<Arc<EmbeddingWorker>>,
    args: &Value,
) -> Result<Value, (i32, String)> {
    let mut a = args.clone();
    if let Some(o) = a.as_object_mut() {
        o.remove("target_note_id");
    }
    propose_note(
        db,
        account_id,
        pairing_id,
        content_key,
        event_publisher,
        embedding_worker,
        &a,
    )
    .await
}

/// Propose an EDIT (whole-body) to an existing note. `note_id` becomes the
/// target; an edit's type/frontmatter/path come from the target, not the agent.
pub async fn propose_note_edit(
    db: &DbPool,
    account_id: &str,
    pairing_id: &str,
    content_key: &[u8; 32],
    event_publisher: &EventPublisher,
    embedding_worker: &Option<Arc<EmbeddingWorker>>,
    args: &Value,
) -> Result<Value, (i32, String)> {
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
        let head = current_head(db, &note_id, account_id).await?;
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
    propose_note(
        db,
        account_id,
        pairing_id,
        content_key,
        event_publisher,
        embedding_worker,
        &a,
    )
    .await
}

/// Propose appending `content` to a note — the common "add to the end" pattern.
/// Reads the current body (the MCP layer holds the content key), produces the
/// appended whole body, and routes it through the edit path.
pub async fn propose_note_append(
    db: &DbPool,
    account_id: &str,
    pairing_id: &str,
    content_key: &[u8; 32],
    event_publisher: &EventPublisher,
    embedding_worker: &Option<Arc<EmbeddingWorker>>,
    args: &Value,
) -> Result<Value, (i32, String)> {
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

    let Some(note) = notes::get_by_id(db, note_id, account_id)
        .await
        .map_err(db_err)?
    else {
        return Ok(error_content_named("note_not_found", "no such note", None));
    };
    if note.deleted_at.is_some() {
        return Ok(error_content_named(
            "note_deleted",
            "note has been deleted",
            None,
        ));
    }
    let snapshot = snapshots::get_latest_for_note(db, note_id, account_id)
        .await
        .map_err(db_err)?
        .ok_or((-32000, "note snapshot not found".to_string()))?;
    let ad = mondview_core::ad_for_snapshot(note_id, &snapshot.snapshot_id);
    let plaintext = mondview_core::decrypt_envelope(&snapshot.ciphertext, content_key, &ad)
        .map_err(|_| (-32000, "could not decrypt note".to_string()))?;
    let body =
        String::from_utf8(plaintext).map_err(|_| (-32000, "note is not utf-8".to_string()))?;
    let new_body = append_to_body(&body, section_heading, content);

    let mut a = json!({ "target_note_id": note_id, "body": new_body });
    if let Some(s) = args.get("summary") {
        a["summary"] = s.clone();
    }
    if let Some(p) = args.get("provenance") {
        a["provenance"] = p.clone();
    }
    propose_note(
        db,
        account_id,
        pairing_id,
        content_key,
        event_publisher,
        embedding_worker,
        &a,
    )
    .await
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
    db: &DbPool,
    account_id: &str,
    pairing_id: &str,
    content_key: &[u8; 32],
    event_publisher: &EventPublisher,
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
) -> Result<Value, (i32, String)> {
    let committed_note_id: String;
    let committed_snapshot_id: Option<String>;

    if let Some(note_id) = target_note_id {
        // Edit: append a `replace_body` op sealed under the op-under-proposal
        // AD — the exact shape the interactive accept path inserts.
        let op_ad = mondview_core::ad_for_op_under_proposal(proposal_id);
        let payload = mondview_core::encrypt_envelope(body.as_bytes(), content_key, &op_ad)
            .map_err(|_| (-32000, "encryption failed".to_string()))?;
        let op = OpRow {
            op_id: mondview_core::new_op_id(),
            note_id: note_id.to_string(),
            account_id: account_id.to_string(),
            kind: "replace_body".to_string(),
            payload_ciphertext: payload,
            nonce: String::new(),
            associated_data: String::new(),
            created_at: now.to_string(),
            // The accepted edit carries its agent provenance as immutable history.
            pairing_id: Some(pairing_id.to_string()),
            model: prov.model.clone(),
            prompt_hint: prov.prompt_hint.clone(),
            session_id: prov.session_id.clone(),
        };
        mondview_db::ops::insert_batch(db, &[op])
            .await
            .map_err(|_| (-32000, "database error".to_string()))?;
        // ...AND materialise a fresh snapshot so reads reflect the accepted edit
        // (read_note and NoteReadView both decrypt the latest snapshot). The
        // server holds the content key via the pairing, so it can seal the body
        // under the snapshot AD directly. Same `now` as the op so undo, which
        // deletes both by timestamp, reverts them together.
        let snapshot_id = mondview_core::new_snapshot_id();
        let snap_ad = mondview_core::ad_for_snapshot(note_id, &snapshot_id);
        let snap_ciphertext =
            mondview_core::encrypt_envelope(body.as_bytes(), content_key, &snap_ad)
                .map_err(|_| (-32000, "encryption failed".to_string()))?;
        let snap = SnapshotRow {
            snapshot_id: snapshot_id.clone(),
            note_id: note_id.to_string(),
            ciphertext: snap_ciphertext,
            nonce: String::new(),
            associated_data: String::new(),
            op_count: 0,
            created_at: now.to_string(),
        };
        mondview_db::snapshots::insert(db, &snap)
            .await
            .map_err(|_| (-32000, "database error".to_string()))?;
        mondview_db::notes::touch_updated_at(db, note_id, account_id, now)
            .await
            .map_err(|_| (-32000, "database error".to_string()))?;
        committed_note_id = note_id.to_string();
        committed_snapshot_id = Some(snapshot_id);
    } else {
        // New note: mint ids, seal under the snapshot AD, write note + initial
        // snapshot directly (mirrors notes::create), filed at the trusted path.
        let note_id = mondview_core::new_note_id();
        let snapshot_id = mondview_core::new_snapshot_id();
        let snap_ad = mondview_core::ad_for_snapshot(&note_id, &snapshot_id);
        let ciphertext = mondview_core::encrypt_envelope(body.as_bytes(), content_key, &snap_ad)
            .map_err(|_| (-32000, "encryption failed".to_string()))?;
        let note_row = NoteRow {
            note_id: note_id.clone(),
            account_id: account_id.to_string(),
            note_type: new_note_type.clone(),
            title_ciphertext: String::new(),
            path: effective_path.map(str::to_string),
            // Deferred: auto-accept does not yet materialise the proposed
            // frontmatter onto the note (that lands with the schema-validation
            // pass); the proposal row retains it. Don't wire frontmatter_json in
            // here without the validator.
            frontmatter: "{}".to_string(),
            structure: None,
            created_at: now.to_string(),
            updated_at: now.to_string(),
            deleted_at: None,
            // The note was created by an agent proposal — record its origin as
            // immutable provenance (new notes have no op to carry it).
            origin_pairing_id: Some(pairing_id.to_string()),
            origin_model: prov.model.clone(),
            origin_prompt_hint: prov.prompt_hint.clone(),
            origin_session_id: prov.session_id.clone(),
        };
        mondview_db::notes::insert(db, &note_row)
            .await
            .map_err(|_| (-32000, "database error".to_string()))?;
        let snap = SnapshotRow {
            snapshot_id: snapshot_id.clone(),
            note_id: note_id.clone(),
            ciphertext,
            nonce: String::new(),
            associated_data: String::new(),
            op_count: 0,
            created_at: now.to_string(),
        };
        mondview_db::snapshots::insert(db, &snap)
            .await
            .map_err(|_| (-32000, "database error".to_string()))?;
        committed_note_id = note_id;
        committed_snapshot_id = Some(snapshot_id);
    }

    // Record the proposal as already-accepted for the History audit trail.
    let row = ProposalRow {
        proposal_id: proposal_id.to_string(),
        account_id: account_id.to_string(),
        target_note_id: target_note_id.map(str::to_string),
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
    };
    mondview_db::proposals::insert(db, &row)
        .await
        .map_err(|_| (-32000, "database error".to_string()))?;

    // proposal.resolved (already accepted) + a note event so every connected
    // client reconciles. No origin → delivered to all of the user's clients.
    let resolved_payload = serde_json::to_string(&json!({
        "type": "proposal.resolved",
        "proposal": {
            "proposal_id": proposal_id,
            "account_id": account_id,
            "target_note_id": row.target_note_id,
            "pairing_id": pairing_id,
            "body_ciphertext": proposal_body_ciphertext,
            "nonce": "",
            "associated_data": "",
            "status": "accepted",
            "created_at": now,
            "resolved_at": now,
            "resolution_reason_ciphertext": null,
            "auto_accepted": true
        }
    }))
    .unwrap_or_default();
    let _ = events::insert(db, account_id, "proposal.resolved", &resolved_payload, now).await;
    event_publisher(account_id.to_string(), Arc::new(resolved_payload));

    let note_event = serde_json::to_string(&json!({
        "type": "note.updated",
        "note_id": committed_note_id,
        "snapshot_id": committed_snapshot_id,
        "origin": null
    }))
    .unwrap_or_default();
    let _ = events::insert(db, account_id, "note.updated", &note_event, now).await;
    event_publisher(account_id.to_string(), Arc::new(note_event));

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
    use mondview_db::{accounts::AccountRow, pairings::PairingRow, AccountStatus};
    use serde_json::json;

    /// In-memory pool with one account + pairing, a throwaway content key, and a
    /// no-op event publisher — the minimum propose_note needs.
    async fn harness() -> (DbPool, [u8; 32], EventPublisher) {
        let db = mondview_db::pool::test_pool().await;
        mondview_db::accounts::insert(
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
        mondview_db::pairings::insert(
            &db,
            &PairingRow {
                pairing_id: "pair-t".into(),
                account_id: "ACRN-T".into(),
                label: "Test".into(),
                wrapped_content_key: Some("w".into()),
                pairing_key: Some("k".into()),
                bearer_token_hash: Some("b".into()),
                created_at: "2026-01-01T00:00:00Z".into(),
                last_used_at: None,
                revoked_at: None,
                rate_limit_per_minute: None,
                auto_accept_hourly_cap: None,
            },
        )
        .await
        .unwrap();
        let publisher: EventPublisher = Arc::new(|_, _| {});
        (db, [7u8; 32], publisher)
    }

    fn response_text(res: &Value) -> Value {
        let text = res["content"][0]["text"].as_str().unwrap();
        serde_json::from_str(text).unwrap()
    }

    #[tokio::test]
    async fn returns_and_stores_schema_status_for_a_flagged_proposal() {
        let (db, key, publisher) = harness().await;
        // A new decision note missing its required `status` → hard.
        let args = json!({
            "type": "decision",
            "body": "the body",
            "frontmatter": { "date": "2026-01-01" }
        });
        let res = propose_note(&db, "ACRN-T", "pair-t", &key, &publisher, &None, &args)
            .await
            .unwrap();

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
        let row = mondview_db::proposals::get_by_id(&db, pid, "ACRN-T")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.schema_status.as_deref(), Some("hard"));
        assert!(row.issues_json.unwrap().contains("missing_required"));
    }

    #[tokio::test]
    async fn clean_proposal_has_clean_status() {
        let (db, key, publisher) = harness().await;
        let args = json!({
            "type": "capture",
            "body": "b",
            "frontmatter": { "date": "2026-01-01" }
        });
        let res = propose_note(&db, "ACRN-T", "pair-t", &key, &publisher, &None, &args)
            .await
            .unwrap();
        assert_eq!(response_text(&res)["schema_status"], "clean");
    }

    #[tokio::test]
    async fn hard_invalid_into_trusted_folder_falls_back_to_pending() {
        let (db, key, publisher) = harness().await;
        mondview_db::folder_settings::upsert(
            &db,
            "ACRN-T",
            "captures",
            true,
            "2026-01-01T00:00:00Z",
        )
        .await
        .unwrap();
        // A decision missing its required `status` is hard → must not auto-accept.
        let args = json!({
            "type": "decision",
            "path": "captures/x.md",
            "body": "b",
            "frontmatter": { "date": "2026-01-01" }
        });
        let res = propose_note(&db, "ACRN-T", "pair-t", &key, &publisher, &None, &args)
            .await
            .unwrap();

        assert_eq!(response_text(&res)["status"], "pending");
        assert!(res.get("auto_accepted").and_then(Value::as_bool) != Some(true));
        let pid = res["proposal_id"].as_str().unwrap();
        let row = mondview_db::proposals::get_by_id(&db, pid, "ACRN-T")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.status, mondview_db::ProposalStatus::Pending);
        assert!(!row.auto_accepted);
    }

    #[tokio::test]
    async fn clean_into_trusted_folder_auto_accepts() {
        let (db, key, publisher) = harness().await;
        mondview_db::folder_settings::upsert(
            &db,
            "ACRN-T",
            "captures",
            true,
            "2026-01-01T00:00:00Z",
        )
        .await
        .unwrap();
        let args = json!({
            "type": "capture",
            "path": "captures/x.md",
            "body": "b",
            "frontmatter": { "date": "2026-01-01" }
        });
        let res = propose_note(&db, "ACRN-T", "pair-t", &key, &publisher, &None, &args)
            .await
            .unwrap();
        assert_eq!(res["auto_accepted"], json!(true));
        assert_eq!(response_text(&res)["status"], "accepted");

        // Deferral guard: auto-accept commits the body but does NOT yet
        // materialise the proposed frontmatter onto the note (writes `{}`)...
        let text = response_text(&res);
        let note_id = text["note_id"].as_str().unwrap();
        let note = mondview_db::notes::get_by_id(&db, note_id, "ACRN-T")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(note.frontmatter, "{}");
        // ...while the proposal row retains it for a later materialisation pass.
        let pid = res["proposal_id"].as_str().unwrap();
        let row = mondview_db::proposals::get_by_id(&db, pid, "ACRN-T")
            .await
            .unwrap()
            .unwrap();
        assert!(row.frontmatter_json.unwrap().contains("date"));
    }

    #[tokio::test]
    async fn validates_against_a_user_defined_type() {
        let (db, key, publisher) = harness().await;
        // Seed a custom "event" type whose `when` (datetime) is required.
        mondview_db::notes::insert(
            &db,
            &mondview_db::notes::NoteRow {
                note_id: "nt-event".into(),
                account_id: "ACRN-T".into(),
                note_type: NoteType::new("note-type"),
                title_ciphertext: String::new(),
                path: None,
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

        // Missing the required `when` → hard (proves the custom schema is enforced).
        let bad = json!({ "type": "event", "body": "b", "frontmatter": {} });
        let res = propose_note(&db, "ACRN-T", "pair-t", &key, &publisher, &None, &bad)
            .await
            .unwrap();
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
        let res2 = propose_note(&db, "ACRN-T", "pair-t", &key, &publisher, &None, &good)
            .await
            .unwrap();
        assert_eq!(response_text(&res2)["schema_status"], "clean");
    }

    #[tokio::test]
    async fn list_notes_filters_by_project_and_path() {
        let (db, _key, _publisher) = harness().await;
        let mk = |id: &str, path: &str, project: &str| mondview_db::notes::NoteRow {
            note_id: id.into(),
            account_id: "ACRN-T".into(),
            note_type: NoteType::new("capture"),
            title_ciphertext: String::new(),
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
        mondview_db::notes::insert(&db, &mk("n-a", "projects/alpha/x", "proj-1"))
            .await
            .unwrap();
        mondview_db::notes::insert(&db, &mk("n-b", "inbox/y", "proj-2"))
            .await
            .unwrap();

        let ids = |res: &Value| -> Vec<String> {
            let text = res["content"][0]["text"].as_str().unwrap();
            let arr: Value = serde_json::from_str(text).unwrap();
            arr.as_array()
                .unwrap()
                .iter()
                .map(|n| n["note_id"].as_str().unwrap().to_string())
                .collect()
        };

        let by_project = list_notes(&db, "ACRN-T", &json!({ "project": "proj-1" }))
            .await
            .unwrap();
        assert_eq!(ids(&by_project), vec!["n-a"]);

        let by_path = list_notes(&db, "ACRN-T", &json!({ "path_prefix": "inbox" }))
            .await
            .unwrap();
        assert_eq!(ids(&by_path), vec!["n-b"]);
    }

    #[tokio::test]
    async fn list_notes_reverse_lookup_by_referenced_by() {
        let (db, _key, _publisher) = harness().await;
        let mk = |id: &str, fm: Value| mondview_db::notes::NoteRow {
            note_id: id.into(),
            account_id: "ACRN-T".into(),
            note_type: NoteType::new("capture"),
            title_ciphertext: String::new(),
            path: Some(id.into()),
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
        mondview_db::notes::insert(&db, &mk("proj-1", json!({ "type": "project" })))
            .await
            .unwrap();
        mondview_db::notes::insert(&db, &mk("via-project", json!({ "project": "proj-1" })))
            .await
            .unwrap();
        mondview_db::notes::insert(
            &db,
            &mk("via-related", json!({ "related": ["x", "proj-1"] })),
        )
        .await
        .unwrap();
        mondview_db::notes::insert(&db, &mk("unrelated", json!({ "project": "proj-2" })))
            .await
            .unwrap();

        let res = list_notes(&db, "ACRN-T", &json!({ "referenced_by": "proj-1" }))
            .await
            .unwrap();
        let text = res["content"][0]["text"].as_str().unwrap();
        let arr: Value = serde_json::from_str(text).unwrap();
        let mut ids: Vec<String> = arr
            .as_array()
            .unwrap()
            .iter()
            .map(|n| n["note_id"].as_str().unwrap().to_string())
            .collect();
        ids.sort();
        assert_eq!(ids, vec!["via-project", "via-related"]);
    }

    #[tokio::test]
    async fn validates_a_project_ref_against_existing_projects() {
        let (db, key, publisher) = harness().await;
        // Seed a real project note to reference.
        mondview_db::notes::insert(
            &db,
            &mondview_db::notes::NoteRow {
                note_id: "proj-real".into(),
                account_id: "ACRN-T".into(),
                note_type: NoteType::new("project"),
                title_ciphertext: String::new(),
                path: Some("projects/real".into()),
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

        // A decision referencing the real project → clean.
        let good = json!({
            "type": "decision",
            "body": "b",
            "frontmatter": { "status": "accepted", "date": "2026-01-01", "project": "proj-real" }
        });
        let r1 = propose_note(&db, "ACRN-T", "pair-t", &key, &publisher, &None, &good)
            .await
            .unwrap();
        assert_eq!(response_text(&r1)["schema_status"], "clean");

        // Referencing a non-existent project → hard unknown_ref.
        let bad = json!({
            "type": "decision",
            "body": "b",
            "frontmatter": { "status": "accepted", "date": "2026-01-01", "project": "ghost" }
        });
        let r2 = propose_note(&db, "ACRN-T", "pair-t", &key, &publisher, &None, &bad)
            .await
            .unwrap();
        let parsed = response_text(&r2);
        assert_eq!(parsed["schema_status"], "hard");
        assert!(parsed["issues"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["key"] == "project" && i["kind"] == "unknown_ref"));
    }

    #[tokio::test]
    async fn edit_proposal_is_not_schema_validated() {
        let (db, key, publisher) = harness().await;
        // Seed a target note to edit.
        let note_id = "note-edit";
        mondview_db::notes::insert(
            &db,
            &mondview_db::notes::NoteRow {
                note_id: note_id.into(),
                account_id: "ACRN-T".into(),
                note_type: NoteType::new("capture"),
                title_ciphertext: String::new(),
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
        let res = propose_note(&db, "ACRN-T", "pair-t", &key, &publisher, &None, &args)
            .await
            .unwrap();
        // No type proposed for an edit → no server verdict.
        assert!(response_text(&res)["schema_status"].is_null());
    }
}
