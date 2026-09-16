//! Folder trust and MCP pairings — local reads three surfaces need to render.
//!
//! These were stubbed as hosted-only when the IPC transport was built, which
//! was wrong: both are ordinary local tables the engine already owns, and
//! nothing about them needs a server. The cost of the mistake was that the
//! sidebar, the note pane and both reviewing panels *eagerly* read them on
//! mount, so the throwing stubs took the whole app down at boot rather than
//! degrading. Three of the four Phase 3 surfaces could not render.
//!
//! Scope: the reads, plus the trust writes the explorer's own menu performs.
//! Pairing *creation* stays absent — minting one is the MCP work in a later
//! phase, and there is nothing local to create yet.
//!
//! Field names are the wire contract, and the contract is
//! `crates/remstow-server/src/wire.rs`. See the note on `NoteMetadata`.

use base64::{engine::general_purpose::STANDARD, Engine as _};
use remstow_core::{ad_for_mcp_wrapped_key, encrypt_envelope};
use remstow_db::accounts::AccountRow;
use remstow_db::folder_settings::RuleKind;
use remstow_db::pairings::PairingRow;
use remstow_engine::Engine;
use serde::Serialize;

use crate::commands::CommandError;
use crate::keyholder::KeyHolder;

/// The DB defaults a NULL limit reads back as. Mirrors the server's mapping so
/// a pairing displays identically on both clients.
const DEFAULT_RATE_LIMIT_PER_MINUTE: i64 = 60;
const DEFAULT_AUTO_ACCEPT_HOURLY_CAP: i64 = 240;

/// One sharing/trust rule. `folder_path` is the rule key; `kind` says whether
/// it is keyed on a folder (reaching everything beneath) or on one note
/// (reaching exactly itself). The field name is the wire contract.
#[derive(Debug, Serialize)]
pub struct FolderSetting {
    pub folder_path: String,
    pub auto_accept: bool,
    /// Tri-state: `null` is no opinion and inherits, `false` withholds the
    /// target from agents even inside a shared parent.
    pub agent_readable: Option<bool>,
    pub kind: RuleKind,
}

impl From<&remstow_db::folder_settings::FolderSettingRow> for FolderSetting {
    fn from(row: &remstow_db::folder_settings::FolderSettingRow) -> Self {
        Self {
            folder_path: row.folder_path.clone(),
            auto_accept: row.auto_accept,
            agent_readable: row.agent_readable,
            kind: row.kind,
        }
    }
}

#[derive(Debug, Serialize)]
pub struct McpPairing {
    pub pairing_id: String,
    pub label: String,
    pub created_at: String,
    pub last_used_at: Option<String>,
    pub revoked_at: Option<String>,
    /// When the bearer stops being accepted. `null` never expires.
    pub expires_at: Option<String>,
    pub rate_limit_per_minute: i64,
    pub auto_accept_hourly_cap: i64,
}

impl From<&PairingRow> for McpPairing {
    fn from(row: &PairingRow) -> Self {
        Self {
            pairing_id: row.pairing_id.clone(),
            label: row.label.clone(),
            created_at: row.created_at.clone(),
            last_used_at: row.last_used_at.clone(),
            revoked_at: row.revoked_at.clone(),
            expires_at: row.expires_at.clone(),
            rate_limit_per_minute: row
                .rate_limit_per_minute
                .unwrap_or(DEFAULT_RATE_LIMIT_PER_MINUTE),
            auto_accept_hourly_cap: row
                .auto_accept_hourly_cap
                .unwrap_or(DEFAULT_AUTO_ACCEPT_HOURLY_CAP),
        }
    }
}

/// The local account, as the settings page reads it.
///
/// `status` and `paid_through_at` are hosted-billing concepts that a local
/// vault has no opinion on; they are carried because the shared type declares
/// them, and the UI hides the optional ones when absent.
#[derive(Debug, Serialize)]
pub struct Account {
    pub account_id: String,
    pub status: remstow_db::types::AccountStatus,
    pub paid_through_at: Option<String>,
    pub last_login_at: Option<String>,
    pub created_at: String,
}

impl From<&AccountRow> for Account {
    fn from(row: &AccountRow) -> Self {
        Self {
            account_id: row.account_id.clone(),
            status: row.status,
            paid_through_at: row.paid_through_at.clone(),
            last_login_at: row.last_login_at.clone(),
            created_at: row.created_at.clone(),
        }
    }
}

/// Read the open vault's account. The settings page reads this eagerly, so a
/// throwing stub took the whole page down when the nav reached it.
pub async fn get_account(engine: &Engine, account_id: &str) -> Result<Account, CommandError> {
    engine
        .get_account(account_id)
        .await?
        .as_ref()
        .map(Account::from)
        .ok_or_else(|| CommandError::not_found("this vault has no account"))
}

/// Every trusted-folder setting for the account.
pub async fn list_folder_settings(
    engine: &Engine,
    account_id: &str,
) -> Result<Vec<FolderSetting>, CommandError> {
    Ok(engine
        .list_folder_settings(account_id)
        .await?
        .iter()
        .map(FolderSetting::from)
        .collect())
}

/// Trust or untrust a folder, or a single note. The engine validates the key.
///
/// Returns the resulting setting because the HTTP route does, and the shared
/// gateway type is written against that.
pub async fn upsert_folder_setting(
    engine: &Engine,
    account_id: &str,
    folder_path: &str,
    auto_accept: bool,
    kind: RuleKind,
) -> Result<FolderSetting, CommandError> {
    engine
        .upsert_folder_setting(account_id, folder_path, auto_accept, kind)
        .await?;
    read_back(engine, account_id, folder_path).await
}

/// Share a folder or a single note with agents, withhold it, or clear the
/// opinion.
///
/// `None` clears rather than withholds, and the difference matters: a cleared
/// target inherits from its nearest ancestor with an opinion, while a withheld
/// one stays closed inside a shared parent.
pub async fn set_folder_agent_readable(
    engine: &Engine,
    account_id: &str,
    folder_path: &str,
    agent_readable: Option<bool>,
    kind: RuleKind,
) -> Result<FolderSetting, CommandError> {
    engine
        .set_folder_agent_readable(account_id, folder_path, agent_readable, kind)
        .await?;
    read_back(engine, account_id, folder_path).await
}

/// Return the row as it now stands rather than echoing the request: the two
/// flags share a row, and echoing back only what was sent would report a stale
/// value for the other one.
async fn read_back(
    engine: &Engine,
    account_id: &str,
    folder_path: &str,
) -> Result<FolderSetting, CommandError> {
    engine
        .list_folder_settings(account_id)
        .await?
        .iter()
        .find(|row| row.folder_path == folder_path)
        .map(FolderSetting::from)
        .ok_or_else(|| CommandError::not_found("folder setting not found"))
}

/// Rotate a pairing's bearer, keeping its id, label, limits and key material.
///
/// No key work: the bearer authenticates, the wrapped key material decrypts,
/// and they are separate columns. That is why rotation is cheap enough to be
/// worth offering, and why it does not need the vault open in the way minting
/// does.
pub async fn remint_pairing(
    engine: &Engine,
    account_id: &str,
    pairing_id: &str,
    ttl_days: Option<i64>,
) -> Result<PairingCreated, CommandError> {
    let (row, bearer_token) = engine
        .remint_pairing(account_id, pairing_id, ttl_days)
        .await?;
    Ok(PairingCreated {
        pairing: McpPairing::from(&row),
        bearer_token,
    })
}

/// Clear a folder's setting. `false` when there was nothing to clear.
pub async fn delete_folder_setting(
    engine: &Engine,
    account_id: &str,
    folder_path: &str,
) -> Result<bool, CommandError> {
    Ok(engine
        .delete_folder_setting(account_id, folder_path)
        .await?)
}

/// What a freshly minted pairing hands back. The bearer is returned exactly
/// once: only its hash is stored.
#[derive(Debug, Serialize)]
pub struct PairingCreated {
    pub pairing: McpPairing,
    pub bearer_token: String,
}

/// Mint a pairing so an agent can reach this vault.
///
/// The content key is wrapped **here**, in Rust, under a freshly generated
/// pairing key. That is the whole reason this is a command rather than a
/// frontend call: on the web the browser holds the key and can wrap it itself,
/// but the desktop's entire point is that key bytes never reach the webview.
/// The wrapped key and the pairing key are wire-bound material; the content key
/// itself never leaves this function.
pub fn mint_pairing_material(
    keys: &KeyHolder,
    account_id: &str,
) -> Result<(String, String), CommandError> {
    // `Zeroizing` rather than a manual `fill(0)`: a plain overwrite of a buffer
    // that is never read again is dead code, and a compiler is entitled to
    // remove it. This is the same wrapper the key holder uses.
    let mut pairing_key = zeroize::Zeroizing::new([0u8; 32]);
    getrandom::fill(pairing_key.as_mut_slice())
        .map_err(|e| CommandError::internal(format!("could not generate a pairing key: {e}")))?;

    let ad = ad_for_mcp_wrapped_key(account_id);
    let wrapped = keys.with_key(|key: &[u8; 32]| encrypt_envelope(key, &pairing_key, &ad))??;

    // The base64 copy crosses the wire by design — a paired agent unwraps the
    // content key with it. The raw bytes are zeroed when `pairing_key` drops.
    let pairing_key_b64 = STANDARD.encode(pairing_key.as_slice());
    Ok((wrapped, pairing_key_b64))
}

/// Create a pairing: wrap the key, store the row, return the bearer once.
pub async fn create_pairing(
    engine: &Engine,
    keys: &KeyHolder,
    account_id: &str,
    label: &str,
    ttl_days: Option<i64>,
) -> Result<PairingCreated, CommandError> {
    let (wrapped_content_key, pairing_key) = mint_pairing_material(keys, account_id)?;
    let (row, bearer_token) = engine
        .create_pairing(
            account_id,
            remstow_engine::PairingCreateInput {
                label: label.to_string(),
                wrapped_content_key,
                pairing_key,
                ttl_days,
            },
        )
        .await?;
    Ok(PairingCreated {
        pairing: McpPairing::from(&row),
        bearer_token,
    })
}

/// Revoke a pairing, so a bearer that has leaked stops working. When the
/// pairing happens to be this vault's relay pairing, the relay hears it
/// from here — its row and its copy must not outlive the revocation just
/// because the user pressed the button in the pairings list rather than on
/// the relay card.
pub async fn revoke_pairing(
    engine: &Engine,
    vault_dir: &std::path::Path,
    account_id: &str,
    pairing_id: &str,
) -> Result<(), CommandError> {
    engine.revoke_pairing(account_id, pairing_id).await?;
    crate::commands::relay::revoke_on_relay_if_relay_pairing(vault_dir, pairing_id).await;
    Ok(())
}

/// Every pairing for the account. Read by the note pane and both reviewing
/// panels to label where a proposal came from.
pub async fn list_pairings(
    engine: &Engine,
    account_id: &str,
) -> Result<Vec<McpPairing>, CommandError> {
    Ok(engine
        .list_pairings(account_id)
        .await?
        .iter()
        .map(McpPairing::from)
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use remstow_db::pool::test_pool;

    async fn fixture() -> (Engine, String) {
        let engine = Engine::without_sink(test_pool().await);
        let account = crate::test_support::new_account(&engine).await;
        (engine, account)
    }

    /// The key set is the contract. A rename here hands the sidebar settings
    /// whose `folder_path` is `undefined`, and every folder reads as untrusted.
    #[test]
    fn folder_setting_keys_match_the_server_wire() {
        let value = serde_json::to_value(FolderSetting {
            folder_path: "projects".into(),
            auto_accept: true,
            agent_readable: Some(true),
            kind: RuleKind::Folder,
        })
        .unwrap();
        let mut keys: Vec<&str> = value
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            ["agent_readable", "auto_accept", "folder_path", "kind"]
        );
        // The spelling matters too: it is what the CHECK constraint stores and
        // what the settings UI switches on.
        assert_eq!(value["kind"], "folder");
        assert_eq!(
            serde_json::to_value(RuleKind::File).unwrap(),
            "file",
            "the other kind, so a rename of either variant is caught here"
        );
    }

    #[test]
    fn pairing_keys_match_the_server_wire() {
        let row = PairingRow {
            pairing_id: "prg_1".into(),
            account_id: "acc".into(),
            label: "laptop".into(),
            wrapped_content_key: None,
            pairing_key: None,
            bearer_token_hash: None,
            created_at: "2026-01-01T00:00:00Z".into(),
            last_used_at: None,
            revoked_at: None,
            expires_at: None,
            rate_limit_per_minute: None,
            auto_accept_hourly_cap: None,
        };
        let value = serde_json::to_value(McpPairing::from(&row)).unwrap();
        let mut keys: Vec<&str> = value
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "auto_accept_hourly_cap",
                "created_at",
                "expires_at",
                "label",
                "last_used_at",
                "pairing_id",
                "rate_limit_per_minute",
                "revoked_at",
            ]
        );
    }

    /// A NULL limit must read back as the DB default, not zero — zero would
    /// display as "no requests allowed" and, if ever written back, throttle the
    /// pairing to nothing.
    #[test]
    fn absent_limits_resolve_to_the_defaults() {
        let row = PairingRow {
            pairing_id: "prg_1".into(),
            account_id: "acc".into(),
            label: "laptop".into(),
            wrapped_content_key: None,
            pairing_key: None,
            bearer_token_hash: None,
            created_at: "2026-01-01T00:00:00Z".into(),
            last_used_at: None,
            revoked_at: None,
            expires_at: None,
            rate_limit_per_minute: None,
            auto_accept_hourly_cap: None,
        };
        let pairing = McpPairing::from(&row);
        assert_eq!(pairing.rate_limit_per_minute, 60);
        assert_eq!(pairing.auto_accept_hourly_cap, 240);
    }

    /// The state the sidebar boots into: a fresh local vault trusts nothing.
    /// This must be an empty list, not an error — the throwing stub is what
    /// took the explorer down.
    #[tokio::test]
    async fn a_fresh_vault_lists_no_trusted_folders_and_no_pairings() {
        let (engine, account) = fixture().await;
        assert!(list_folder_settings(&engine, &account)
            .await
            .unwrap()
            .is_empty());
        assert!(list_pairings(&engine, &account).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn trusting_a_folder_round_trips_and_can_be_cleared() {
        let (engine, account) = fixture().await;
        // Shared first: trusting a folder no agent can see is refused, because
        // auto-accept applies to proposals and none can arrive.
        set_folder_agent_readable(&engine, &account, "projects", Some(true), RuleKind::Folder)
            .await
            .unwrap();
        upsert_folder_setting(&engine, &account, "projects", true, RuleKind::Folder)
            .await
            .unwrap();

        let settings = list_folder_settings(&engine, &account).await.unwrap();
        assert_eq!(settings.len(), 1);
        assert_eq!(settings[0].folder_path, "projects");
        assert!(settings[0].auto_accept);
        assert_eq!(settings[0].agent_readable, Some(true));

        assert!(delete_folder_setting(&engine, &account, "projects")
            .await
            .unwrap());
        assert!(list_folder_settings(&engine, &account)
            .await
            .unwrap()
            .is_empty());
        // Clearing what is not there is a false, not an error.
        assert!(!delete_folder_setting(&engine, &account, "projects")
            .await
            .unwrap());
    }

    /// The two flags share a row and are written by separate commands, so each
    /// has to leave the other alone.
    #[tokio::test]
    async fn sharing_and_trust_do_not_overwrite_each_other() {
        let (engine, account) = fixture().await;
        set_folder_agent_readable(&engine, &account, "work", Some(true), RuleKind::Folder)
            .await
            .unwrap();
        let trusted = upsert_folder_setting(&engine, &account, "work", true, RuleKind::Folder)
            .await
            .unwrap();
        assert_eq!(
            trusted.agent_readable,
            Some(true),
            "the response reports the row, not just what was sent"
        );

        let cleared = set_folder_agent_readable(&engine, &account, "work", None, RuleKind::Folder)
            .await
            .unwrap();
        assert_eq!(cleared.agent_readable, None);
        assert!(
            !cleared.auto_accept,
            "unsharing takes precedence: a folder agents cannot see cannot stay trusted"
        );
    }

    /// Withholding is not the same as clearing, and the command has to carry
    /// the difference.
    #[tokio::test]
    async fn a_folder_can_be_withheld_inside_a_shared_parent() {
        let (engine, account) = fixture().await;
        set_folder_agent_readable(&engine, &account, "work", Some(true), RuleKind::Folder)
            .await
            .unwrap();
        let withheld = set_folder_agent_readable(
            &engine,
            &account,
            "work/salaries",
            Some(false),
            RuleKind::Folder,
        )
        .await
        .unwrap();
        assert_eq!(withheld.agent_readable, Some(false));

        assert!(
            upsert_folder_setting(&engine, &account, "work/salaries", true, RuleKind::Folder)
                .await
                .is_err(),
            "a withheld folder cannot be trusted however shared its parent is"
        );
    }

    #[tokio::test]
    async fn an_invalid_folder_path_is_refused() {
        let (engine, account) = fixture().await;
        assert!(
            upsert_folder_setting(&engine, &account, "../escape", true, RuleKind::Folder)
                .await
                .is_err(),
            "the engine's path validation must still apply over IPC"
        );
    }

    #[tokio::test]
    async fn pairings_are_scoped_to_their_account() {
        let (engine, account) = fixture().await;
        let other = crate::test_support::new_account(&engine).await;
        engine
            .create_pairing(
                &other,
                remstow_engine::PairingCreateInput {
                    label: "someone else".into(),
                    wrapped_content_key: "x".into(),
                    pairing_key: "y".into(),
                    ttl_days: None,
                },
            )
            .await
            .expect("pairing");

        assert!(list_pairings(&engine, &account).await.unwrap().is_empty());
        assert_eq!(list_pairings(&engine, &other).await.unwrap().len(), 1);
    }
    /// The settings page reads this on mount; it must answer for the vault that
    /// is actually open.
    #[tokio::test]
    async fn the_open_vault_reports_its_own_account() {
        let (engine, account) = fixture().await;
        let read = get_account(&engine, &account).await.unwrap();
        assert_eq!(read.account_id, account);
        assert!(!read.created_at.is_empty());
    }

    #[tokio::test]
    async fn an_unknown_account_is_not_found_rather_than_a_panic() {
        let (engine, _account) = fixture().await;
        assert!(matches!(
            get_account(&engine, "ACRN-NOPE").await,
            Err(CommandError::NotFound { .. })
        ));
    }

    /// The status enum has to reach the webview as the snake_case string the
    /// badge switches on, not a Rust variant name.
    #[test]
    fn account_keys_and_status_match_the_server_wire() {
        let row = AccountRow {
            account_id: "ACRN-1".into(),
            passphrase_hash: "h".into(),
            kdf_params: "{}".into(),
            status: remstow_db::types::AccountStatus::ClosedPending,
            paid_through_at: None,
            last_login_at: None,
            polar_customer_id: None,
            created_at: "2026-01-01T00:00:00Z".into(),
        };
        let value = serde_json::to_value(Account::from(&row)).unwrap();
        let mut keys: Vec<&str> = value
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "account_id",
                "created_at",
                "last_login_at",
                "paid_through_at",
                "status",
            ]
        );
        assert_eq!(value["status"], "closed_pending");
    }
    /// The desktop's reason for existing: the content key is wrapped in Rust,
    /// and neither it nor anything derived from it is legible in what comes
    /// back for the webview.
    #[test]
    fn minting_a_pairing_never_exposes_the_content_key() {
        let keys = KeyHolder::new();
        keys.adopt(zeroize::Zeroizing::new([1u8; 32]));
        let raw = keys.with_key(|k| *k).unwrap();

        let (wrapped, pairing_key) = mint_pairing_material(&keys, "ACRN-1").unwrap();

        let key_b64 = STANDARD.encode(raw);
        assert!(
            !wrapped.contains(&key_b64),
            "the content key must not appear wrapped"
        );
        assert_ne!(
            pairing_key, key_b64,
            "the pairing key is not the content key"
        );
        assert!(
            !STANDARD
                .decode(&wrapped)
                .unwrap()
                .windows(32)
                .any(|w| w == raw),
            "the raw key bytes must not appear in the envelope"
        );
    }

    /// Two pairings must not share a key, or revoking one would not contain the
    /// other.
    #[test]
    fn each_pairing_gets_its_own_key() {
        let keys = KeyHolder::new();
        keys.adopt(zeroize::Zeroizing::new([1u8; 32]));

        let (w1, k1) = mint_pairing_material(&keys, "ACRN-1").unwrap();
        let (w2, k2) = mint_pairing_material(&keys, "ACRN-1").unwrap();
        assert_ne!(k1, k2);
        assert_ne!(w1, w2, "a fresh key means a fresh envelope");
    }

    #[test]
    fn a_locked_vault_cannot_mint_a_pairing() {
        let keys = KeyHolder::new();
        assert!(matches!(
            mint_pairing_material(&keys, "ACRN-1"),
            Err(CommandError::Locked)
        ));
    }

    #[tokio::test]
    async fn a_created_pairing_is_listed_and_returns_its_bearer_once() {
        let (engine, account) = fixture().await;
        let keys = KeyHolder::new();
        keys.adopt(zeroize::Zeroizing::new([1u8; 32]));

        let created = create_pairing(&engine, &keys, &account, "a local agent", None)
            .await
            .unwrap();
        assert!(created.bearer_token.contains('.'), "bearer is id.secret");
        assert_eq!(created.pairing.label, "a local agent");

        let listed = list_pairings(&engine, &account).await.unwrap();
        assert_eq!(listed.len(), 1);
        // Only the hash is kept, so the bearer cannot be read back out.
        assert!(!format!("{listed:?}").contains(&created.bearer_token));
    }
}
