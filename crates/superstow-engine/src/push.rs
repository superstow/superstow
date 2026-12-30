//! Web Push subscriptions: one per signed-in session, saved from Settings on
//! that device, and what the server's push dispatcher reads to send.
//!
//! Every subscription is checked before it is stored: the server will POST
//! to its endpoint, so it must be a known push service (see
//! `superstow_crypto::webpush`).

use superstow_crypto::webpush;
use superstow_db::push_subscriptions::{self, NewSubscription, PushSubscriptionRow};

use crate::{now_iso, Engine, EngineError, EngineResult};

/// The most devices one account can have notifications on.
pub const MAX_PUSH_SUBSCRIPTIONS: i64 = 20;

/// Failed sends in a row after which a subscription is dropped.
pub const MAX_PUSH_FAILURES: i64 = 5;

/// A browser's subscription, as `pushManager.subscribe` gives it, and the two
/// switches.
#[derive(Debug, Clone)]
pub struct PushSubscriptionInput {
    pub endpoint: String,
    pub p256dh: String,
    pub auth: String,
    /// Notify when an agent's proposal waits for review; `None` keeps the
    /// device's choice (see `push_subscriptions::save`).
    pub waiting: Option<bool>,
    /// Notify when an agent's write lands without review; `None` as above.
    pub landed: Option<bool>,
}

impl Engine {
    /// Save this session's subscription and switches, replacing any it had.
    /// The endpoint moves here from any other session that held it.
    pub async fn save_push_subscription(
        &self,
        account_id: &str,
        session_id: &str,
        input: PushSubscriptionInput,
    ) -> EngineResult<PushSubscriptionRow> {
        // Stored as parsed, so every spelling of one browser's address is one
        // device: the one-device-one-account rule compares on it.
        let endpoint = webpush::check_endpoint(&input.endpoint)
            .map_err(|e| EngineError::invalid_input(e.to_string()))?
            .to_string();
        if !webpush::is_subscription_key(&input.p256dh) {
            return Err(EngineError::invalid_input(
                "keys.p256dh must be an uncompressed P-256 point, base64url",
            ));
        }
        if !webpush::is_subscription_auth(&input.auth) {
            return Err(EngineError::invalid_input(
                "keys.auth must be 16 bytes, base64url",
            ));
        }
        let saved = push_subscriptions::save(
            &self.db,
            &NewSubscription {
                session_id,
                account_id,
                endpoint: &endpoint,
                p256dh: &input.p256dh,
                auth: &input.auth,
                waiting: input.waiting,
                landed: input.landed,
                created_at: &now_iso(),
            },
            MAX_PUSH_SUBSCRIPTIONS,
        )
        .await?;
        if !saved {
            return Err(EngineError::quota_exceeded(format!(
                "notifications are on for {MAX_PUSH_SUBSCRIPTIONS} devices already; \
                 turn them off on one first"
            )));
        }
        push_subscriptions::get_for_session(&self.db, session_id)
            .await?
            .ok_or_else(|| EngineError::not_found("the subscription was not saved"))
    }

    /// This session's subscription, if it has one.
    pub async fn push_subscription(
        &self,
        session_id: &str,
    ) -> EngineResult<Option<PushSubscriptionRow>> {
        Ok(push_subscriptions::get_for_session(&self.db, session_id).await?)
    }

    /// Remove this session's subscription. Returns whether it had one.
    pub async fn delete_push_subscription(&self, session_id: &str) -> EngineResult<bool> {
        Ok(push_subscriptions::delete_for_session(&self.db, session_id).await?)
    }

    /// The account's subscriptions: the devices a notification goes to.
    pub async fn push_subscriptions(
        &self,
        account_id: &str,
    ) -> EngineResult<Vec<PushSubscriptionRow>> {
        Ok(push_subscriptions::list_for_account(&self.db, account_id).await?)
    }

    /// Whether the account's one notification about bridge `version` is still
    /// to be used.
    pub async fn bridge_update_untold(
        &self,
        account_id: &str,
        version: &str,
    ) -> EngineResult<bool> {
        Ok(push_subscriptions::bridge_update_untold(&self.db, account_id, version).await?)
    }

    /// Use up that notification. True for the one call that is to send it.
    pub async fn claim_bridge_update(&self, account_id: &str, version: &str) -> EngineResult<bool> {
        Ok(push_subscriptions::claim_bridge_update(&self.db, account_id, version).await?)
    }

    /// A push reached the subscription's push service.
    pub async fn record_push_sent(&self, session_id: &str, endpoint: &str) -> EngineResult<()> {
        Ok(push_subscriptions::record_sent(&self.db, session_id, endpoint, &now_iso()).await?)
    }

    /// A push to the subscription failed. Returns whether that was one failure
    /// too many and the subscription is gone.
    pub async fn record_push_failure(
        &self,
        session_id: &str,
        endpoint: &str,
    ) -> EngineResult<bool> {
        Ok(
            push_subscriptions::record_failure(&self.db, session_id, endpoint, MAX_PUSH_FAILURES)
                .await?,
        )
    }

    /// The push service says the subscription no longer exists.
    pub async fn remove_gone_push_subscription(
        &self,
        session_id: &str,
        endpoint: &str,
    ) -> EngineResult<()> {
        Ok(push_subscriptions::delete_gone(&self.db, session_id, endpoint).await?)
    }

    /// How many of the account's proposals from this bridge wait for review.
    pub async fn pending_from_bridge(
        &self,
        account_id: &str,
        bridge_id: &str,
    ) -> EngineResult<i64> {
        Ok(
            superstow_db::proposals::count_pending_for_pairing(&self.db, account_id, bridge_id)
                .await?,
        )
    }

    /// A bridge's name, as the person approved or renamed it, if it is the
    /// account's.
    pub async fn bridge_label(
        &self,
        account_id: &str,
        bridge_id: &str,
    ) -> EngineResult<Option<String>> {
        Ok(superstow_db::bridges::get_bridge(&self.db, bridge_id)
            .await?
            .filter(|b| b.account_id == account_id)
            .map(|b| b.label))
    }
}
