//! The account's wrapped content key.
//!
//! The engine stores wraps and never opens them: unwrapping needs the KEK, and
//! the KEK is derived from a secret the engine deliberately never sees. This is
//! the same shape as everything else here — the engine is ciphertext-shaped, and
//! the adapter holding the key does the crypto.

use remstow_core::{stored_passphrase_hash, verify_passphrase_hash};
use remstow_db::key_wraps::{self, KeyWrapRow, WrapMethod};
use remstow_db::{accounts, sessions, AccountStatus, DbError};
use time::OffsetDateTime;

use crate::auth::{validate_client_hash, validate_kdf_params};
use crate::error::{EngineError, EngineResult};
use crate::input::{ChangePassphraseInput, KeyWrapInput};
use crate::{now_iso, Engine};

/// A wrapped 32 byte key is a ~100 character base64 envelope. The ceiling only
/// stops a client storing something absurd in a row every unlock reads.
const MAX_WRAPPED_KEY_LEN: usize = 512;

/// The shape check the engine can make on a blob it cannot open: non-empty,
/// bounded, standard base64.
fn validate_wrapped_key(wrapped_key: &str) -> EngineResult<()> {
    if wrapped_key.is_empty()
        || wrapped_key.len() > MAX_WRAPPED_KEY_LEN
        || !wrapped_key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '/' || c == '=')
    {
        return Err(EngineError::invalid_input(
            "wrapped_key must be a base64 envelope",
        ));
    }
    Ok(())
}

impl Engine {
    /// Store or replace one door onto the vault.
    pub async fn upsert_key_wrap(
        &self,
        account_id: &str,
        method: WrapMethod,
        wrapped_key: &str,
        kdf_params_json: &str,
    ) -> EngineResult<()> {
        if wrapped_key.trim().is_empty() {
            return Err(EngineError::invalid_input("a wrapped key cannot be empty"));
        }
        let now = now_iso();
        key_wraps::upsert(
            &self.db,
            &KeyWrapRow {
                account_id: account_id.to_string(),
                method,
                wrapped_key: wrapped_key.to_string(),
                kdf_params: kdf_params_json.to_string(),
                created_at: now.clone(),
                updated_at: now,
            },
        )
        .await?;
        Ok(())
    }

    /// One door, or `None` when the vault has no such door.
    pub async fn get_key_wrap(
        &self,
        account_id: &str,
        method: WrapMethod,
    ) -> EngineResult<Option<KeyWrapRow>> {
        Ok(key_wraps::get(&self.db, account_id, method).await?)
    }

    /// Every door onto this vault.
    pub async fn list_key_wraps(&self, account_id: &str) -> EngineResult<Vec<KeyWrapRow>> {
        Ok(key_wraps::list_for_account(&self.db, account_id).await?)
    }

    /// Create the passphrase door on an account that has **no doors at all**.
    ///
    /// This is how a web account gets its first door, right after signup (or at
    /// the next sign-in, when that upload failed). It is refused once any door
    /// exists: a session alone must never be able to replace a door, or a
    /// stolen session could swap in a passphrase the thief chose and wait for
    /// the next note write. Replacing the passphrase door goes through
    /// [`Engine::change_passphrase`], which proves the current passphrase.
    pub async fn create_first_passphrase_wrap(
        &self,
        account_id: &str,
        input: KeyWrapInput,
    ) -> EngineResult<()> {
        validate_wrapped_key(&input.wrapped_key)?;
        validate_kdf_params(&input.kdf_params)?;
        let now = now_iso();
        let inserted = key_wraps::insert_if_account_has_none(
            &self.db,
            &KeyWrapRow {
                account_id: account_id.to_string(),
                method: WrapMethod::Passphrase,
                wrapped_key: input.wrapped_key,
                kdf_params: serde_json::to_string(&input.kdf_params)?,
                created_at: now.clone(),
                updated_at: now,
            },
        )
        .await?;
        if !inserted {
            return Err(EngineError::conflict(
                "this account already has a way in; change the passphrase instead",
                serde_json::Value::Null,
            ));
        }
        Ok(())
    }

    /// Whether the account has any door. Note writes are refused without one:
    /// a note sealed under a key nothing can reach is lost the moment the tab
    /// closes.
    pub async fn account_has_key_wrap(&self, account_id: &str) -> EngineResult<bool> {
        Ok(key_wraps::account_has_any(&self.db, account_id).await?)
    }

    /// Change the passphrase, in one transaction:
    ///
    /// 1. verify the current passphrase hash (a failure counts against the
    ///    same budget as a failed login);
    /// 2. replace the stored login hash and its KDF parameters;
    /// 3. replace the passphrase door with the new wrap;
    /// 4. revoke every session except `keep_session_id`.
    ///
    /// Note ciphertext is untouched: the content key does not change, only the
    /// wrap around it. Returns how many other sessions were revoked.
    pub async fn change_passphrase(
        &self,
        account_id: &str,
        keep_session_id: &str,
        input: ChangePassphraseInput,
    ) -> EngineResult<u64> {
        // Shape checks first, so a malformed request costs no failure budget
        // and touches nothing.
        validate_client_hash(&input.current_passphrase_hash)?;
        validate_client_hash(&input.new_passphrase_hash)?;
        validate_kdf_params(&input.new_kdf_params)?;
        validate_wrapped_key(&input.new_wrapped_key)?;
        let kdf_json = serde_json::to_string(&input.new_kdf_params)?;
        let now_dt = OffsetDateTime::now_utc();
        let now = now_iso();

        let mut tx = self.begin().await?;
        let account = accounts::get_by_id(&mut *tx, account_id)
            .await?
            .ok_or_else(|| EngineError::not_found("account not found"))?;
        if account.status == AccountStatus::Closed {
            return Err(EngineError::account_closed("account is closed"));
        }
        if !verify_passphrase_hash(
            &stored_passphrase_hash(&input.current_passphrase_hash),
            &account.passphrase_hash,
        ) {
            // Release the write lock before recording the failure on the pool.
            tx.rollback().await.map_err(DbError::from)?;
            return Err(self.record_auth_failure(account_id, now_dt).await?);
        }

        accounts::set_passphrase(
            &mut *tx,
            account_id,
            &stored_passphrase_hash(&input.new_passphrase_hash),
            &kdf_json,
        )
        .await?;
        key_wraps::upsert(
            &mut *tx,
            &KeyWrapRow {
                account_id: account_id.to_string(),
                method: WrapMethod::Passphrase,
                wrapped_key: input.new_wrapped_key,
                kdf_params: kdf_json,
                created_at: now.clone(),
                updated_at: now,
            },
        )
        .await?;
        let revoked = sessions::delete_all_except(&mut *tx, account_id, keep_session_id).await?;
        tx.commit().await.map_err(DbError::from)?;
        Ok(revoked)
    }

    /// Remove a door.
    ///
    /// Refuses to remove the last one. A vault with no wraps holds a content key
    /// nothing can reach, which is indistinguishable from having deleted every
    /// note in it — so this is a correctness rule, not a convenience.
    pub async fn delete_key_wrap(
        &self,
        account_id: &str,
        method: WrapMethod,
    ) -> EngineResult<bool> {
        let doors = key_wraps::list_for_account(&self.db, account_id).await?;
        if doors.len() <= 1 && doors.iter().any(|d| d.method == method) {
            return Err(EngineError::invalid_input(
                "this is the only way into the vault; add another before removing it",
            ));
        }
        Ok(key_wraps::delete(&self.db, account_id, method).await?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::input::{KdfParams, SignupInput};
    use remstow_db::pool::test_pool;

    fn signup_input() -> SignupInput {
        SignupInput {
            passphrase_hash: "1".repeat(64),
            kdf_params: KdfParams {
                algorithm: "argon2id".into(),
                v: 19,
                t: 2,
                m: 19_456,
                p: 1,
                salt: "AAAAAAAAAAAAAAAAAAAAAA==".into(),
            },
        }
    }

    async fn fixture() -> (Engine, String) {
        let engine = Engine::without_sink(test_pool().await);
        let account = engine
            .signup(signup_input(), None)
            .await
            .expect("signup")
            .0
            .account_id;
        (engine, account)
    }

    #[tokio::test]
    async fn a_wrap_round_trips_through_the_engine() {
        let (engine, account) = fixture().await;
        engine
            .upsert_key_wrap(&account, WrapMethod::Passphrase, "envelope", "{}")
            .await
            .unwrap();

        let got = engine
            .get_key_wrap(&account, WrapMethod::Passphrase)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(got.wrapped_key, "envelope");
    }

    #[tokio::test]
    async fn an_empty_wrap_is_refused() {
        let (engine, account) = fixture().await;
        assert!(engine
            .upsert_key_wrap(&account, WrapMethod::Passphrase, "   ", "{}")
            .await
            .is_err());
    }

    /// The rule that protects a vault from being sealed shut: you may remove a
    /// door, but never the last one.
    #[tokio::test]
    async fn the_last_door_cannot_be_removed() {
        let (engine, account) = fixture().await;
        engine
            .upsert_key_wrap(&account, WrapMethod::Keyring, "only-door", "{}")
            .await
            .unwrap();

        assert!(
            engine
                .delete_key_wrap(&account, WrapMethod::Keyring)
                .await
                .is_err(),
            "removing the only door would make the vault unopenable"
        );

        // With a second door present, the first may go.
        engine
            .upsert_key_wrap(&account, WrapMethod::Passphrase, "second-door", "{}")
            .await
            .unwrap();
        assert!(engine
            .delete_key_wrap(&account, WrapMethod::Keyring)
            .await
            .unwrap());
        assert_eq!(engine.list_key_wraps(&account).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn wraps_do_not_leak_across_accounts() {
        let (engine, account) = fixture().await;
        let other = engine
            .signup(signup_input(), None)
            .await
            .expect("signup")
            .0
            .account_id;
        engine
            .upsert_key_wrap(&account, WrapMethod::Passphrase, "mine", "{}")
            .await
            .unwrap();

        assert!(engine
            .get_key_wrap(&other, WrapMethod::Passphrase)
            .await
            .unwrap()
            .is_none());
    }

    /* ── first door and change passphrase ── */

    const WRAP_A: &str = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyAhIiMkJSYnKCkqKywtLi8wMTIzNDU2Nzg5Ojs8PT4/QEFCQ0RFRkdISQ==";
    const WRAP_B: &str = "ZGlmZmVyZW50IHdyYXAgZGlmZmVyZW50IHdyYXAgZGlmZmVyZW50IHdyYXAgZGlmZmVyZW50IHdyYXAgZGlmZmVyZW50IHdyYXA=";
    const NEW_HASH: &str = "2222222222222222222222222222222222222222222222222222222222222222";

    fn wrap_input(wrapped: &str) -> KeyWrapInput {
        KeyWrapInput {
            wrapped_key: wrapped.into(),
            kdf_params: signup_input().kdf_params,
        }
    }

    fn change_input(current: &str) -> ChangePassphraseInput {
        let mut kdf = signup_input().kdf_params;
        kdf.salt = "BBBBBBBBBBBBBBBBBBBBBB==".into();
        ChangePassphraseInput {
            current_passphrase_hash: current.into(),
            new_passphrase_hash: NEW_HASH.into(),
            new_kdf_params: kdf,
            new_wrapped_key: WRAP_B.into(),
        }
    }

    #[tokio::test]
    async fn the_first_door_is_created_once_and_never_replaced_by_a_session() {
        let (engine, account) = fixture().await;
        assert!(!engine.account_has_key_wrap(&account).await.unwrap());

        engine
            .create_first_passphrase_wrap(&account, wrap_input(WRAP_A))
            .await
            .unwrap();
        assert!(engine.account_has_key_wrap(&account).await.unwrap());

        let err = engine
            .create_first_passphrase_wrap(&account, wrap_input(WRAP_B))
            .await
            .unwrap_err();
        assert!(matches!(err, EngineError::Conflict { .. }));
        let kept = engine
            .get_key_wrap(&account, WrapMethod::Passphrase)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(kept.wrapped_key, WRAP_A, "the existing door is untouched");
    }

    #[tokio::test]
    async fn a_first_door_under_weak_kdf_params_is_refused() {
        let (engine, account) = fixture().await;
        let mut input = wrap_input(WRAP_A);
        input.kdf_params.t = 1;
        assert!(engine
            .create_first_passphrase_wrap(&account, input)
            .await
            .is_err());
        let mut input = wrap_input(WRAP_A);
        input.kdf_params.m = 8;
        assert!(engine
            .create_first_passphrase_wrap(&account, input)
            .await
            .is_err());
        assert!(!engine.account_has_key_wrap(&account).await.unwrap());
    }

    #[tokio::test]
    async fn a_malformed_wrap_is_refused() {
        let (engine, account) = fixture().await;
        for bad in ["", "not base64!", &"A".repeat(MAX_WRAPPED_KEY_LEN + 1)] {
            assert!(engine
                .create_first_passphrase_wrap(&account, wrap_input(bad))
                .await
                .is_err());
        }
    }

    #[tokio::test]
    async fn changing_the_passphrase_replaces_hash_params_and_door_and_signs_out_others() {
        let engine = Engine::without_sink(test_pool().await);
        let (account, first) = engine.signup(signup_input(), None).await.unwrap();
        let account = account.account_id;
        engine
            .create_first_passphrase_wrap(&account, wrap_input(WRAP_A))
            .await
            .unwrap();
        // A second device.
        let current = "1".repeat(64);
        let (_, other) = engine
            .login(
                crate::input::LoginInput {
                    account_id: account.clone(),
                    passphrase_hash: current.clone(),
                    remember: true,
                },
                None,
            )
            .await
            .unwrap();

        let revoked = engine
            .change_passphrase(&account, &first.session_id, change_input(&current))
            .await
            .unwrap();
        assert_eq!(revoked, 1);

        let sessions = engine.list_sessions(&account).await.unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].session_id, first.session_id);
        assert_ne!(sessions[0].session_id, other.session_id);

        let door = engine
            .get_key_wrap(&account, WrapMethod::Passphrase)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(door.wrapped_key, WRAP_B);
        assert!(door.kdf_params.contains("BBBBBBBBBBBBBBBBBBBBBB=="));
        let params = engine.login_params(&account).await.unwrap();
        assert_eq!(params.salt, "BBBBBBBBBBBBBBBBBBBBBB==");

        // Old passphrase refused, new one accepted.
        let login = |hash: &str| crate::input::LoginInput {
            account_id: account.clone(),
            passphrase_hash: hash.into(),
            remember: true,
        };
        assert!(engine.login(login(&current), None).await.is_err());
        assert!(engine.login(login(NEW_HASH), None).await.is_ok());
    }

    #[tokio::test]
    async fn a_wrong_current_passphrase_changes_nothing_and_counts_as_a_failure() {
        let engine = Engine::without_sink(test_pool().await);
        let (account, first) = engine.signup(signup_input(), None).await.unwrap();
        let account = account.account_id;
        engine
            .create_first_passphrase_wrap(&account, wrap_input(WRAP_A))
            .await
            .unwrap();

        let wrong = "9".repeat(64);
        let err = engine
            .change_passphrase(&account, &first.session_id, change_input(&wrong))
            .await
            .unwrap_err();
        assert!(matches!(err, EngineError::NotAuthenticated(_)));

        let door = engine
            .get_key_wrap(&account, WrapMethod::Passphrase)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(door.wrapped_key, WRAP_A);
        assert_eq!(
            remstow_db::auth_failures::count_recent_for_account(
                &engine.db,
                &account,
                "1970-01-01T00:00:00Z"
            )
            .await
            .unwrap(),
            1
        );
    }

    /* ── parity with the web client ── */

    fn unhex(s: &str) -> Vec<u8> {
        (0..s.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
            .collect()
    }

    /// The browser and Rust seal wraps byte-compatibly: each opens the other's,
    /// and neither opens under another account's AD. The browser half of this
    /// test reads the same file.
    #[test]
    fn wrap_parity_vectors_open_in_rust() {
        use remstow_core::{ad_for_key_wrap, decrypt_envelope, encrypt_envelope};
        let v: serde_json::Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../fixtures/key-wrap-vectors.json"
        )))
        .unwrap();
        let account = v["account_id"].as_str().unwrap();
        let other = v["other_account_id"].as_str().unwrap();
        let kek: [u8; 32] = unhex(v["kek_hex"].as_str().unwrap()).try_into().unwrap();
        let content = unhex(v["content_key_hex"].as_str().unwrap());

        assert_eq!(
            ad_for_key_wrap(account),
            unhex(v["ad_hex"].as_str().unwrap())
        );
        for sealed in ["rust_sealed", "ts_sealed"] {
            let wrap = v[sealed].as_str().unwrap();
            assert_eq!(
                decrypt_envelope(wrap, &kek, &ad_for_key_wrap(account)).unwrap(),
                content,
                "{sealed} opens"
            );
            assert!(
                decrypt_envelope(wrap, &kek, &ad_for_key_wrap(other)).is_err(),
                "{sealed} does not open as another account"
            );
        }
        // And a fresh Rust wrap round-trips.
        let fresh = encrypt_envelope(&content, &kek, &ad_for_key_wrap(account)).unwrap();
        assert_eq!(
            decrypt_envelope(&fresh, &kek, &ad_for_key_wrap(account)).unwrap(),
            content
        );
    }
}
