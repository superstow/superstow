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
}
