//! Folder-settings operations — the trusted-folder (auto-accept) flag and the
//! agent-readable (sharing) opinion. Single-write, no events.
//!
//! Reading the sharing rules to decide what an agent may see is not here: that
//! is [`crate::agent::AgentView`], so the boundary has one home.

use remstow_db::folder_settings;

use crate::error::{EngineError, EngineResult};
use crate::{now_iso, validation, Engine};

impl Engine {
    /// Create or update a folder's auto-accept setting.
    ///
    /// Trusting a folder no agent can see is refused. Auto-accept means "commit
    /// an agent's proposal here without review", and an agent that cannot read
    /// the folder cannot propose into it either, so the setting would describe
    /// something that can never happen. Worse, it reads as a grant: a user
    /// looking at a trusted folder reasonably believes agents are working in it.
    ///
    /// Turning trust *off* is always allowed. Un-sharing a folder that is no
    /// longer readable also turns trust off: a folder agents cannot see
    /// cannot stay on the trusted list.
    pub async fn upsert_folder_setting(
        &self,
        account_id: &str,
        folder_path: &str,
        auto_accept: bool,
    ) -> EngineResult<()> {
        validation::validate_folder_path(folder_path)?;
        if auto_accept
            && !folder_settings::resolve_agent_readable(
                Some(folder_path),
                &folder_settings::list_agent_readable_rules(&self.db, account_id).await?,
            )
        {
            return Err(EngineError::invalid_input(
                "share this folder with agents before trusting it: \
                 auto-accept applies to proposals, and an agent cannot propose \
                 into a folder it cannot see",
            ));
        }
        folder_settings::upsert(&self.db, account_id, folder_path, auto_accept, &now_iso()).await?;
        Ok(())
    }

    /// Remove a folder's settings. Returns `true` if a row was deleted.
    pub async fn delete_folder_setting(
        &self,
        account_id: &str,
        folder_path: &str,
    ) -> EngineResult<bool> {
        Ok(folder_settings::delete(&self.db, account_id, folder_path).await?)
    }

    /// Set, clear or invert a folder's agent-readable opinion.
    ///
    /// `None` clears the opinion so the folder inherits again; `Some(false)`
    /// withholds it even inside a shared parent. Keeping those distinct is the
    /// whole reason the column is a tri-state, so this signature does not
    /// collapse them into a bool.
    ///
    /// Independent of `auto_accept` while the folder stays readable. Once it
    /// is not, trust is cleared — unsharing takes precedence, including on
    /// descendants that only inherited the share.
    pub async fn set_folder_agent_readable(
        &self,
        account_id: &str,
        folder_path: &str,
        agent_readable: Option<bool>,
    ) -> EngineResult<()> {
        validation::validate_folder_path(folder_path)?;
        folder_settings::set_agent_readable(
            &self.db,
            account_id,
            folder_path,
            agent_readable,
            &now_iso(),
        )
        .await?;
        self.drop_trust_where_unreadable(account_id).await?;
        Ok(())
    }

    /// Any leftover `auto_accept` on a folder agents cannot see is turned
    /// off. Called after a sharing write so the trusted list cannot disagree
    /// with what agents can actually reach.
    async fn drop_trust_where_unreadable(&self, account_id: &str) -> EngineResult<()> {
        let rules = folder_settings::list_agent_readable_rules(&self.db, account_id).await?;
        let rows = folder_settings::list_for_account(&self.db, account_id).await?;
        let now = now_iso();
        for row in rows {
            if !row.auto_accept {
                continue;
            }
            if folder_settings::resolve_agent_readable(Some(&row.folder_path), &rules) {
                continue;
            }
            folder_settings::upsert(&self.db, account_id, &row.folder_path, false, &now).await?;
        }
        Ok(())
    }

    /* ───────────────────────────── reads ───────────────────────────── */

    /// Every folder setting for the account.
    pub async fn list_folder_settings(
        &self,
        account_id: &str,
    ) -> EngineResult<Vec<remstow_db::folder_settings::FolderSettingRow>> {
        Ok(folder_settings::list_for_account(&self.db, account_id).await?)
    }

    /// Whether `path` sits under a trusted (auto-accept) folder. `None` path =
    /// unfiled, which is never trusted.
    pub async fn is_path_trusted(
        &self,
        account_id: &str,
        path: Option<&str>,
    ) -> EngineResult<bool> {
        Ok(folder_settings::is_path_trusted(&self.db, account_id, path).await?)
    }
}

#[cfg(test)]
mod tests {
    use remstow_db::{
        accounts::{self, AccountRow},
        pool::test_pool,
        AccountStatus,
    };

    use crate::error::EngineError;
    use crate::Engine;

    const ACCOUNT: &str = "ACRN-TRUST-COHERENCE-1";

    async fn engine() -> Engine {
        let engine = Engine::without_sink(test_pool().await);
        accounts::insert(
            &engine.db,
            &AccountRow {
                account_id: ACCOUNT.into(),
                passphrase_hash: "h".into(),
                kdf_params: "{}".into(),
                status: AccountStatus::Active,
                paid_through_at: None,
                last_login_at: None,
                polar_customer_id: None,
                created_at: "2026-09-03T00:00:00Z".into(),
            },
        )
        .await
        .unwrap();
        engine
    }

    /// Auto-accept describes what happens to an agent's proposal. An agent that
    /// cannot see the folder cannot propose into it, so the setting would
    /// describe something that can never happen while reading, to the user, like
    /// a grant.
    #[tokio::test]
    async fn a_folder_cannot_be_trusted_before_it_is_shared() {
        let engine = engine().await;
        assert!(matches!(
            engine
                .upsert_folder_setting(ACCOUNT, "captures", true)
                .await,
            Err(EngineError::InvalidInput(_))
        ));

        engine
            .set_folder_agent_readable(ACCOUNT, "captures", Some(true))
            .await
            .unwrap();
        engine
            .upsert_folder_setting(ACCOUNT, "captures", true)
            .await
            .unwrap();
    }

    /// Inherited sharing counts: a child of a shared folder is readable, so it
    /// is trustable without a rule of its own.
    #[tokio::test]
    async fn a_child_of_a_shared_folder_can_be_trusted() {
        let engine = engine().await;
        engine
            .set_folder_agent_readable(ACCOUNT, "work", Some(true))
            .await
            .unwrap();
        engine
            .upsert_folder_setting(ACCOUNT, "work/inbox", true)
            .await
            .unwrap();
    }

    /// A withheld child is not readable however shared its parent is.
    #[tokio::test]
    async fn a_withheld_child_cannot_be_trusted() {
        let engine = engine().await;
        engine
            .set_folder_agent_readable(ACCOUNT, "work", Some(true))
            .await
            .unwrap();
        engine
            .set_folder_agent_readable(ACCOUNT, "work/salaries", Some(false))
            .await
            .unwrap();
        assert!(engine
            .upsert_folder_setting(ACCOUNT, "work/salaries", true)
            .await
            .is_err());
    }

    /// Unsharing a trusted folder takes it off the trusted list. A folder
    /// agents cannot see cannot stay trusted.
    #[tokio::test]
    async fn unsharing_a_trusted_folder_clears_trust() {
        let engine = engine().await;
        engine
            .set_folder_agent_readable(ACCOUNT, "captures", Some(true))
            .await
            .unwrap();
        engine
            .upsert_folder_setting(ACCOUNT, "captures", true)
            .await
            .unwrap();
        engine
            .set_folder_agent_readable(ACCOUNT, "captures", None)
            .await
            .unwrap();

        let rows = engine.list_folder_settings(ACCOUNT).await.unwrap();
        assert_eq!(rows.len(), 1);
        assert!(!rows[0].auto_accept);
        assert!(!engine
            .is_path_trusted(ACCOUNT, Some("captures/x"))
            .await
            .unwrap());
    }

    /// Trusting a parent, then withholding a child, must not leave the child
    /// auto-accepting through the parent's prefix.
    #[tokio::test]
    async fn withholding_a_child_of_a_trusted_folder_clears_the_childs_trust() {
        let engine = engine().await;
        engine
            .set_folder_agent_readable(ACCOUNT, "work", Some(true))
            .await
            .unwrap();
        engine
            .upsert_folder_setting(ACCOUNT, "work", true)
            .await
            .unwrap();
        engine
            .upsert_folder_setting(ACCOUNT, "work/inbox", true)
            .await
            .unwrap();
        engine
            .set_folder_agent_readable(ACCOUNT, "work/inbox", Some(false))
            .await
            .unwrap();

        let inbox = engine
            .list_folder_settings(ACCOUNT)
            .await
            .unwrap()
            .into_iter()
            .find(|r| r.folder_path == "work/inbox")
            .unwrap();
        assert!(!inbox.auto_accept);
        assert!(!engine
            .is_path_trusted(ACCOUNT, Some("work/inbox/x"))
            .await
            .unwrap());
        assert!(engine
            .is_path_trusted(ACCOUNT, Some("work/other"))
            .await
            .unwrap());
    }

    /// Turning trust off is always allowed. Refusing it would strand a folder
    /// that was trusted and then un-shared.
    #[tokio::test]
    async fn trust_can_always_be_turned_off() {
        let engine = engine().await;
        engine
            .set_folder_agent_readable(ACCOUNT, "captures", Some(true))
            .await
            .unwrap();
        engine
            .upsert_folder_setting(ACCOUNT, "captures", true)
            .await
            .unwrap();
        engine
            .set_folder_agent_readable(ACCOUNT, "captures", None)
            .await
            .unwrap();

        engine
            .upsert_folder_setting(ACCOUNT, "captures", false)
            .await
            .unwrap();
    }
}
