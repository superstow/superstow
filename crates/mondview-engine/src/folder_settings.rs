//! Folder-settings operations — the trusted-folder (auto-accept) flag and the
//! agent-readable (sharing) opinion. Single-write, no events.
//!
//! Reading the sharing rules to decide what an agent may see is not here: that
//! is [`crate::agent::AgentView`], so the boundary has one home.

use mondview_db::folder_settings;

use crate::error::EngineResult;
use crate::{now_iso, validation, Engine};

impl Engine {
    /// Create or update a folder's auto-accept setting.
    pub async fn upsert_folder_setting(
        &self,
        account_id: &str,
        folder_path: &str,
        auto_accept: bool,
    ) -> EngineResult<()> {
        validation::validate_folder_path(folder_path)?;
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
    /// Independent of `auto_accept`: a folder can be shared and reviewed,
    /// shared and trusted, or unshared.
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
        Ok(())
    }

    /* ───────────────────────────── reads ───────────────────────────── */

    /// Every folder setting for the account.
    pub async fn list_folder_settings(
        &self,
        account_id: &str,
    ) -> EngineResult<Vec<mondview_db::folder_settings::FolderSettingRow>> {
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
