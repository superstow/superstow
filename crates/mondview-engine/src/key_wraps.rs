//! The account's wrapped content key.
//!
//! The engine stores wraps and never opens them: unwrapping needs the KEK, and
//! the KEK is derived from a secret the engine deliberately never sees. This is
//! the same shape as everything else here — the engine is ciphertext-shaped, and
//! the adapter holding the key does the crypto.

use mondview_db::key_wraps::{self, KeyWrapRow, WrapMethod};

use crate::error::{EngineError, EngineResult};
use crate::{now_iso, Engine};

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
    use mondview_db::pool::test_pool;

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
}
