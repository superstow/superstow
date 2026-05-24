//! MCP tool implementations: list_notes, read_note, propose_note.

use std::sync::Arc;

use base64::{engine::general_purpose::STANDARD, Engine};
use mondview_db::{events, notes, proposals::ProposalRow, snapshots, DbPool, ProposalStatus};
use mondview_embeddings::EmbeddingWorker;
use serde_json::{json, Value};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};
use zeroize::Zeroizing;

use crate::{sections, EventPublisher};

fn now_iso() -> String {
    OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .expect("Rfc3339 formatting is infallible")
}

/// MCP content block for a successful tool result.
fn text_content(text: String) -> Value {
    json!({
        "content": [{"type": "text", "text": text}],
        "isError": false
    })
}

/// MCP content block for a tool error (isError=true keeps JSON-RPC result, not error).
fn error_content(msg: &str) -> Value {
    json!({
        "content": [{"type": "text", "text": msg}],
        "isError": true
    })
}

// ── list_notes ───────────────────────────────────────────────────────────────

pub async fn list_notes(
    db: &DbPool,
    account_id: &str,
    args: &Value,
) -> Result<Value, (i32, String)> {
    let include_deleted = args
        .get("include_deleted")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let rows = notes::list_for_account(db, account_id, include_deleted)
        .await
        .map_err(|_| (-32000i32, "database error".to_string()))?;

    let text =
        serde_json::to_string(&rows).map_err(|_| (-32000, "serialization error".to_string()))?;

    Ok(text_content(text))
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

    let note = notes::get_by_id(db, note_id, account_id)
        .await
        .map_err(|_| (-32000, "database error".to_string()))?
        .ok_or_else(|| (-32000, "note not found".to_string()))?;

    if note.deleted_at.is_some() {
        return Ok(error_content("note has been deleted"));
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

    Ok(json!({
        "content": [{"type": "text", "text": content}],
        "isError": false,
        "note_id": note_id,
        "snapshot_id": snapshot.snapshot_id
    }))
}

// ── propose_note ─────────────────────────────────────────────────────────────

pub async fn propose_note(
    db: &DbPool,
    account_id: &str,
    pairing_id: &str,
    content_key: &[u8; 32],
    event_publisher: &EventPublisher,
    embedding_worker: &Option<Arc<EmbeddingWorker>>,
    args: &Value,
) -> Result<Value, (i32, String)> {
    let body_ciphertext = args
        .get("body_ciphertext")
        .and_then(|v| v.as_str())
        .ok_or((
            -32602i32,
            "missing required argument: body_ciphertext".to_string(),
        ))?;

    // Validate base64 encoding.
    STANDARD
        .decode(body_ciphertext)
        .map_err(|_| (-32602, "body_ciphertext must be valid base64".to_string()))?;

    if body_ciphertext.len() > 1_400_000 {
        return Err((-32602, "body_ciphertext exceeds 1 MiB limit".to_string()));
    }

    let nonce = args
        .get("nonce")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    if nonce.len() > 256 {
        return Err((-32602, "nonce exceeds 256-byte limit".to_string()));
    }

    let associated_data = args
        .get("associated_data")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    if associated_data.len() > 4096 {
        return Err((-32602, "associated_data exceeds 4 KiB limit".to_string()));
    }

    let target_note_id = args
        .get("target_note_id")
        .and_then(|v| v.as_str())
        .map(str::to_string);

    // If a target_note_id is given, verify the note exists and belongs to this account.
    if let Some(ref nid) = target_note_id {
        let exists = notes::get_by_id(db, nid, account_id)
            .await
            .map_err(|_| (-32000, "database error".to_string()))?
            .is_some();
        if !exists {
            return Err((-32602, "target_note_id not found".to_string()));
        }
    }

    let proposal_id = mondview_core::new_proposal_id();
    let now = now_iso();

    let row = ProposalRow {
        proposal_id: proposal_id.clone(),
        account_id: account_id.to_string(),
        target_note_id,
        pairing_id: pairing_id.to_string(),
        body_ciphertext: body_ciphertext.to_string(),
        nonce,
        associated_data,
        status: ProposalStatus::Pending,
        resolution_reason_ciphertext: None,
        created_at: now.clone(),
        resolved_at: None,
        hints_json: None,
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
            "resolution_reason_ciphertext": null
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
                "created_at": now
            })).unwrap_or_default()
        }],
        "isError": false,
        "proposal_id": &proposal_id
    }))
}
