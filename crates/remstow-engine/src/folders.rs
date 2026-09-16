//! Declared-folder operations — declare, delete (trash + cascade), move
//! (rename + cascade), restore (untrash + cascade), purge. The cascading
//! operations run in one transaction so a partial move/delete/restore is
//! impossible. Folders emit no events.

use remstow_db::{
    folder_settings,
    folders::{self, FolderRow},
    notes, DbError,
};

use crate::error::{EngineError, EngineResult};
use crate::{now_iso, validation, Engine};

impl Engine {
    /// Declare a folder (idempotent). Re-declaring a trashed folder restores it.
    pub async fn upsert_folder(&self, account_id: &str, folder_path: &str) -> EngineResult<()> {
        validation::validate_folder_path(folder_path)?;
        folders::upsert(&self.db, account_id, folder_path, &now_iso()).await?;
        Ok(())
    }

    /// Soft-delete a folder marker and cascade to every live note under its path
    /// prefix, in one transaction. Trashing creates a marker if the folder was
    /// only derived from note paths, so it never 404s.
    pub async fn delete_folder(&self, account_id: &str, folder_path: &str) -> EngineResult<()> {
        let now = now_iso();
        let mut tx = self.begin().await?;
        folders::trash(&mut *tx, account_id, folder_path, &now).await?;
        notes::soft_delete_by_path_prefix(&mut *tx, account_id, folder_path, &now).await?;
        tx.commit().await.map_err(DbError::from)?;
        Ok(())
    }

    /// Move (rename) a folder: rewrite the path prefix on every live note at or
    /// under it, carry the sharing/trust rules with it, and move the marker,
    /// all in one transaction. Rejects moving a folder
    /// into its own subtree or onto an already-occupied path (409 conflict).
    pub async fn move_folder(&self, account_id: &str, from: &str, to: &str) -> EngineResult<()> {
        validation::validate_folder_path(from)?;
        validation::validate_folder_path(to)?;
        if from == to {
            return Err(EngineError::invalid_input("from and to must differ"));
        }
        if to.starts_with(&format!("{from}/")) {
            return Err(EngineError::invalid_input(
                "cannot move a folder into its own subtree",
            ));
        }
        let now = now_iso();
        let mut tx = self.begin().await?;
        // Conflict: the destination is already occupied (a live marker, or live
        // notes already filed there). Returning here drops the tx (rollback).
        if folders::exists_live(&mut *tx, account_id, to).await?
            || notes::count_live_under_prefix(&mut *tx, account_id, to).await? > 0
        {
            return Err(EngineError::conflict(
                "a folder already exists at the target path",
                serde_json::Value::Null,
            ));
        }
        notes::rename_by_path_prefix(&mut *tx, account_id, from, to, &now).await?;
        // The sharing and trust rules at or under this folder describe paths
        // that just changed. They move in the same transaction as the notes, so
        // there is no instant at which a withheld note has lost its rule.
        folder_settings::move_rules_by_prefix(&mut tx, account_id, from, to, &now).await?;
        folders::delete_marker(&mut *tx, account_id, from).await?;
        folders::upsert(&mut *tx, account_id, to, &now).await?;
        tx.commit().await.map_err(DbError::from)?;
        Ok(())
    }

    /// Restore a trashed folder marker and cascade the restore to every trashed
    /// note under its path prefix, in one transaction. Returns the restored
    /// folder row, or `NotFound` if no trashed marker matched.
    pub async fn restore_folder(
        &self,
        account_id: &str,
        folder_path: &str,
    ) -> EngineResult<FolderRow> {
        let now = now_iso();
        let mut tx = self.begin().await?;
        if !folders::restore(&mut *tx, account_id, folder_path, &now).await? {
            return Err(EngineError::not_found("folder not found"));
        }
        notes::restore_by_path_prefix(&mut *tx, account_id, folder_path, &now).await?;
        tx.commit().await.map_err(DbError::from)?;

        folders::list_for_account(&self.db, account_id, true)
            .await?
            .into_iter()
            .find(|r| r.folder_path == folder_path)
            .ok_or_else(|| EngineError::not_found("folder not found"))
    }

    /// Hard-delete a trashed folder marker. Notes inside remain in trash (purged
    /// by retention or the user). Returns `true` if a marker was removed.
    pub async fn purge_folder(&self, account_id: &str, folder_path: &str) -> EngineResult<bool> {
        Ok(folders::purge(&self.db, account_id, folder_path).await?)
    }

    /* ───────────────────────────── reads ───────────────────────────── */

    /// Declared folders for the account.
    pub async fn list_folders(
        &self,
        account_id: &str,
        include_deleted: bool,
    ) -> EngineResult<Vec<remstow_db::folders::FolderRow>> {
        Ok(folders::list_for_account(&self.db, account_id, include_deleted).await?)
    }
}
