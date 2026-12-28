//! The account's wrapped content key.
//!
//! The engine stores wraps and never opens them: unwrapping needs the KEK, and
//! the KEK is derived from a secret the engine deliberately never sees. This is
//! the same shape as everything else here — the engine is ciphertext-shaped, and
//! the adapter holding the key does the crypto.

use superstow_crypto::{stored_passphrase_hash, verify_passphrase_hash};
use superstow_db::key_wraps::{self, KeyWrapRow, WrapMethod};
use superstow_db::{accounts, auth_failures, sessions, AccountStatus, DbError};
use time::OffsetDateTime;

use crate::auth::{validate_client_hash, validate_kdf_params, LOGIN_FAILED_MESSAGE};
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

    /// Refuse a note write from an account with no key wrap: this is what
    /// turns an unfinished signup into a clear error instead of silent loss.
    pub async fn require_key_wrap(&self, account_id: &str) -> EngineResult<()> {
        if self.account_has_key_wrap(account_id).await? {
            Ok(())
        } else {
            Err(EngineError::NoKeyWrap)
        }
    }

    /// Change the passphrase, in one transaction:
    ///
    /// 1. verify the current passphrase hash (a failure counts against the
    ///    same budget as a failed login);
    /// 2. replace the stored login hash and its KDF parameters;
    /// 3. replace the passphrase door with the new wrap;
    /// 4. revoke every session except `keep_session_id`, and forget every
    ///    known device except `device`, the cookie the request carried.
    ///
    /// Note ciphertext is untouched: the content key does not change, only the
    /// wrap around it. Returns how many other sessions were revoked.
    pub async fn change_passphrase(
        &self,
        account_id: &str,
        keep_session_id: &str,
        device: Option<&str>,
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

        // Spend the guess before the write lock is taken and before comparing,
        // from this session's budget so outsiders cannot exhaust it.
        let attempt = self
            .reserve_auth_attempt(account_id, Some(keep_session_id), now_dt)
            .await?;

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
            // The reserved attempt stays as the failure.
            return Err(EngineError::not_authenticated(LOGIN_FAILED_MESSAGE));
        }
        auth_failures::delete(&mut *tx, attempt).await?;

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
        // A device's own guess budget was earned with the old passphrase; the
        // device making the change has just proved the new one.
        let keep = crate::auth::presented_device_hash(account_id, device);
        superstow_db::devices::forget_account(&mut *tx, account_id, keep.as_deref()).await?;
        tx.commit().await.map_err(DbError::from)?;
        if revoked > 0 {
            self.sink.sessions_ended(account_id);
        }
        Ok(revoked)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::input::{KdfParams, SignupInput};
    use superstow_db::pool::test_pool;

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
        let kept = key_wraps::get(&engine.db, &account, WrapMethod::Passphrase)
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
        let (account, first, _) = engine.signup(signup_input(), None).await.unwrap();
        let account = account.account_id;
        engine
            .create_first_passphrase_wrap(&account, wrap_input(WRAP_A))
            .await
            .unwrap();
        // A second device.
        let current = "1".repeat(64);
        let (_, other, _) = engine
            .login(
                crate::input::LoginInput {
                    account_id: account.clone(),
                    passphrase_hash: current.clone(),
                    remember: true,
                },
                None,
                None,
                None,
            )
            .await
            .unwrap();
        let this = engine.remember_device(&account, None).await.unwrap();
        engine.remember_device(&account, None).await.unwrap();
        let devices = || async {
            let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM known_devices")
                .fetch_one(&engine.db)
                .await
                .unwrap();
            n
        };
        assert_eq!(devices().await, 2);

        let revoked = engine
            .change_passphrase(
                &account,
                &first.session_id,
                this.as_deref(),
                change_input(&current),
            )
            .await
            .unwrap();
        assert_eq!(revoked, 1);
        // A device's own guess budget was earned with the old passphrase; the
        // device that made the change keeps its own.
        assert_eq!(devices().await, 1);
        let this_hash = crate::auth::presented_device_hash(&account, this.as_deref()).unwrap();
        assert!(
            superstow_db::devices::is_known(&engine.db, &this_hash, &account)
                .await
                .unwrap()
        );

        let sessions = engine.list_sessions(&account).await.unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].session_id, first.session_id);
        assert_ne!(sessions[0].session_id, other.session_id);

        let door = key_wraps::get(&engine.db, &account, WrapMethod::Passphrase)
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
        assert!(engine
            .login(login(&current), None, None, None)
            .await
            .is_err());
        assert!(engine
            .login(login(NEW_HASH), None, None, None)
            .await
            .is_ok());
    }

    #[tokio::test]
    async fn a_wrong_current_passphrase_changes_nothing_and_counts_as_a_failure() {
        let engine = Engine::without_sink(test_pool().await);
        let (account, first, _) = engine.signup(signup_input(), None).await.unwrap();
        let account = account.account_id;
        engine
            .create_first_passphrase_wrap(&account, wrap_input(WRAP_A))
            .await
            .unwrap();

        let wrong = "9".repeat(64);
        let err = engine
            .change_passphrase(&account, &first.session_id, None, change_input(&wrong))
            .await
            .unwrap_err();
        assert!(matches!(err, EngineError::NotAuthenticated(_)));

        let door = key_wraps::get(&engine.db, &account, WrapMethod::Passphrase)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(door.wrapped_key, WRAP_A);
        assert_eq!(
            superstow_db::auth_failures::count_recent_for_account(
                &engine.db,
                &account,
                "1970-01-01T00:00:00Z"
            )
            .await
            .unwrap(),
            1
        );
    }

    /// Outsiders keeping the account locked must not stop the signed-in owner
    /// changing the passphrase: the session's guesses have their own budget.
    #[tokio::test]
    async fn a_signed_in_owner_can_change_the_passphrase_while_the_account_is_locked() {
        let engine = Engine::without_sink(test_pool().await);
        let (account, first, _) = engine.signup(signup_input(), None).await.unwrap();
        let account = account.account_id;
        engine
            .create_first_passphrase_wrap(&account, wrap_input(WRAP_A))
            .await
            .unwrap();
        let wrong = crate::input::LoginInput {
            account_id: account.clone(),
            passphrase_hash: "9".repeat(64),
            remember: true,
        };
        for _ in 0..6 {
            let _ = engine.login(wrong.clone(), None, None, None).await;
        }

        engine
            .change_passphrase(
                &account,
                &first.session_id,
                None,
                change_input(&"1".repeat(64)),
            )
            .await
            .expect("the owner's session changes the passphrase");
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
        use superstow_crypto::{ad_for_key_wrap, decrypt_envelope, encrypt_envelope};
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
