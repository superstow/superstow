//! Folder-settings operations — set/clear the trusted-folder (auto-accept)
//! flag. Single-write, no events.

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
