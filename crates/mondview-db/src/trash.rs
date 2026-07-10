//! Trash retention sweep. Permanently deletes soft-deleted notes and
//! folder markers once they are older than the configured cutoff.

use crate::error::DbError;
use crate::folders;
use crate::notes;
use crate::pool::DbPool;

/// Result of a retention sweep.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SweepResult {
    pub notes_purged: u64,
    pub folders_purged: u64,
}

/// Permanently delete all notes and declared folders whose `deleted_at`
/// timestamp is older than `before_when` (an ISO 8601 cutoff). FK cascades
/// drop snapshots and ops for purged notes. Runs atomically in one transaction.
pub async fn sweep(pool: &DbPool, before_when: &str) -> Result<SweepResult, DbError> {
    let mut tx = pool.begin().await?;
    let notes_purged = notes::purge_expired(&mut *tx, before_when).await?;
    let folders_purged = folders::purge_expired(&mut *tx, before_when).await?;
    tx.commit().await?;

    Ok(SweepResult {
        notes_purged,
        folders_purged,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::accounts::{self, tests::sample as account_sample};
    use crate::folders;
    use crate::notes::{self, NoteRow};
    use crate::pool::test_pool;
    use crate::types::NoteType;

    fn note_sample(
        note_id: &str,
        account_id: &str,
        path: &str,
        deleted_at: Option<&str>,
    ) -> NoteRow {
        NoteRow {
            note_id: note_id.into(),
            account_id: account_id.into(),
            note_type: NoteType::capture(),
            title_ciphertext: "encrypted_title".into(),
            path: Some(path.into()),
            frontmatter: r#"{}"#.into(),
            structure: None,
            created_at: "2026-06-01T00:00:00Z".into(),
            updated_at: "2026-06-01T00:00:00Z".into(),
            deleted_at: deleted_at.map(|s| s.into()),
            origin_pairing_id: None,
            origin_model: None,
            origin_prompt_hint: None,
            origin_session_id: None,
        }
    }

    #[tokio::test]
    async fn sweep_purges_old_notes_and_folders_and_keeps_recent() {
        let pool = test_pool().await;
        accounts::insert(&pool, &account_sample("ACRN-SW"))
            .await
            .unwrap();

        // Old trashed note (40 days ago).
        let mut old_note = note_sample("old-note", "ACRN-SW", "team/x", None);
        old_note.deleted_at = Some("2026-05-01T00:00:00Z".into());
        notes::insert(&pool, &old_note).await.unwrap();

        // Recent trashed note (5 days ago).
        let mut recent_note = note_sample("recent-note", "ACRN-SW", "team/y", None);
        recent_note.deleted_at = Some("2026-06-18T00:00:00Z".into());
        notes::insert(&pool, &recent_note).await.unwrap();

        // Old trashed folder.
        folders::upsert(&pool, "ACRN-SW", "old-folder", "2026-06-01T00:00:00Z")
            .await
            .unwrap();
        folders::soft_delete(&pool, "ACRN-SW", "old-folder", "2026-05-01T00:00:00Z")
            .await
            .unwrap();

        // Cutoff between the old (40 days ago) and recent (5 days ago) rows.
        let result = sweep(&pool, "2026-06-07T00:00:00Z").await.unwrap();
        assert_eq!(result.notes_purged, 1);
        assert_eq!(result.folders_purged, 1);

        let remaining_notes = notes::list_for_account(&pool, "ACRN-SW", true)
            .await
            .unwrap();
        assert_eq!(remaining_notes.len(), 1);
        assert_eq!(remaining_notes[0].note_id, "recent-note");

        let remaining_folders = folders::list_for_account(&pool, "ACRN-SW", true)
            .await
            .unwrap();
        assert!(remaining_folders.is_empty());
    }
}
