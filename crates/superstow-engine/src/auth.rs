//! Auth domain logic — signup validation, the constant-time passphrase compare,
//! per-account brute-force counting, the vague-error policy, session-duration
//! policy, and account/session minting. Relocated **verbatim** from the HTTP
//! handler; the security-critical ordering (unconditional constant-time compare,
//! identical failure-path DB work for wrong-account vs wrong-passphrase, the
//! hash-shape gate before the DB lookup) is preserved deliberately.
//!
//! The server never runs Argon2id. It stores a SHA-256 of the client's hex
//! hash (`stored_passphrase_hash`) and compares against that, so the stored
//! value is not itself a working login.
//! Per-IP rate limiting and `Set-Cookie` stay in the transport adapter — they
//! need the socket address; only the account-level rules live here.

use superstow_crypto::{
    new_account_id, new_session_id, session_id_for, stored_passphrase_hash, verify_passphrase_hash,
};
use superstow_db::{
    accounts::{self, AccountRow},
    auth_failures, devices, server_secrets,
    sessions::{self, SessionRow},
    AccountStatus, DbError,
};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

use crate::error::{EngineError, EngineResult};
use crate::input::{KdfParams, LoginInput, SignupInput};
use crate::Engine;

/// Length of a hex-encoded Argon2id output (32 bytes → 64 hex chars).
const PASSPHRASE_HASH_LENGTH: usize = 64;

/// Fixed-length placeholder for the constant-time compare against a missing
/// account, so response timing doesn't reveal whether the account exists. Any
/// string of the same length works — a real hash never equals this by accident.
const DUMMY_HASH: &str = "0000000000000000000000000000000000000000000000000000000000000000";

/// The uniform failure message for login. Deliberately identical for a wrong
/// account and a wrong passphrase so it can't distinguish the two.
pub(crate) const LOGIN_FAILED_MESSAGE: &str = "Account number or passphrase didn't match.";

// OWASP lower bounds for Argon2id (the client's own floor, t=2); upper bounds
// stop a malicious/buggy client from setting parameters that would lock the
// account forever.
const MIN_ARGON2_T: u32 = 2;
const MAX_ARGON2_T: u32 = 32;
const MIN_ARGON2_M_KIB: u32 = 19_456;
const MAX_ARGON2_M_KIB: u32 = 1_048_576; // 1 GiB
const MIN_ARGON2_P: u32 = 1;
const MAX_ARGON2_P: u32 = 16;
// 16 raw salt bytes → 24 base64 chars padded (the TS client's `btoa` form) or
// 22 unpadded. Accept both, reject anything else.
const MIN_SALT_B64_LEN: usize = 22;
const MAX_SALT_B64_LEN: usize = 24;

/// How long a device cookie lasts from when it was last set, and how long an
/// unused device is kept: the longest a browser keeps a cookie.
pub const DEVICE_LIFETIME_DAYS: i64 = 400;
/// The least time between two renewals of a device cookie, each a database
/// write and a `Set-Cookie`, so a browser that signs in often renews it once a
/// day rather than on every sign-in.
const DEVICE_RENEW_INTERVAL: time::Duration = time::Duration::days(1);
/// The most devices an account remembers; the least recently used go first.
const MAX_DEVICES_PER_ACCOUNT: u32 = 20;
/// What a minted device cookie starts with, before its random secret.
const DEVICE_COOKIE_PREFIX: &str = "dev_";
/// The length of that secret: `random_secret` gives 32 Crockford characters.
const DEVICE_COOKIE_SECRET_LEN: usize = 32;
/// The least time between two writes of a session's `last_seen_at`, so a busy
/// session is not one database write per request.
const SESSION_LAST_SEEN_INTERVAL: time::Duration = time::Duration::minutes(10);

/// The stored form of a device cookie for one account. The account id is
/// hashed in, so one browser signed in to several accounts leaves nothing in
/// the table that links them.
fn device_hash(account_id: &str, cookie: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(account_id.as_bytes());
    hasher.update([0]);
    hasher.update(cookie.as_bytes());
    hex::encode(hasher.finalize())
}

/// The upper-case Crockford base32 alphabet the server's random secrets and
/// account numbers are written in.
const CROCKFORD: &[u8] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/// Whether `cookie` has exactly the form `remember_device` mints: the prefix
/// and a secret of the right length in the right alphabet. Nothing else is
/// looked up, stored or set back, so no bytes a request sent are echoed in a
/// `Set-Cookie`.
fn is_minted_device_cookie(cookie: &str) -> bool {
    cookie
        .strip_prefix(DEVICE_COOKIE_PREFIX)
        .is_some_and(|secret| {
            secret.len() == DEVICE_COOKIE_SECRET_LEN
                && secret.bytes().all(|b| CROCKFORD.contains(&b))
        })
}

/// The stored form, for `account_id`, of the device cookie a request carried,
/// if it is one the server would have set.
pub(crate) fn presented_device_hash(account_id: &str, device: Option<&str>) -> Option<String> {
    device
        .filter(|c| is_minted_device_cookie(c))
        .map(|c| device_hash(account_id, c))
}

/// An account number as `new_account_id` makes it: `ACRN-` and four groups
/// of four upper-case Crockford characters, 24 in all. Checked before any
/// database work, so a malformed id is never looked up or stored.
fn is_account_id(id: &str) -> bool {
    if id.len() != 24 {
        return false;
    }
    let Some(rest) = id.strip_prefix("ACRN-") else {
        return false;
    };
    let groups: Vec<&str> = rest.split('-').collect();
    groups.len() == 4
        && groups
            .iter()
            .all(|g| g.len() == 4 && g.bytes().all(|b| CROCKFORD.contains(&b)))
}

/// The settings `login_params` gives an account number with no account: the
/// cost settings the client signs up with, and a 16 byte salt in the client's
/// padded base64, taken from SHA-256 over the server's secret and the number.
/// Truncating the hash leaves nothing to extend, and nobody without the secret
/// can tell the salt from a random one.
fn stand_in_kdf_params(secret: &str, account_id: &str) -> KdfParams {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(b"superstow login-params stand-in salt\0");
    hasher.update(secret.as_bytes());
    hasher.update([0]);
    hasher.update(account_id.as_bytes());
    KdfParams {
        algorithm: "argon2id".into(),
        v: 19,
        t: MIN_ARGON2_T,
        m: MIN_ARGON2_M_KIB,
        p: MIN_ARGON2_P,
        salt: STANDARD.encode(&hasher.finalize()[..16]),
    }
}

/// Validate signup input: passphrase-hash shape + KDF parameter bounds.
fn validate_signup(input: &SignupInput) -> EngineResult<()> {
    validate_client_hash(&input.passphrase_hash)?;
    validate_kdf_params(&input.kdf_params)
}

/// A client passphrase hash must be a 64 character hex Argon2id output.
pub(crate) fn validate_client_hash(hash: &str) -> EngineResult<()> {
    if hash.len() != PASSPHRASE_HASH_LENGTH || !hash.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(EngineError::passphrase_too_weak(
            "passphrase_hash must be 64 hex characters",
        ));
    }
    Ok(())
}

/// KDF parameters must meet the floor the client signs up with, so a weak
/// login hash or key wrap cannot be stored on the client's behalf.
pub(crate) fn validate_kdf_params(kdf: &KdfParams) -> EngineResult<()> {
    if kdf.algorithm != "argon2id" {
        return Err(EngineError::invalid_input(
            "kdf_params.algorithm must be 'argon2id'",
        ));
    }
    if kdf.v != 19 {
        return Err(EngineError::invalid_input("kdf_params.v must be 19"));
    }
    if !(MIN_ARGON2_T..=MAX_ARGON2_T).contains(&kdf.t) {
        return Err(EngineError::invalid_input("kdf_params.t out of range"));
    }
    if !(MIN_ARGON2_M_KIB..=MAX_ARGON2_M_KIB).contains(&kdf.m) {
        return Err(EngineError::invalid_input("kdf_params.m out of range"));
    }
    if !(MIN_ARGON2_P..=MAX_ARGON2_P).contains(&kdf.p) {
        return Err(EngineError::invalid_input("kdf_params.p out of range"));
    }
    if !(MIN_SALT_B64_LEN..=MAX_SALT_B64_LEN).contains(&kdf.salt.len())
        || !kdf
            .salt
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '/' || c == '=')
    {
        return Err(EngineError::invalid_input(
            "kdf_params.salt must be valid base64",
        ));
    }
    Ok(())
}

impl Engine {
    /// Create an account plus its first session. Returns the persisted rows and
    /// the session's bearer token, which exists only in this return value: the
    /// row holds its hash. An error means neither row was kept.
    pub async fn signup(
        &self,
        input: SignupInput,
        user_agent: Option<String>,
    ) -> EngineResult<(AccountRow, SessionRow, String)> {
        validate_signup(&input)?;

        let account_id = new_account_id();
        let bearer = new_session_id();
        let now_dt = OffsetDateTime::now_utc();
        let now = crate::iso(now_dt);

        let kdf_json = serde_json::to_string(&input.kdf_params)?;
        let account_row = AccountRow {
            account_id: account_id.clone(),
            passphrase_hash: stored_passphrase_hash(&input.passphrase_hash),
            kdf_params: kdf_json,
            status: AccountStatus::Active,
            paid_through_at: None,
            last_login_at: Some(now.clone()),
            created_at: now.clone(),
        };

        let expires_at = Some(crate::iso(
            now_dt + time::Duration::days(self.auth.session_duration_days),
        ));
        let session_row = SessionRow {
            session_id: session_id_for(&bearer),
            account_id,
            created_at: now.clone(),
            last_seen_at: now,
            user_agent,
            expires_at,
        };
        let mut tx = self.begin().await?;
        accounts::insert(&mut *tx, &account_row).await?;
        sessions::insert(&mut *tx, &session_row).await?;
        tx.commit().await.map_err(DbError::from)?;

        Ok((account_row, session_row, bearer))
    }

    /// Return the KDF params for an account so the client can derive the same key
    /// before authenticating. A well-formed account number with no account gets
    /// settings that look like a real account's (the client's own cost settings
    /// and a salt derived from a server secret and the number), the same on
    /// every request, so this can't be used to probe which account numbers
    /// exist. Both paths read the secret and the account, so they do the same
    /// work. A closed account answers with its own settings, like an open one.
    /// Only a malformed number is `NotFound`: that reveals nothing. A corrupt
    /// stored value surfaces as a `Json` error (redacted to 500).
    pub async fn login_params(&self, account_id: &str) -> EngineResult<KdfParams> {
        if !is_account_id(account_id) {
            return Err(EngineError::not_found("no such account"));
        }
        let secret = server_secrets::get(&self.db, server_secrets::LOGIN_PARAMS).await?;
        let stand_in = stand_in_kdf_params(&secret, account_id);
        match accounts::get_by_id(&self.db, account_id).await? {
            Some(row) => Ok(serde_json::from_str(&row.kdf_params)?),
            None => Ok(stand_in),
        }
    }

    /// Authenticate an account and mint a fresh session. Preserves the uniform
    /// failure behaviour: the constant-time compare runs even for a missing
    /// account (against `DUMMY_HASH`), and the same failure-path DB work
    /// (`auth_failures` insert + count) runs for a wrong passphrase and an
    /// unknown account alike, so response timing and side-effects don't reveal
    /// whether the account exists. `remember` selects the session lifetime.
    /// `current_bearer` is the session the request already carries, if any:
    /// when it is live and belongs to the submitted account (an unlock on a
    /// signed-in device), the guess spends that session's budget instead of
    /// the account's. Failing that, `device` is the request's device cookie:
    /// when that device has signed in to the account before, the guess spends
    /// the device's own budget. Like signup, the bearer token is returned
    /// alongside the row that stores only its hash.
    pub async fn login(
        &self,
        input: LoginInput,
        user_agent: Option<String>,
        current_bearer: Option<&str>,
        device: Option<&str>,
    ) -> EngineResult<(AccountRow, SessionRow, String)> {
        let LoginInput {
            account_id,
            passphrase_hash,
            remember,
        } = input;

        // Validate the inbound hash and account-number shapes BEFORE any DB
        // work so a malformed request takes the same answer as a wrong account
        // and writes nothing.
        if passphrase_hash.len() != PASSPHRASE_HASH_LENGTH
            || !passphrase_hash.chars().all(|c| c.is_ascii_hexdigit())
            || !is_account_id(&account_id)
        {
            return Err(EngineError::not_authenticated(LOGIN_FAILED_MESSAGE));
        }

        let now_dt = OffsetDateTime::now_utc();
        let now_string = crate::iso(now_dt);

        // Spend one guess from the account's budget BEFORE comparing, so a
        // locked account gives the same answer to a right and a wrong guess.
        // Keyed on the submitted id, real or not: same path either way.
        // A live session for that same account proves possession, so its
        // guesses spend its own budget and outsiders cannot exhaust it.
        let session = match current_bearer {
            Some(bearer) => sessions::get_live(&self.db, &session_id_for(bearer)).await?,
            None => None,
        };
        // A device that signed in to this account before proves the same, for
        // a guess with no live session: it spends the device's budget.
        let budget = match session.filter(|s| s.account_id == account_id) {
            Some(s) => Some(s.session_id),
            None => self.known_device_budget(&account_id, device).await?,
        };
        let attempt = self
            .reserve_auth_attempt(&account_id, budget.as_deref(), now_dt)
            .await?;

        // Look up the account, then compare in constant time regardless of
        // whether it exists (against DUMMY_HASH when it doesn't).
        let account = accounts::get_by_id(&self.db, &account_id).await?;
        let stored_hash = account
            .as_ref()
            .map(|row| row.passphrase_hash.as_str())
            .unwrap_or(DUMMY_HASH);

        let hash_ok =
            verify_passphrase_hash(&stored_passphrase_hash(&passphrase_hash), stored_hash);

        if !hash_ok || account.is_none() {
            // Identical DB work on every failure path so an attacker can't tell
            // "known account, wrong hash" from "unknown account" by timing. The
            // reserved attempt stays as the failure, counted against the
            // *submitted* account_id (real or not) — a non-existent account has
            // no legitimate user to lock out.
            return Err(EngineError::not_authenticated(LOGIN_FAILED_MESSAGE));
        }
        auth_failures::delete(&self.db, attempt).await?;

        let row = account.expect("checked above");
        if row.status == AccountStatus::Closed {
            return Err(EngineError::account_closed("account is closed"));
        }

        accounts::touch_last_login(&self.db, &row.account_id, &now_string).await?;
        let refreshed_account = AccountRow {
            last_login_at: Some(now_string.clone()),
            ..row.clone()
        };

        let bearer = new_session_id();
        // "Stay signed in" maps to session lifetime; the content key is unaffected.
        let session_days = if remember {
            self.auth.session_duration_days
        } else {
            self.auth.short_session_days
        };
        let expires_at = Some(crate::iso(now_dt + time::Duration::days(session_days)));
        let session_row = SessionRow {
            session_id: session_id_for(&bearer),
            account_id: row.account_id.clone(),
            created_at: now_string.clone(),
            last_seen_at: now_string,
            user_agent,
            expires_at,
        };
        sessions::insert(&self.db, &session_row).await?;

        Ok((refreshed_account, session_row, bearer))
    }

    /// Reserve one passphrase guess against `account_id` (or, with
    /// `session_id`, against that signed-in session's own budget on the
    /// account) before the hash is compared, and return the reserved row's id.
    /// The row stands as a failure unless the caller deletes it after a right
    /// guess. `RateLimited` when the budget is already spent: then nothing is
    /// compared or written.
    /// Shared by login, change-passphrase and delete-account, so a guess costs
    /// the same budget through any of them.
    pub(crate) async fn reserve_auth_attempt(
        &self,
        account_id: &str,
        session_id: Option<&str>,
        now_dt: OffsetDateTime,
    ) -> EngineResult<i64> {
        let now_string = crate::iso(now_dt);
        let window_start = crate::iso(now_dt - self.auth.login_failure_window);
        auth_failures::reserve_attempt(
            &self.db,
            account_id,
            session_id,
            &now_string,
            &window_start,
            i64::from(self.auth.login_failure_threshold),
        )
        .await?
        .ok_or_else(|| EngineError::rate_limited("too many failed logins"))
    }

    /// The guess budget of a device cookie that has signed in to `account_id`
    /// before, or `None` (the account's budget) for any other cookie or none.
    async fn known_device_budget(
        &self,
        account_id: &str,
        device: Option<&str>,
    ) -> EngineResult<Option<String>> {
        let Some(hash) = presented_device_hash(account_id, device) else {
            return Ok(None);
        };
        Ok(devices::is_known(&self.db, &hash, account_id)
            .await?
            .then(|| format!("device:{hash}")))
    }

    /// Whether `device` is a device cookie that has signed in to `account_id`
    /// before.
    pub async fn is_known_device(
        &self,
        account_id: &str,
        device: Option<&str>,
    ) -> EngineResult<bool> {
        Ok(self
            .known_device_budget(account_id, device)
            .await?
            .is_some())
    }

    /// Remember this browser as one that signed in to `account_id`, after a
    /// right passphrase (or a signup). `presented` is the device cookie the
    /// request carried. Returns the cookie to set: a new one when it carried
    /// none in the form the server mints, or the same one again, for its full
    /// lifetime, when this account last recorded it a day or more ago. The
    /// same cookie serves every account signed in from it.
    pub async fn remember_device(
        &self,
        account_id: &str,
        presented: Option<&str>,
    ) -> EngineResult<Option<String>> {
        let cookie = match presented.filter(|c| is_minted_device_cookie(c)) {
            Some(c) => c.to_string(),
            None => format!(
                "{DEVICE_COOKIE_PREFIX}{}",
                superstow_crypto::random_secret()
            ),
        };
        let now = OffsetDateTime::now_utc();
        let mut tx = self.begin().await?;
        let recorded = devices::remember(
            &mut tx,
            &device_hash(account_id, &cookie),
            account_id,
            &crate::iso(now),
            &crate::iso(now - DEVICE_RENEW_INTERVAL),
            MAX_DEVICES_PER_ACCOUNT,
        )
        .await?;
        tx.commit().await.map_err(DbError::from)?;
        Ok(recorded.then_some(cookie))
    }

    /// Maintenance: drop failure rows that have left the lockout window (the
    /// lockout never reads them again), sessions past their expiry, and
    /// devices unused for longer than their cookie lasts.
    /// Returns `(failures, sessions)` removed. Nothing is announced for the
    /// sessions: each had already ended, at its expiry.
    pub async fn sweep_auth_records(&self) -> EngineResult<(u64, u64)> {
        let cutoff = crate::iso(OffsetDateTime::now_utc() - self.auth.login_failure_window);
        // In batches, each its own statement, so a sweep after a flood lets
        // other writes in between rather than holding the lock to the end.
        const BATCH: u32 = 10_000;
        let mut failures = 0;
        loop {
            let gone = auth_failures::prune_batch(&self.db, &cutoff, BATCH).await?;
            failures += gone;
            if gone < u64::from(BATCH) {
                break;
            }
        }
        let sessions = sessions::delete_expired(&self.db).await?;
        let unused = crate::iso_in(-time::Duration::days(DEVICE_LIFETIME_DAYS));
        devices::forget_unused(&self.db, &unused).await?;
        Ok((failures, sessions))
    }

    /* ───────────────────────────── reads ───────────────────────────── */

    /// The account row, or `None` if no such account.
    pub async fn get_account(&self, account_id: &str) -> EngineResult<Option<AccountRow>> {
        Ok(accounts::get_by_id(&self.db, account_id).await?)
    }

    /// Live sessions for the account.
    pub async fn list_sessions(&self, account_id: &str) -> EngineResult<Vec<SessionRow>> {
        Ok(sessions::list_for_account(&self.db, account_id).await?)
    }

    /// Resolve a bearer token to its session.
    ///
    /// The one read with no `account_id` parameter, deliberately: the bearer is
    /// what *establishes* the account, so there is no scope to check against.
    /// Callers must treat the returned `account_id` as the authenticated
    /// identity for everything that follows.
    pub async fn resolve_session(&self, bearer: &str) -> EngineResult<Option<SessionRow>> {
        Ok(sessions::get_live(&self.db, &session_id_for(bearer)).await?)
    }

    /// Whether the session is still there and not past its expiry.
    pub async fn session_is_live(&self, session_id: &str) -> EngineResult<bool> {
        Ok(sessions::get_live(&self.db, session_id).await?.is_some())
    }

    /// Record that `session` was just used, at most once per
    /// `SESSION_LAST_SEEN_INTERVAL`: the stored `last_seen_at` is what is
    /// compared, so nothing is held in memory per session. A stored time that
    /// does not parse, or that is later than now (the clock was set back), is
    /// replaced.
    pub async fn record_session_use(&self, session: &SessionRow) -> EngineResult<()> {
        let now = OffsetDateTime::now_utc();
        let recent = matches!(
            OffsetDateTime::parse(&session.last_seen_at, &Rfc3339),
            Ok(seen) if seen <= now && now - seen < SESSION_LAST_SEEN_INTERVAL
        );
        if recent {
            return Ok(());
        }
        let now = crate::iso(now);
        sessions::touch_last_seen(&self.db, &session.session_id, &session.account_id, &now).await?;
        Ok(())
    }

    /// Revoke one session. Returns `true` if a matching row was removed.
    pub async fn delete_session(&self, account_id: &str, session_id: &str) -> EngineResult<bool> {
        let removed = sessions::delete(&self.db, session_id, account_id).await?;
        if removed {
            self.sink.sessions_ended(account_id);
        }
        Ok(removed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::input::KdfParams;
    use superstow_db::pool::test_pool;

    async fn engine() -> Engine {
        Engine::without_sink(test_pool().await)
    }

    fn login_input(account_id: &str, hash: &str, remember: bool) -> LoginInput {
        LoginInput {
            account_id: account_id.to_string(),
            passphrase_hash: hash.to_string(),
            remember,
        }
    }

    fn signup_input(hash: &str) -> SignupInput {
        SignupInput {
            passphrase_hash: hash.to_string(),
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

    const HASH_A: &str = "1111111111111111111111111111111111111111111111111111111111111111";
    const HASH_B: &str = "2222222222222222222222222222222222222222222222222222222222222222";
    /// Account-number shaped, but no such account.
    const UNKNOWN_ID: &str = "ACRN-0000-0000-0000-0000";

    #[tokio::test]
    async fn signup_then_login_succeeds() {
        let e = engine().await;
        let (acct, sess, bearer) = e.signup(signup_input(HASH_A), None).await.unwrap();
        assert!(acct.account_id.starts_with("ACRN-"));
        assert!(bearer.starts_with("sess_"));
        let (refreshed, login_sess, _) = e
            .login(
                login_input(&acct.account_id, HASH_A, true),
                None,
                None,
                None,
            )
            .await
            .unwrap();
        assert_eq!(refreshed.account_id, acct.account_id);
        assert_ne!(
            login_sess.session_id, sess.session_id,
            "fresh session minted"
        );
    }

    /// Signing up makes both the account and its session, or neither.
    #[tokio::test]
    async fn a_signup_that_fails_at_the_session_leaves_no_account() {
        let e = engine().await;
        sqlx::query(
            "CREATE TRIGGER no_sessions BEFORE INSERT ON sessions \
             BEGIN SELECT RAISE(ABORT, 'refused'); END",
        )
        .execute(&e.db)
        .await
        .unwrap();
        assert!(e.signup(signup_input(HASH_A), None).await.is_err());
        let accounts: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM accounts")
            .fetch_one(&e.db)
            .await
            .unwrap();
        assert_eq!(accounts, 0);
    }

    /// The session table holds the token's hash, not the token: the stored id
    /// does not resolve, the token does, and they differ.
    #[tokio::test]
    async fn a_stored_session_id_is_not_a_bearer() {
        let e = engine().await;
        let (_, sess, bearer) = e.signup(signup_input(HASH_A), None).await.unwrap();
        assert_ne!(sess.session_id, bearer);
        assert_eq!(sess.session_id, session_id_for(&bearer));
        let resolved = e.resolve_session(&bearer).await.unwrap().unwrap();
        assert_eq!(resolved.session_id, sess.session_id);
        assert!(e.resolve_session(&sess.session_id).await.unwrap().is_none());
    }

    /// A copy of the database is not a login: the stored value is a hash of
    /// what the client sends, so sending the stored value fails.
    #[tokio::test]
    async fn the_stored_hash_cannot_be_replayed_at_login() {
        let e = engine().await;
        let (acct, _, _) = e.signup(signup_input(HASH_A), None).await.unwrap();
        let stored = e
            .get_account(&acct.account_id)
            .await
            .unwrap()
            .unwrap()
            .passphrase_hash;
        assert_ne!(stored, HASH_A, "the client hash is never stored verbatim");

        let err = e
            .login(
                login_input(&acct.account_id, &stored, true),
                None,
                None,
                None,
            )
            .await
            .unwrap_err();
        assert!(matches!(err, EngineError::NotAuthenticated(_)));
        assert!(e
            .login(
                login_input(&acct.account_id, HASH_A, true),
                None,
                None,
                None
            )
            .await
            .is_ok());
    }

    #[tokio::test]
    async fn signup_refuses_a_single_pass_kdf() {
        let e = engine().await;
        let mut input = signup_input(HASH_A);
        input.kdf_params.t = 1;
        assert!(matches!(
            e.signup(input, None).await.unwrap_err(),
            EngineError::InvalidInput(_)
        ));
    }

    #[tokio::test]
    async fn remember_false_yields_shorter_session() {
        let e = engine().await;
        let (acct, _, _) = e.signup(signup_input(HASH_A), None).await.unwrap();
        let (_, long, _) = e
            .login(
                login_input(&acct.account_id, HASH_A, true),
                None,
                None,
                None,
            )
            .await
            .unwrap();
        let (_, short, _) = e
            .login(
                login_input(&acct.account_id, HASH_A, false),
                None,
                None,
                None,
            )
            .await
            .unwrap();
        assert!(short.expires_at < long.expires_at, "short < long expiry");
    }

    /// The security-critical invariant: an unknown account and a known account
    /// with the wrong passphrase must be indistinguishable — same error AND the
    /// same observable DB side-effect (an auth_failures row written for the
    /// submitted id). Asserting the side-effect is a robust proxy for "same work
    /// done" without a flaky timing measurement.
    #[tokio::test]
    async fn unknown_account_and_wrong_hash_both_fail_and_count() {
        let e = engine().await;
        let (acct, _, _) = e.signup(signup_input(HASH_A), None).await.unwrap();

        // Known account, wrong hash.
        let err = e
            .login(
                login_input(&acct.account_id, HASH_B, true),
                None,
                None,
                None,
            )
            .await
            .unwrap_err();
        assert!(matches!(err, EngineError::NotAuthenticated(_)));

        // Unknown account entirely.
        let err = e
            .login(login_input(UNKNOWN_ID, HASH_A, true), None, None, None)
            .await
            .unwrap_err();
        assert!(matches!(err, EngineError::NotAuthenticated(_)));

        // Both paths wrote an auth_failures row against the *submitted* id.
        let since = "1970-01-01T00:00:00Z";
        assert_eq!(
            auth_failures::count_recent_for_account(&e.db, &acct.account_id, since)
                .await
                .unwrap(),
            1
        );
        assert_eq!(
            auth_failures::count_recent_for_account(&e.db, UNKNOWN_ID, since)
                .await
                .unwrap(),
            1
        );
    }

    #[tokio::test]
    async fn sixth_failure_trips_rate_limit() {
        let e = engine().await;
        let (acct, _, _) = e.signup(signup_input(HASH_A), None).await.unwrap();
        // Threshold is 5 (default policy); `recent > threshold` blocks the 6th.
        for _ in 0..5 {
            let err = e
                .login(
                    login_input(&acct.account_id, HASH_B, true),
                    None,
                    None,
                    None,
                )
                .await
                .unwrap_err();
            assert!(matches!(err, EngineError::NotAuthenticated(_)));
        }
        let err = e
            .login(
                login_input(&acct.account_id, HASH_B, true),
                None,
                None,
                None,
            )
            .await
            .unwrap_err();
        assert!(matches!(err, EngineError::RateLimited(_)));
    }

    async fn session_count(e: &Engine) -> i64 {
        sqlx::query_scalar("SELECT COUNT(*) FROM sessions")
            .fetch_one(&e.db)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn correct_hash_refused_while_over_threshold() {
        let e = engine().await;
        let (acct, _, _) = e.signup(signup_input(HASH_A), None).await.unwrap();
        for _ in 0..6 {
            let _ = e
                .login(
                    login_input(&acct.account_id, HASH_B, true),
                    None,
                    None,
                    None,
                )
                .await;
        }
        let before = session_count(&e).await;
        let err = e
            .login(
                login_input(&acct.account_id, HASH_A, true),
                None,
                None,
                None,
            )
            .await
            .unwrap_err();
        assert!(matches!(err, EngineError::RateLimited(_)), "got {err:?}");
        assert_eq!(session_count(&e).await, before, "no session minted");
    }

    /// Lock the account the way an outsider can: wrong guesses with no session.
    async fn lock_out(e: &Engine, account_id: &str) {
        for _ in 0..6 {
            let _ = e
                .login(login_input(account_id, HASH_B, true), None, None, None)
                .await;
        }
        let err = e
            .login(login_input(account_id, HASH_A, true), None, None, None)
            .await
            .unwrap_err();
        assert!(matches!(err, EngineError::RateLimited(_)), "got {err:?}");
    }

    /// Unlocking a signed-in device logs in again. Someone who only knows the
    /// account number must not be able to stop that by keeping the account
    /// locked: the live session proves possession and has its own budget.
    #[tokio::test]
    async fn a_signed_in_owner_can_log_in_while_outsiders_keep_the_account_locked() {
        let e = engine().await;
        let (acct, _, bearer) = e.signup(signup_input(HASH_A), None).await.unwrap();
        lock_out(&e, &acct.account_id).await;
        e.login(
            login_input(&acct.account_id, HASH_A, true),
            None,
            Some(&bearer),
            None,
        )
        .await
        .expect("the owner's signed-in device unlocks");
    }

    /// A device that signed in before carries a device cookie. With no live
    /// session (it lapsed, or the person signed out), that cookie gives its
    /// guesses a budget of their own, so someone who only knows the account
    /// number cannot keep the owner out by keeping the account's budget spent.
    #[tokio::test]
    async fn a_device_that_signed_in_before_signs_in_while_the_account_is_locked() {
        let e = engine().await;
        let (acct, _, _) = e.signup(signup_input(HASH_A), None).await.unwrap();
        let device = e
            .remember_device(&acct.account_id, None)
            .await
            .unwrap()
            .expect("a new device is given a cookie");
        lock_out(&e, &acct.account_id).await;

        e.login(
            login_input(&acct.account_id, HASH_A, true),
            None,
            None,
            Some(&device),
        )
        .await
        .expect("the owner's known device signs in");
        // Nothing to set again: the cookie was recorded moments ago, and is
        // renewed at most once a day.
        assert_eq!(
            e.remember_device(&acct.account_id, Some(&device))
                .await
                .unwrap(),
            None
        );
    }

    /// A device that never signed in to this account shares the account's
    /// budget: a cookie it made up, and one known only for another account.
    #[tokio::test]
    async fn a_device_never_signed_in_to_the_account_shares_its_budget() {
        let e = engine().await;
        let (target, _, _) = e.signup(signup_input(HASH_A), None).await.unwrap();
        let (other, _, _) = e.signup(signup_input(HASH_B), None).await.unwrap();
        let elsewhere = e
            .remember_device(&other.account_id, None)
            .await
            .unwrap()
            .unwrap();
        lock_out(&e, &target.account_id).await;
        for device in ["made-up-device-cookie-0000000000", elsewhere.as_str()] {
            let err = e
                .login(
                    login_input(&target.account_id, HASH_A, true),
                    None,
                    None,
                    Some(device),
                )
                .await
                .unwrap_err();
            assert!(matches!(err, EngineError::RateLimited(_)), "got {err:?}");
        }
    }

    /// One browser signed in to two accounts is stored under a different hash
    /// for each, so the table cannot link the accounts through the browser.
    #[tokio::test]
    async fn one_browser_known_to_two_accounts_shares_no_stored_hash() {
        let e = engine().await;
        let (a, _, _) = e.signup(signup_input(HASH_A), None).await.unwrap();
        let (b, _, _) = e.signup(signup_input(HASH_B), None).await.unwrap();
        let device = e
            .remember_device(&a.account_id, None)
            .await
            .unwrap()
            .unwrap();
        // The browser keeps its cookie: the second account renews it, never
        // swaps it for a new one.
        assert_eq!(
            e.remember_device(&b.account_id, Some(&device))
                .await
                .unwrap(),
            Some(device.clone())
        );
        let distinct: i64 =
            sqlx::query_scalar("SELECT COUNT(DISTINCT device_hash) FROM known_devices")
                .fetch_one(&e.db)
                .await
                .unwrap();
        assert_eq!(distinct, 2);
        // Each account still knows the browser, and gives it its own budget.
        for acct in [&a, &b] {
            let budget = e
                .known_device_budget(&acct.account_id, Some(&device))
                .await
                .unwrap();
            assert!(budget.is_some(), "{}", acct.account_id);
        }
    }

    /// A known device's own budget still limits its guesses, and spending it
    /// leaves the account's budget alone.
    #[tokio::test]
    async fn guesses_from_a_known_device_are_limited_by_that_device() {
        let e = engine().await;
        let (acct, _, _) = e.signup(signup_input(HASH_A), None).await.unwrap();
        let device = e
            .remember_device(&acct.account_id, None)
            .await
            .unwrap()
            .unwrap();
        for _ in 0..5 {
            let err = e
                .login(
                    login_input(&acct.account_id, HASH_B, true),
                    None,
                    None,
                    Some(&device),
                )
                .await
                .unwrap_err();
            assert!(matches!(err, EngineError::NotAuthenticated(_)), "{err:?}");
        }
        let err = e
            .login(
                login_input(&acct.account_id, HASH_A, true),
                None,
                None,
                Some(&device),
            )
            .await
            .unwrap_err();
        assert!(matches!(err, EngineError::RateLimited(_)), "got {err:?}");
        e.login(
            login_input(&acct.account_id, HASH_A, true),
            None,
            None,
            None,
        )
        .await
        .expect("the account's own budget is untouched");
    }

    /// Only a cookie in the form the server mints is kept: anything else a
    /// request carries is replaced by a new one, so no bytes a request sent
    /// are ever set back as a cookie.
    #[tokio::test]
    async fn a_device_cookie_not_in_the_minted_form_is_replaced() {
        let e = engine().await;
        let (acct, _, _) = e.signup(signup_input(HASH_A), None).await.unwrap();
        let minted = e
            .remember_device(&acct.account_id, None)
            .await
            .unwrap()
            .unwrap();
        let body = minted.strip_prefix("dev_").expect("minted with dev_");
        assert_eq!(body.len(), 32);
        let foreign = [
            "x".to_string(),
            "made-up-device-cookie-0000000000".to_string(),
            format!("dev_{}", &body[..31]),
            format!("dev_{body}0"),
            format!(
                "dev_{}",
                body.to_ascii_lowercase().replace(char::is_numeric, "u")
            ),
            format!("dev_{}U", &body[..31]),
            format!("DEV_{body}"),
            format!("dev-{body}"),
        ];
        for presented in &foreign {
            let given = e
                .remember_device(&acct.account_id, Some(presented))
                .await
                .unwrap()
                .expect("a new cookie is set");
            assert_ne!(&given, presented);
            assert_ne!(given, minted);
            assert!(given.starts_with("dev_") && given.len() == 36, "{given}");
        }
    }

    /// A device cookie in use is renewed at most once a day: one recorded a
    /// day ago is given again, and one recorded in the future (the clock was
    /// set back) is renewed rather than left until the clock catches up.
    #[tokio::test]
    async fn a_device_cookie_in_use_is_renewed_once_a_day() {
        let e = engine().await;
        let (acct, _, _) = e.signup(signup_input(HASH_A), None).await.unwrap();
        let device = e
            .remember_device(&acct.account_id, None)
            .await
            .unwrap()
            .unwrap();
        let recorded_at = |at: OffsetDateTime| {
            let e = &e;
            async move {
                sqlx::query("UPDATE known_devices SET last_used_at = ?")
                    .bind(crate::iso(at))
                    .execute(&e.db)
                    .await
                    .unwrap();
            }
        };
        let renew = || e.remember_device(&acct.account_id, Some(&device));
        let now = OffsetDateTime::now_utc();

        recorded_at(now - time::Duration::hours(23)).await;
        assert_eq!(renew().await.unwrap(), None, "within the day");
        recorded_at(now - time::Duration::hours(25)).await;
        assert_eq!(renew().await.unwrap(), Some(device.clone()), "a day ago");
        assert_eq!(renew().await.unwrap(), None, "just renewed");
        recorded_at(now + time::Duration::days(3)).await;
        assert_eq!(
            renew().await.unwrap(),
            Some(device.clone()),
            "in the future"
        );
        assert_eq!(
            renew().await.unwrap(),
            None,
            "renewed after the clock went back"
        );
    }

    /// An account remembers its newest devices only, and devices unused for a
    /// long time are swept.
    #[tokio::test]
    async fn devices_are_bounded_per_account_and_swept_when_unused() {
        let e = engine().await;
        let (acct, _, _) = e.signup(signup_input(HASH_A), None).await.unwrap();
        for _ in 0..MAX_DEVICES_PER_ACCOUNT + 3 {
            e.remember_device(&acct.account_id, None).await.unwrap();
        }
        let count = || async {
            let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM known_devices")
                .fetch_one(&e.db)
                .await
                .unwrap();
            n
        };
        assert_eq!(count().await, i64::from(MAX_DEVICES_PER_ACCOUNT));
        sqlx::query("UPDATE known_devices SET last_used_at = '2000-01-01T00:00:00Z'")
            .execute(&e.db)
            .await
            .unwrap();
        e.sweep_auth_records().await.unwrap();
        assert_eq!(count().await, 0);
    }

    /// The session's own budget still limits guesses made through it, and
    /// spending it does not lock the account for anyone else.
    #[tokio::test]
    async fn guesses_from_a_session_are_limited_by_that_session() {
        let e = engine().await;
        let (acct, _, bearer) = e.signup(signup_input(HASH_A), None).await.unwrap();
        lock_out(&e, &acct.account_id).await;
        for _ in 0..5 {
            let err = e
                .login(
                    login_input(&acct.account_id, HASH_B, true),
                    None,
                    Some(&bearer),
                    None,
                )
                .await
                .unwrap_err();
            assert!(
                matches!(err, EngineError::NotAuthenticated(_)),
                "got {err:?}"
            );
        }
        let err = e
            .login(
                login_input(&acct.account_id, HASH_A, true),
                None,
                Some(&bearer),
                None,
            )
            .await
            .unwrap_err();
        assert!(matches!(err, EngineError::RateLimited(_)), "got {err:?}");
    }

    /// A session for some other account (say, one the attacker signed up
    /// for) buys no budget on the target account.
    #[tokio::test]
    async fn a_session_for_another_account_does_not_bypass_the_lock() {
        let e = engine().await;
        let (target, _, _) = e.signup(signup_input(HASH_A), None).await.unwrap();
        let (_, _, other_bearer) = e.signup(signup_input(HASH_B), None).await.unwrap();
        lock_out(&e, &target.account_id).await;
        let err = e
            .login(
                login_input(&target.account_id, HASH_A, true),
                None,
                Some(&other_bearer),
                None,
            )
            .await
            .unwrap_err();
        assert!(matches!(err, EngineError::RateLimited(_)), "got {err:?}");
        let err = e
            .login(
                login_input(&target.account_id, HASH_A, true),
                None,
                Some("sess_not_a_session"),
                None,
            )
            .await
            .unwrap_err();
        assert!(matches!(err, EngineError::RateLimited(_)), "got {err:?}");
    }

    #[tokio::test]
    async fn correct_hash_accepted_once_failures_leave_the_window() {
        let e = engine().await;
        let (acct, _, _) = e.signup(signup_input(HASH_A), None).await.unwrap();
        let old =
            (OffsetDateTime::now_utc() - e.auth.login_failure_window - time::Duration::minutes(1))
                .format(&Rfc3339)
                .unwrap();
        for _ in 0..6 {
            auth_failures::insert(&e.db, Some(&acct.account_id), None, None, &old)
                .await
                .unwrap();
        }
        e.login(
            login_input(&acct.account_id, HASH_A, true),
            None,
            None,
            None,
        )
        .await
        .expect("lock has expired");
    }

    #[tokio::test]
    async fn malformed_account_id_writes_nothing() {
        let e = engine().await;
        for bad in ["ACRN-X", "ACRN-0000-0000-0000-000I", &"A".repeat(100_000)] {
            let err = e
                .login(login_input(bad, HASH_A, true), None, None, None)
                .await
                .unwrap_err();
            assert!(matches!(err, EngineError::NotAuthenticated(_)), "{err:?}");
            let err = e.login_params(bad).await.unwrap_err();
            assert!(matches!(err, EngineError::NotFound(_)), "{err:?}");
        }
        let stored: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM auth_failures")
            .fetch_one(&e.db)
            .await
            .unwrap();
        assert_eq!(stored, 0);
    }

    #[tokio::test]
    async fn sweep_drops_old_failures_and_expired_sessions() {
        let e = engine().await;
        let (acct, live, _) = e.signup(signup_input(HASH_A), None).await.unwrap();
        let now = OffsetDateTime::now_utc();
        let old = (now - e.auth.login_failure_window - time::Duration::minutes(1))
            .format(&Rfc3339)
            .unwrap();
        let recent = now.format(&Rfc3339).unwrap();
        auth_failures::insert(&e.db, Some(&acct.account_id), None, None, &old)
            .await
            .unwrap();
        auth_failures::insert(&e.db, Some(&acct.account_id), None, None, &recent)
            .await
            .unwrap();
        sessions::insert(
            &e.db,
            &SessionRow {
                session_id: "sess_expired".into(),
                expires_at: Some(old.clone()),
                ..live.clone()
            },
        )
        .await
        .unwrap();

        e.sweep_auth_records().await.unwrap();

        let failures: Vec<String> = sqlx::query_scalar("SELECT failed_at FROM auth_failures")
            .fetch_all(&e.db)
            .await
            .unwrap();
        assert_eq!(failures, vec![recent]);
        let ids: Vec<String> = sqlx::query_scalar("SELECT session_id FROM sessions")
            .fetch_all(&e.db)
            .await
            .unwrap();
        assert_eq!(ids, vec![live.session_id]);
    }

    #[tokio::test]
    async fn malformed_hash_fails_before_lookup() {
        let e = engine().await;
        // Too short and bad-charset both take the uniform failure path.
        for bad in [
            "abc",
            "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz",
        ] {
            let err = e
                .login(login_input("ACRN-X", bad, true), None, None, None)
                .await
                .unwrap_err();
            assert!(matches!(err, EngineError::NotAuthenticated(_)));
        }
    }

    #[tokio::test]
    async fn signup_rejects_weak_hash_and_bad_kdf() {
        let e = engine().await;
        let bad_hash = e.signup(signup_input("abc"), None).await.unwrap_err();
        assert!(matches!(bad_hash, EngineError::PassphraseTooWeak(_)));

        let mut weak_kdf = signup_input(HASH_A);
        weak_kdf.kdf_params.m = 1024; // below the OWASP minimum
        let err = e.signup(weak_kdf, None).await.unwrap_err();
        assert!(matches!(err, EngineError::InvalidInput(_)));
    }

    /// An account number with no account gets settings that look like a real
    /// account's and stay the same, so the answer does not say which numbers
    /// exist. Another number, or another server, gets another salt.
    #[tokio::test]
    async fn login_params_for_an_unknown_account_look_real_and_stay_the_same() {
        let e = engine().await;
        let first = e.login_params(UNKNOWN_ID).await.unwrap();
        let again = e.login_params(UNKNOWN_ID).await.unwrap();
        assert_eq!(first.salt, again.salt);
        let real = signup_input(HASH_A).kdf_params;
        assert_eq!(
            (first.algorithm.as_str(), first.v, first.t, first.m, first.p),
            (real.algorithm.as_str(), real.v, real.t, real.m, real.p)
        );
        validate_kdf_params(&first).expect("a salt shaped like a client's");
        assert_ne!(first.salt, real.salt);

        let other = e.login_params("ACRN-0000-0000-0000-0001").await.unwrap();
        assert_ne!(other.salt, first.salt);
        let elsewhere = engine().await.login_params(UNKNOWN_ID).await.unwrap();
        assert_ne!(elsewhere.salt, first.salt);
    }

    /// A closed account answers like an open one: with its own settings.
    #[tokio::test]
    async fn login_params_for_a_closed_account_are_its_own() {
        let e = engine().await;
        let (acct, _, _) = e.signup(signup_input(HASH_A), None).await.unwrap();
        accounts::set_status(&e.db, &acct.account_id, AccountStatus::Closed)
            .await
            .unwrap();
        let params = e.login_params(&acct.account_id).await.unwrap();
        assert_eq!(params.salt, signup_input(HASH_A).kdf_params.salt);
    }

    #[tokio::test]
    async fn kdf_params_serde_round_trips() {
        let k = signup_input(HASH_A).kdf_params;
        let json = serde_json::to_string(&k).unwrap();
        let back: KdfParams = serde_json::from_str(&json).unwrap();
        assert_eq!(back.algorithm, "argon2id");
        assert_eq!(back.v, 19);
        assert_eq!(back.salt, k.salt);
    }
}
