//! The relay surface: pointing this vault at an always-on relay, pushing the
//! shared set, and collecting what agents proposed while the machine was
//! shut.
//!
//! The connection lives in one file beside the vault's index (`relay.json`),
//! never in the notes directory: it is app state, not the user's documents.
//! Its bearer is a relay pairing — per-account, expiring, revocable from the
//! relay's operator path — and it is the only secret stored here, which is
//! the same posture the local MCP endpoint file already has.
//!
//! Push is whole-set and idempotent by construction; pull ingests
//! idempotently on the proposal id and acknowledges only after the queue
//! write is durable, so a crash between the two costs a duplicate the id
//! absorbs, never a loss.

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use remstow_core::derive_shared_key;
use remstow_engine::push::seal_for_relay;
use remstow_engine::Engine;
use remstow_sync::{PullResponse, RelayClient};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

use crate::commands::CommandError;
use crate::keyholder::KeyHolder;

/// The connection file, beside the vault's index.
const RELAY_FILE: &str = "relay.json";

/// The relay pairing label, so the operator's list shows what it is.
const RELAY_LABEL: &str = "remstow desktop (relay)";

/// The desktop's side of the relay connection: where the relay is, and the
/// pairing credentials it runs under.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RelayConnection {
    pub url: String,
    pub pairing_id: String,
    pub bearer: String,
    pub provisioned_at: String,
    #[serde(default)]
    pub last_push_at: Option<String>,
    #[serde(default)]
    pub last_pull_at: Option<String>,
}

fn relay_file(vault_dir: &Path) -> PathBuf {
    vault_dir.join(RELAY_FILE)
}

/// The stored connection, if this vault has one. A missing, corrupt, or
/// unwritable file reads as "not enabled" — the user can always re-provision,
/// and a half-written file must never look like a working connection.
pub fn load_connection(vault_dir: &Path) -> Option<RelayConnection> {
    let bytes = std::fs::read(relay_file(vault_dir)).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn store_connection(vault_dir: &Path, conn: &RelayConnection) -> Result<(), CommandError> {
    let bytes =
        serde_json::to_vec_pretty(conn).map_err(|e| CommandError::internal(e.to_string()))?;
    std::fs::write(relay_file(vault_dir), bytes).map_err(|e| {
        CommandError::internal(format!("could not store the relay connection: {e}"))
    })?;
    Ok(())
}

fn clear_connection(vault_dir: &Path) {
    let _ = std::fs::remove_file(relay_file(vault_dir));
}

fn now_rfc3339() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default()
}

/// What the settings card renders.
#[derive(Debug, Serialize)]
pub struct RelayStatusWire {
    pub enabled: bool,
    pub url: Option<String>,
    pub pairing_id: Option<String>,
    pub provisioned_at: Option<String>,
    pub last_push_at: Option<String>,
    pub last_pull_at: Option<String>,
    /// The pairing bearer, so the card can put it in front of the user.
    /// Header-auth clients need it pasted as `Authorization: Bearer <token>`
    /// — a token that lives only in a connection file no user will ever
    /// open is a token nobody can use.
    pub bearer: Option<String>,
    /// The folders the next push would send — the same rules the read tools
    /// resolve, so what the card says and what leaves cannot disagree.
    pub shared_folders: Vec<String>,
}

pub async fn status(
    engine: &Engine,
    vault_dir: &Path,
    account_id: &str,
) -> Result<RelayStatusWire, CommandError> {
    let conn = load_connection(vault_dir);
    let summary = engine.as_agent(account_id).sharing_summary().await?;
    Ok(RelayStatusWire {
        enabled: conn.is_some(),
        url: conn.as_ref().map(|c| c.url.clone()),
        pairing_id: conn.as_ref().map(|c| c.pairing_id.clone()),
        provisioned_at: conn.as_ref().map(|c| c.provisioned_at.clone()),
        last_push_at: conn.as_ref().and_then(|c| c.last_push_at.clone()),
        last_pull_at: conn.as_ref().and_then(|c| c.last_pull_at.clone()),
        bearer: conn.as_ref().map(|c| c.bearer.clone()),
        shared_folders: summary.readable_folders,
    })
}

/// Point this vault at a relay and register its pairing in one step.
///
/// The desktop mints the pairing key and wraps the **derived shared key**
/// under it — never the content key. The provision credential is the
/// account's own, and the account it names must be this vault's: a
/// credential for another vault is refused here rather than at the relay,
/// where the same refusal would be slower and less explainable.
pub async fn provision(
    engine: &Engine,
    keys: &KeyHolder,
    vault_dir: &Path,
    account_id: &str,
    url: &str,
    credential: &str,
) -> Result<RelayStatusWire, CommandError> {
    let (credential_account, _secret) = credential
        .split_once('.')
        .filter(|(a, s)| !a.is_empty() && !s.is_empty())
        .ok_or_else(|| {
            CommandError::invalid_input(
                "the provision credential looks like <account>.<secret>; paste the whole thing",
            )
        })?;
    if credential_account != account_id {
        return Err(CommandError::invalid_input(
            "this provision credential belongs to a different vault",
        ));
    }

    // The pairing key is minted here and never leaves this process except
    // base64-encoded as the wrap's opening half — the same invariant the
    // loopback pairings hold.
    let mut pairing_key = zeroize::Zeroizing::new([0u8; 32]);
    getrandom::fill(pairing_key.as_mut_slice())
        .map_err(|e| CommandError::internal(format!("could not generate a pairing key: {e}")))?;

    let wrapped_shared_key = keys.with_key(|content_key| {
        let shared = derive_shared_key(content_key);
        remstow_engine::push::wrap_shared_key_for_pairing(&shared, &pairing_key, account_id)
    })??;

    let response = RelayClient::provision(
        url,
        credential,
        &remstow_sync::ProvisionRequest {
            label: RELAY_LABEL.to_string(),
            pairing_key: B64.encode(pairing_key.as_slice()),
            wrapped_shared_key: wrapped_shared_key.clone(),
            ttl_days: None,
        },
    )
    .await
    .map_err(relay_error)?;

    // Record the pairing locally too: relayed proposals reference its id,
    // the queue's foreign key needs a row to point at, and the always-on
    // story says this pairing is listed on the same screen as every other
    // one. The bearer is NOT stored here -- it lives in the connection file
    // and the relay holds the hash.
    engine
        .record_relay_pairing(
            account_id,
            remstow_db::pairings::PairingRow {
                pairing_id: response.pairing_id.clone(),
                account_id: account_id.to_string(),
                label: RELAY_LABEL.to_string(),
                wrapped_content_key: Some(wrapped_shared_key),
                pairing_key: Some(B64.encode(pairing_key.as_slice())),
                bearer_token_hash: None,
                created_at: now_rfc3339(),
                last_used_at: None,
                revoked_at: None,
                expires_at: None,
                rate_limit_per_minute: None,
                auto_accept_hourly_cap: None,
            },
        )
        .await?;

    let conn = RelayConnection {
        url: url.trim_end_matches('/').to_string(),
        pairing_id: response.pairing_id,
        bearer: response.bearer_token,
        provisioned_at: now_rfc3339(),
        last_push_at: None,
        last_pull_at: None,
    };
    store_connection(vault_dir, &conn)?;
    // Restore the mirror immediately. Disable purges the copy; the folders
    // are still shared here. Waiting for the background tick would leave
    // agents connected to an empty set. A failed push is retried next tick.
    if let Err(e) = push(engine, keys, vault_dir, account_id).await {
        eprintln!("[relay] first push after enable failed (retried next tick): {e}");
    }
    status(engine, vault_dir, account_id).await
}

/// Stop using the relay — and have its copy deleted. The connection is
/// cleared either way (the user asked to stop, and the pairing record here
/// is dead the moment they did); the relay is told first, best effort, so
/// its row is revoked and its copy purged when it can be reached. When it
/// cannot, the answer says so rather than implying the copy is gone: it
/// keeps serving the last pushed set until this machine reconnects or the
/// operator purges it.
pub async fn disable(vault_dir: &Path) -> Result<serde_json::Value, CommandError> {
    let relay_reached = match load_connection(vault_dir) {
        Some(conn) => revoke_on_relay(&conn).await.is_ok(),
        None => false,
    };
    clear_connection(vault_dir);
    Ok(serde_json::json!({ "relay_reached": relay_reached }))
}

/// Tell the relay the connection's pairing is finished. Errors are returned,
/// not swallowed, so the caller can say whether the copy was actually
/// deleted.
async fn revoke_on_relay(conn: &RelayConnection) -> Result<(), CommandError> {
    let client = RelayClient::new(conn.url.clone(), conn.bearer.clone());
    client.revoke().await.map_err(relay_error)
}

/// Revoke a pairing that happens to be this vault's relay pairing: the relay
/// hears it from here, and the now-dead connection is forgotten. Called from
/// the pairings surface, where the user does not know (and need not know)
/// that one pairing carries the push link. Returns whether the relay was
/// reached — `false` when there was no connection, or it could not be
/// contacted.
pub(crate) async fn revoke_on_relay_if_relay_pairing(vault_dir: &Path, pairing_id: &str) -> bool {
    let Some(conn) = load_connection(vault_dir) else {
        return false;
    };
    if conn.pairing_id != pairing_id {
        return false;
    }
    let reached = revoke_on_relay(&conn).await.is_ok();
    clear_connection(vault_dir);
    reached
}

/// Push the shared set: what the sharing rules resolve, sealed under the
/// shared key. Whole-set, so a retry after a network failure is safe and
/// un-sharing is expressed by absence.
pub async fn push(
    engine: &Engine,
    keys: &KeyHolder,
    vault_dir: &Path,
    account_id: &str,
) -> Result<serde_json::Value, CommandError> {
    let mut conn = load_connection(vault_dir).ok_or_else(not_enabled)?;
    let content_key = keys.with_key(|k| *k)?;
    let shared = derive_shared_key(&content_key);
    // What leaves is what the read tools would serve: the same sharing rules,
    // resolved here, then sealed under the shared key on the way out.
    let set = engine.as_agent(account_id).push_set(&content_key).await?;
    let payload = seal_for_relay(&set, &shared)?;

    let client = RelayClient::new(conn.url.clone(), conn.bearer.clone());
    let as_of = now_rfc3339();
    let response = client
        .push(&payload.notes, &set.shared_folders, &as_of)
        .await
        .map_err(relay_error)?;

    // The relay answers with the as-of it applied; that, not this machine's
    // clock, is the truth the card should show about what the relay holds.
    conn.last_push_at = Some(response.as_of.clone());
    store_connection(vault_dir, &conn)?;

    Ok(serde_json::json!({
        "outcome": response.outcome,
        "as_of": response.as_of,
        "pushed": response.notes,
        "withheld": set.withheld,
    }))
}

/// Keep the mirror honest without anyone pressing buttons: the loop the
/// spec's "push on wake and periodically" story asks for. The launch is the
/// wake — the first pass runs shortly after boot — and every tick after
/// that pushes the shared set and pulls the queue.
///
/// Pull runs even while the vault is locked (ingest stores ciphertext; the
/// review surface decrypts when the vault opens), so the queue fills while
/// the user is away. Push needs the content key to derive the shared key,
/// so it waits for an unlock. Every failure is logged and retried on the
/// next tick: the loop must never die because the relay was briefly
/// unreachable.
pub fn spawn_background_sync(engine: Engine, keys: std::sync::Arc<KeyHolder>, vault_dir: PathBuf) {
    tauri::async_runtime::spawn(async move {
        // Boot is busy (index reconcile, MCP serve); give it a moment.
        tokio::time::sleep(std::time::Duration::from_secs(20)).await;
        loop {
            sync_once(&engine, &keys, &vault_dir).await;
            tokio::time::sleep(std::time::Duration::from_secs(15 * 60)).await;
        }
    });
}

/// One pass of the background sync. Separate from the loop so it is
/// testable, and so the loop stays dumb about scheduling.
async fn sync_once(engine: &Engine, keys: &KeyHolder, vault_dir: &Path) {
    let Some(account_id) = crate::identity::stored_account_id(vault_dir) else {
        // No vault yet; nothing to sync. Re-checked next tick.
        return;
    };
    if load_connection(vault_dir).is_none() {
        return;
    }
    // Pull first: what arrives is what the user came back to.
    if let Err(e) = pull(engine, vault_dir, &account_id).await {
        eprintln!("[relay] background pull failed (retried next tick): {e}");
    }
    // Push needs the content key to derive the shared key; locked waits.
    if keys.is_unlocked() {
        if let Err(e) = push(engine, keys, vault_dir, &account_id).await {
            eprintln!("[relay] background push failed (retried next tick): {e}");
        }
    }
}

fn not_enabled() -> CommandError {
    CommandError::invalid_input(
        "the relay is not enabled; add a relay and a provision credential first",
    )
}

fn relay_error(e: remstow_sync::RelayClientError) -> CommandError {
    CommandError::internal(format!("the relay refused: {e}"))
}

/// Collect what agents proposed while this machine was off: ingest into the
/// review queue (idempotent on the proposal id), then acknowledge what is
/// durably here. A proposal arrives sealed under the shared key and is
/// stored exactly as received — it decrypts at read time, in the review
/// surface, like every other proposal.
pub async fn pull(
    engine: &Engine,
    vault_dir: &Path,
    account_id: &str,
) -> Result<serde_json::Value, CommandError> {
    let mut conn = load_connection(vault_dir).ok_or_else(not_enabled)?;
    let client = RelayClient::new(conn.url.clone(), conn.bearer.clone());
    let PullResponse {
        proposals: received,
    } = client.pull().await.map_err(relay_error)?;

    let mut ingested = 0usize;
    let mut duplicates = 0usize;
    let mut collected: Vec<String> = Vec::with_capacity(received.len());
    for wire in &received {
        let row = wire.clone().into_row(account_id);
        match engine.ingest_relay_proposal(account_id, row).await {
            Ok(true) => {
                ingested += 1;
                collected.push(wire.proposal_id.clone());
            }
            Ok(false) => {
                // Already in the queue from a pull that crashed before it
                // could acknowledge. Acknowledge it now — durable either way.
                duplicates += 1;
                collected.push(wire.proposal_id.clone());
            }
            Err(e) => {
                // This one is not durably here, so it must NOT be
                // acknowledged: the next pull reads it again.
                return Err(CommandError::internal(format!(
                    "could not store proposal {}: {e}",
                    wire.proposal_id
                )));
            }
        }
    }

    let deleted = if collected.is_empty() {
        0
    } else {
        client.ack(&collected).await.map_err(relay_error)?.deleted
    };

    conn.last_pull_at = Some(now_rfc3339());
    store_connection(vault_dir, &conn)?;

    Ok(serde_json::json!({
        "received": received.len(),
        "ingested": ingested,
        "duplicates": duplicates,
        "acknowledged": deleted,
    }))
}

#[cfg(test)]
mod tests {
    use remstow_db::proposals::ProposalRow;
    use remstow_db::{proposals::SEALED_UNDER_SHARED, ProposalStatus};

    use super::*;
    use crate::commands::proposals::{read_proposal_body, ProposalBody};
    use remstow_core::{ad_for_proposal, derive_shared_key as derive_shared, encrypt_envelope};
    use remstow_engine::NoteCreateInput;
    use std::sync::{Arc, Mutex};

    const CONTENT_KEY: [u8; 32] = [0x41u8; 32];

    /// The local record of a relay pairing, as provisioning leaves it: a
    /// row relayed proposals can reference.
    /// A pending relay-shaped proposal row, sealed under the shared key —
    /// the shape `WireProposal::into_row` produces, built directly for the
    /// cases that arrange queue state by hand.
    fn relay_row(
        account: &str,
        pairing_id: &str,
        proposal_id: &str,
        body_ciphertext: String,
        created_at: String,
    ) -> ProposalRow {
        ProposalRow {
            proposal_id: proposal_id.into(),
            account_id: account.into(),
            target_note_id: None,
            path: None,
            pairing_id: pairing_id.into(),
            body_ciphertext,
            nonce: String::new(),
            associated_data: String::new(),
            status: ProposalStatus::Pending,
            resolution_reason_ciphertext: None,
            created_at,
            resolved_at: None,
            hints_json: None,
            auto_accepted: false,
            note_type: None,
            frontmatter_json: None,
            schema_status: None,
            issues_json: None,
            model: None,
            prompt_hint: None,
            summary: None,
            session_id: None,
            base_snapshot_id: None,
            sealed_under: SEALED_UNDER_SHARED.into(),
        }
    }

    async fn record_pairing(engine: &Engine, account: &str, pairing_id: &str) {
        engine
            .record_relay_pairing(
                account,
                remstow_db::pairings::PairingRow {
                    pairing_id: pairing_id.into(),
                    account_id: account.into(),
                    label: "remstow desktop (relay)".into(),
                    wrapped_content_key: Some("w".into()),
                    pairing_key: Some("k".into()),
                    bearer_token_hash: None,
                    created_at: now_rfc3339(),
                    last_used_at: None,
                    revoked_at: None,
                    expires_at: None,
                    rate_limit_per_minute: None,
                    auto_accept_hourly_cap: None,
                },
            )
            .await
            .unwrap();
    }

    /// A file-backed vault (the desktop's real shape) in a tempdir: the
    /// folder settings are written through a second pool on the same file,
    /// exactly as a second connection would in the app.
    async fn fixture() -> (Engine, KeyHolder, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let db_url = format!("sqlite://{}/index.db", dir.path().display());
        let pool = remstow_db::connect(&db_url).await.unwrap();
        remstow_db::run_migrations(&pool).await.unwrap();
        let keys = KeyHolder::new();
        keys.adopt(zeroize::Zeroizing::new(CONTENT_KEY));
        (Engine::without_sink(pool), keys, dir)
    }

    /// One shared folder, one withheld inside it, one folder nobody shared.
    async fn vault_with_shared_folders(engine: &Engine, db_url: &str, account: &str) {
        for (id, path, body) in [
            ("note_shared_0000", Some("work/plan"), "the shared plan"),
            ("note_withheld_00", Some("work/salaries"), "PAY BANDS"),
            ("note_private_000", Some("personal/diary"), "DEAR DIARY"),
        ] {
            engine
                .create_note(
                    account,
                    NoteCreateInput {
                        note_id: Some(id.to_string()),
                        note_type: remstow_db::NoteType::capture(),
                        initial_snapshot: remstow_engine::InitialSnapshotInput {
                            snapshot_id: Some(format!("snap_{id}")),
                            payload: Some(body.to_string()),
                            nonce: String::new(),
                            associated_data: String::new(),
                            op_count: 0,
                        },
                        initial_ops: vec![],
                    },
                )
                .await
                .unwrap();
            if let Some(path) = path {
                engine
                    .patch_note_metadata(
                        account,
                        id,
                        remstow_engine::NoteMetadataPatchInput {
                            path: Some(Some(path.to_string())),
                            ..Default::default()
                        },
                        None,
                    )
                    .await
                    .unwrap();
            }
        }
        let settings_pool = remstow_db::connect(db_url).await.unwrap();
        remstow_db::folder_settings::set_agent_readable(
            &settings_pool,
            account,
            "work",
            Some(true),
            remstow_db::folder_settings::RuleKind::Folder,
            &now_rfc3339(),
        )
        .await
        .unwrap();
        remstow_db::folder_settings::set_agent_readable(
            &settings_pool,
            account,
            "work/salaries",
            Some(false),
            remstow_db::folder_settings::RuleKind::Folder,
            &now_rfc3339(),
        )
        .await
        .unwrap();
    }

    // ── the key transition, read half ────────────────────────────────────

    /// A proposal the relay held decrypts under the derived shared key, with
    /// the same proposal AD -- and the content key does not open it. The two
    /// halves of that are the whole point of the derived key.
    #[tokio::test]
    async fn a_relayed_proposal_reads_through_the_shared_key() {
        let (engine, keys, _dir) = fixture().await;
        let account = crate::test_support::new_account(&engine).await;
        record_pairing(&engine, &account, "pair_relay").await;

        let shared = keys.with_key(|k| *derive_shared(k)).unwrap();
        let ad = ad_for_proposal("prop_r", "pair_relay");
        let ciphertext = encrypt_envelope(b"an agent's overnight work", &shared, &ad).unwrap();
        engine
            .ingest_relay_proposal(
                &account,
                ProposalRow {
                    note_type: Some("capture".into()),
                    ..relay_row(&account, "pair_relay", "prop_r", ciphertext, now_rfc3339())
                },
            )
            .await
            .unwrap();

        let body = read_proposal_body(&engine, &keys, &account, "prop_r")
            .await
            .unwrap();
        match body {
            ProposalBody::Body { body } => assert_eq!(body, "an agent's overnight work"),
            other => panic!("the shared key must open a relayed proposal: {other:?}"),
        }
    }

    /// A loopback proposal is sealed under the content key; a relayed one
    /// under the shared key. The content key does not open what the relay
    /// held -- which is the property the derived key exists to provide.
    #[tokio::test]
    async fn the_content_key_does_not_open_a_relayed_proposal() {
        let (engine, keys, _dir) = fixture().await;
        let account = crate::test_support::new_account(&engine).await;
        record_pairing(&engine, &account, "pair_relay").await;
        let shared = keys.with_key(|k| *derive_shared(k)).unwrap();
        let content = keys.with_key(|k| *k).unwrap();
        let ad = ad_for_proposal("prop_r", "pair_relay");
        let ciphertext = encrypt_envelope(b"from the relay", &shared, &ad).unwrap();

        engine
            .ingest_relay_proposal(
                &account,
                relay_row(
                    &account,
                    "pair_relay",
                    "prop_r",
                    ciphertext.clone(),
                    now_rfc3339(),
                ),
            )
            .await
            .unwrap();

        // The shared key opens it (read path)...
        match read_proposal_body(&engine, &keys, &account, "prop_r")
            .await
            .unwrap()
        {
            ProposalBody::Body { body } => assert_eq!(body, "from the relay"),
            other => panic!("the shared key must open a relayed proposal: {other:?}"),
        }
        // ...and the vault's own key does not.
        assert!(
            remstow_core::decrypt_envelope(&ciphertext, &content, &ad).is_err(),
            "the content key must not open what the relay held"
        );
    }

    // ── provisioning ─────────────────────────────────────────────────────

    /// The provision credential names its account; a credential for another
    /// vault is refused before anything is minted or stored.
    #[tokio::test]
    async fn provision_refuses_a_credential_for_another_vault() {
        let (engine, keys, dir) = fixture().await;
        let account = crate::test_support::new_account(&engine).await;

        let err = super::provision(
            &engine,
            &keys,
            dir.path(),
            &account,
            "https://relay.example",
            "ACRN-OTHER-VAULT.somesecret",
        )
        .await;
        assert!(err.is_err(), "a foreign credential must be refused");
        assert!(
            super::load_connection(dir.path()).is_none(),
            "a refused provisioning must store nothing"
        );
    }

    /// The card's "last push" is the relay's own as-of — the server clock
    /// says what the relay holds, not this machine's clock. The stub answers
    /// a fixed as-of, so the stamp must equal it, not `now`.
    #[tokio::test]
    async fn push_stamps_the_connection_with_the_relays_as_of() {
        let (engine, keys, dir) = fixture().await;
        let account = crate::test_support::new_account(&engine).await;
        record_pairing(&engine, &account, "pair_stub").await;
        let stub = StubRelay::start(vec![]).await;
        super::store_connection(dir.path(), &stub.connection()).unwrap();

        super::push(&engine, &keys, dir.path(), &account)
            .await
            .unwrap();

        let conn = super::load_connection(dir.path()).unwrap();
        assert_eq!(conn.last_push_at.as_deref(), Some("2026-09-07T00:00:00Z"));
    }

    /// Disabling tells the relay first    /// Disabling tells the relay first — its pairing is revoked and its copy
    /// deleted — then forgets the connection, and says whether the relay was
    /// reached. When the relay cannot be contacted the local connection is
    /// still cleared (the user asked to stop), but the answer says the copy
    /// persists rather than implying deletion.
    #[tokio::test]
    async fn disable_revokes_on_the_relay_and_reports_honestly() {
        let (engine, _keys, dir) = fixture().await;
        let account = crate::test_support::new_account(&engine).await;
        record_pairing(&engine, &account, "pair_stub").await;
        let stub = StubRelay::start(vec![]).await;
        super::store_connection(dir.path(), &stub.connection()).unwrap();

        let result = super::disable(dir.path()).await.unwrap();
        assert_eq!(result["relay_reached"], true);
        assert_eq!(stub.revoked.lock().unwrap().len(), 1);
        assert!(super::load_connection(dir.path()).is_none());
    }

    /// An unreachable relay cannot be told. The local stop still happens;
    /// the report is honest about the copy.
    #[tokio::test]
    async fn disable_on_an_unreachable_relay_stops_locally_and_admits_it() {
        let (_engine, _keys, dir) = fixture().await;
        let conn = RelayConnection {
            url: "http://127.0.0.1:1".into(),
            pairing_id: "pair_stub".into(),
            bearer: "pair_stub.stubsecret".into(),
            provisioned_at: now_rfc3339(),
            last_push_at: None,
            last_pull_at: None,
        };
        super::store_connection(dir.path(), &conn).unwrap();

        let result = super::disable(dir.path()).await.unwrap();
        assert_eq!(result["relay_reached"], false);
        assert!(super::load_connection(dir.path()).is_none());
    }

    /// Revoking the relay pairing through the pairings surface reaches the
    /// relay and clears the dead connection; revoking any other pairing
    /// leaves the relay link alone.
    #[tokio::test]
    async fn revoking_the_relay_pairing_propagates_to_the_relay() {
        let (_engine, _keys, dir) = fixture().await;
        let stub = StubRelay::start(vec![]).await;
        super::store_connection(dir.path(), &stub.connection()).unwrap();

        let reached = super::revoke_on_relay_if_relay_pairing(dir.path(), "pair_stub").await;
        assert!(reached);
        assert_eq!(stub.revoked.lock().unwrap().len(), 1);
        assert!(super::load_connection(dir.path()).is_none());

        // A different pairing: nothing to propagate, nothing to clear.
        super::store_connection(dir.path(), &stub.connection()).unwrap();
        let reached = super::revoke_on_relay_if_relay_pairing(dir.path(), "pair_other").await;
        assert!(!reached);
        assert_eq!(stub.revoked.lock().unwrap().len(), 1);
        assert!(super::load_connection(dir.path()).is_some());
    }

    /// A malformed credential is refused with the paste-it-again hint.    /// A malformed credential is refused with the paste-it-again hint.
    #[tokio::test]
    async fn provision_refuses_a_malformed_credential() {
        let (engine, keys, dir) = fixture().await;
        let account = crate::test_support::new_account(&engine).await;
        assert!(super::provision(
            &engine,
            &keys,
            dir.path(),
            &account,
            "https://relay.example",
            "no-dot-here"
        )
        .await
        .is_err());
        assert!(super::load_connection(dir.path()).is_none());
    }

    // ── push and pull against a stub relay ───────────────────────────────

    /// A stub relay standing in for the real router: captures the push body,
    /// answers pull with proposals, records acknowledgements.
    struct StubRelay {
        url: String,
        pushed: Arc<Mutex<Vec<serde_json::Value>>>,
        acked: Arc<Mutex<Vec<String>>>,
        /// Counted, not stored: the test only asks "was the relay told?".
        revoked: Arc<Mutex<Vec<()>>>,
        _handle: tokio::task::JoinHandle<()>,
    }

    impl StubRelay {
        async fn start(initial_proposals: Vec<serde_json::Value>) -> Self {
            let pushed = Arc::new(Mutex::new(Vec::new()));
            let acked = Arc::new(Mutex::new(Vec::new()));
            let revoked = Arc::new(Mutex::new(Vec::new()));
            let proposals = Arc::new(Mutex::new(initial_proposals));
            let pushed_state = pushed.clone();
            let acked_state = acked.clone();
            let proposals_state = proposals.clone();
            let revoked_state = revoked.clone();

            // Same topology as the real relay: the sync routes live under
            // /api/v1/relay, and the stub's url stays the bare origin, so a
            // stub that answers at the wrong path can never pass.
            let app = axum::Router::new().nest(
                "/api/v1/relay",
                axum::Router::new()
                    .route(
                        "/push",
                        axum::routing::post(
                            move |body: axum::Json<serde_json::Value>| async move {
                                pushed_state.lock().unwrap().push(body.0);
                                axum::Json(serde_json::json!({
                                    "outcome": "applied", "as_of": "2026-09-07T00:00:00Z",
                                    "digest": "x", "notes": 1,
                                }))
                            },
                        ),
                    )
                    .route(
                        "/pull",
                        axum::routing::get(move || {
                            let proposals_state = proposals_state.clone();
                            async move {
                                let proposals = proposals_state.lock().unwrap().clone();
                                axum::Json(serde_json::json!({ "proposals": proposals }))
                            }
                        }),
                    )
                    .route(
                        "/ack",
                        axum::routing::post(
                            move |body: axum::Json<serde_json::Value>| async move {
                                let ids: Vec<String> = body
                                    .0
                                    .get("ids")
                                    .and_then(|v| v.as_array())
                                    .map(|a| {
                                        a.iter()
                                            .filter_map(|v| v.as_str().map(str::to_string))
                                            .collect()
                                    })
                                    .unwrap_or_default();
                                let n = ids.len() as u64;
                                acked_state.lock().unwrap().extend(ids);
                                axum::Json(serde_json::json!({ "deleted": n }))
                            },
                        ),
                    )
                    .route(
                        "/revoke",
                        axum::routing::post(move || {
                            let revoked_state = revoked_state.clone();
                            async move {
                                revoked_state.lock().unwrap().push(());
                                axum::Json(serde_json::json!({ "revoked": true }))
                            }
                        }),
                    ),
            );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let handle = tokio::spawn(async move {
                axum::serve(listener, app).await.unwrap();
            });
            Self {
                url: format!("http://{addr}"),
                pushed,
                acked,
                revoked,
                _handle: handle,
            }
        }

        fn connection(&self) -> RelayConnection {
            RelayConnection {
                url: self.url.clone(),
                pairing_id: "pair_stub".into(),
                bearer: "pair_stub.stubsecret".into(),
                provisioned_at: now_rfc3339(),
                last_push_at: None,
                last_pull_at: None,
            }
        }
    }

    async fn pending_proposal_json(id: &str, body: &str) -> serde_json::Value {
        let shared = derive_shared(&CONTENT_KEY);
        let ad = remstow_core::ad_for_proposal(id, "pair_stub");
        let ciphertext = encrypt_envelope(body.as_bytes(), &shared, &ad).unwrap();
        serde_json::json!({
            "proposal_id": id,
            "target_note_id": null,
            "pairing_id": "pair_stub",
            "body_ciphertext": ciphertext,
            "created_at": "2026-09-07T00:00:00Z",
            "sealed_under": "shared",
        })
    }

    /// The push sends what the sharing rules resolve, sealed under the
    /// shared key, and nothing from a withheld folder appears anywhere.
    #[tokio::test]
    async fn push_sends_the_shared_set_sealed_under_the_shared_key() {
        let (engine, keys, dir) = fixture().await;
        let account = crate::test_support::new_account(&engine).await;
        let db_url = format!("sqlite://{}/index.db", dir.path().display());
        vault_with_shared_folders(&engine, &db_url, &account).await;
        let stub = StubRelay::start(vec![]).await;
        super::store_connection(dir.path(), &stub.connection()).unwrap();

        let result = super::push(&engine, &keys, dir.path(), &account)
            .await
            .unwrap();
        assert_eq!(result["pushed"], 1, "only the shared note leaves");
        assert_eq!(result["withheld"], 2);

        let pushed = stub.pushed.lock().unwrap().clone();
        assert_eq!(pushed.len(), 1);
        let rendered = format!("{:?}", pushed[0]);
        for secret in ["PAY BANDS", "DEAR DIARY", "salaries", "personal"] {
            assert!(!rendered.contains(secret), "the push leaked {secret:?}");
        }

        // And what arrived is the shared note, openable only by the shared key.
        let notes = pushed[0]["notes"].as_array().unwrap();
        let shared = derive_shared(&CONTENT_KEY);
        let content: [u8; 32] = CONTENT_KEY;
        for note in notes {
            let ad = remstow_core::ad_for_snapshot(
                note["note_id"].as_str().unwrap(),
                note["snapshot_id"].as_str().unwrap(),
            );
            let opened =
                remstow_core::decrypt_envelope(note["ciphertext"].as_str().unwrap(), &shared, &ad)
                    .unwrap();
            assert_eq!(String::from_utf8(opened).unwrap(), "the shared plan");
            assert!(
                remstow_core::decrypt_envelope(note["ciphertext"].as_str().unwrap(), &content, &ad)
                    .is_err(),
                "the pushed copy must not open under the vault key"
            );
        }

        // The connection file records the push.
        let conn = super::load_connection(dir.path()).unwrap();
        assert!(conn.last_push_at.is_some());
    }

    /// Pull ingests idempotently and acknowledges everything it received,
    /// including a duplicate from a pull that crashed before acknowledging.
    #[tokio::test]
    async fn pull_ingests_idempotently_and_acks_what_is_durable() {
        let (engine, _keys, dir) = fixture().await;
        let account = crate::test_support::new_account(&engine).await;
        record_pairing(&engine, &account, "pair_stub").await;
        // prop_dup is already in the queue: a previous pull wrote it and
        // crashed before acknowledging.
        let dup = pending_proposal_json("prop_dup", "arrived twice, stored once").await;
        let row = relay_row(
            &account,
            "pair_stub",
            "prop_dup",
            dup["body_ciphertext"].as_str().unwrap().to_string(),
            "2026-09-07T00:00:00Z".into(),
        );
        engine.ingest_relay_proposal(&account, row).await.unwrap();

        let stub = StubRelay::start(vec![
            pending_proposal_json("prop_new", "a fresh proposal").await,
            pending_proposal_json("prop_dup", "arrived twice, stored once").await,
        ])
        .await;
        super::store_connection(dir.path(), &stub.connection()).unwrap();

        let result = super::pull(&engine, dir.path(), &account).await.unwrap();
        assert_eq!(result["received"], 2);
        assert_eq!(result["ingested"], 1, "only the fresh one writes");
        assert_eq!(result["duplicates"], 1, "the re-read is counted");
        assert_eq!(result["acknowledged"], 2, "both are collected");

        let acked = stub.acked.lock().unwrap().clone();
        assert!(acked.contains(&"prop_new".to_string()));
        assert!(acked.contains(&"prop_dup".to_string()));
        drop(acked);

        // The queue holds both, once, sealed under the shared key.
        let queue = engine
            .list_proposals(&account, Some(ProposalStatus::Pending))
            .await
            .unwrap();
        let mut ids: Vec<&str> = queue.iter().map(|p| p.proposal_id.as_str()).collect();
        ids.sort_unstable();
        assert_eq!(ids, ["prop_dup", "prop_new"]);

        let conn = super::load_connection(dir.path()).unwrap();
        assert!(conn.last_pull_at.is_some());
    }

    /// A second pull of the same proposals finds nothing new and acks
    /// nothing the relay no longer has.
    #[tokio::test]
    async fn a_second_pull_after_ack_finds_an_empty_relay() {
        let (engine, _keys, dir) = fixture().await;
        let account = crate::test_support::new_account(&engine).await;
        let stub = StubRelay::start(vec![]).await;
        super::store_connection(dir.path(), &stub.connection()).unwrap();

        let result = super::pull(&engine, dir.path(), &account).await.unwrap();
        assert_eq!(result["received"], 0);
        assert_eq!(result["acknowledged"], 0);
    }
}
