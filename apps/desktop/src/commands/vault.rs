//! Pass-through vault operations: everything that moves no note body.
//!
//! These carry no ciphertext, so unlike the note-body commands they need no key
//! and work while the vault is locked. That asymmetry is deliberate: the
//! explorer can show a tree, and a note can be filed or trashed, without the
//! vault being open — the same thing the web client does, where these routes
//! never touched the content key either.
//!
//! Every function here is a thin projection of an engine method. The engine owns
//! the domain rules; this layer only names things the way the frontend does.

use mondview_db::notes::NoteRow;
use mondview_engine::{Engine, NoteMetadataPatchInput, NoteQuery};
use serde::{Deserialize, Serialize};

use crate::commands::CommandError;

/// A note's routing-visible metadata. Plaintext by design — paths, types and
/// frontmatter are what the explorer, search and filters run on.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteMetadata {
    pub note_id: String,
    #[serde(rename = "type")]
    pub note_type: String,
    pub path: Option<String>,
    pub frontmatter: serde_json::Value,
    pub created_at: String,
    pub updated_at: String,
    pub deleted_at: Option<String>,
}

impl From<&NoteRow> for NoteMetadata {
    fn from(row: &NoteRow) -> Self {
        Self {
            note_id: row.note_id.clone(),
            note_type: row.note_type.0.clone(),
            path: row.path.clone(),
            // A row that somehow holds unparseable frontmatter yields an empty
            // object rather than failing the whole list: one bad note must not
            // make the explorer unusable.
            frontmatter: serde_json::from_str(&row.frontmatter)
                .unwrap_or_else(|_| serde_json::json!({})),
            created_at: row.created_at.clone(),
            updated_at: row.updated_at.clone(),
            deleted_at: row.deleted_at.clone(),
        }
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListNotesInput {
    #[serde(default)]
    pub include_deleted: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateMetadataInput {
    /// Tri-state, matching the engine: absent leaves the path alone, `null`
    /// unfiles the note, a value moves it.
    #[serde(default, deserialize_with = "deser_opt_nullable")]
    pub path: Option<Option<String>>,
    #[serde(default)]
    pub frontmatter: Option<serde_json::Value>,
    #[serde(default, rename = "type")]
    pub note_type: Option<String>,
}

/// Distinguishes "field absent" from "field explicitly null" — plain serde
/// collapses both to `None`.
fn deser_opt_nullable<'de, D, T>(de: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(de).map(Some)
}

pub async fn list_notes(
    engine: &Engine,
    account_id: &str,
    input: ListNotesInput,
) -> Result<Vec<NoteMetadata>, CommandError> {
    let rows = engine.list_notes(account_id, input.include_deleted).await?;
    Ok(rows.iter().map(NoteMetadata::from).collect())
}

pub async fn search_notes(
    engine: &Engine,
    account_id: &str,
    query: &str,
    limit: i64,
) -> Result<Vec<NoteMetadata>, CommandError> {
    let rows = engine.search_notes(account_id, query, None, limit).await?;
    Ok(rows.iter().map(NoteMetadata::from).collect())
}

pub async fn query_notes(
    engine: &Engine,
    account_id: &str,
    query: NoteQuery,
) -> Result<Vec<NoteMetadata>, CommandError> {
    let rows = engine.query_notes(account_id, &query).await?;
    Ok(rows.iter().map(NoteMetadata::from).collect())
}

pub async fn update_metadata(
    engine: &Engine,
    account_id: &str,
    note_id: &str,
    input: UpdateMetadataInput,
) -> Result<NoteMetadata, CommandError> {
    let row = engine
        .patch_note_metadata(
            account_id,
            note_id,
            NoteMetadataPatchInput {
                note_type: input.note_type.map(mondview_db::NoteType),
                path: input.path,
                frontmatter: input.frontmatter,
                structure: None,
            },
            None,
        )
        .await?;
    Ok(NoteMetadata::from(&row))
}

/// Soft-delete: the note moves to the trash and is recoverable.
pub async fn delete_note(
    engine: &Engine,
    account_id: &str,
    note_id: &str,
) -> Result<bool, CommandError> {
    Ok(engine.delete_note(account_id, note_id).await?)
}

pub async fn restore_note(
    engine: &Engine,
    account_id: &str,
    note_id: &str,
) -> Result<NoteMetadata, CommandError> {
    let row = engine.restore_note(account_id, note_id).await?;
    Ok(NoteMetadata::from(&row))
}

/// Permanent. Cascades to the note's snapshots and ops.
pub async fn purge_note(
    engine: &Engine,
    account_id: &str,
    note_id: &str,
) -> Result<bool, CommandError> {
    Ok(engine.purge_note(account_id, note_id).await?)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Folder {
    pub folder_path: String,
    pub deleted_at: Option<String>,
}

pub async fn list_folders(
    engine: &Engine,
    account_id: &str,
    include_deleted: bool,
) -> Result<Vec<Folder>, CommandError> {
    let rows = engine.list_folders(account_id, include_deleted).await?;
    Ok(rows
        .into_iter()
        .map(|f| Folder {
            folder_path: f.folder_path,
            deleted_at: f.deleted_at,
        })
        .collect())
}

pub async fn create_folder(
    engine: &Engine,
    account_id: &str,
    folder_path: &str,
) -> Result<(), CommandError> {
    Ok(engine.upsert_folder(account_id, folder_path).await?)
}

pub async fn delete_folder(
    engine: &Engine,
    account_id: &str,
    folder_path: &str,
) -> Result<(), CommandError> {
    Ok(engine.delete_folder(account_id, folder_path).await?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use mondview_db::pool::test_pool;

    async fn fixture() -> (Engine, String) {
        let engine = Engine::without_sink(test_pool().await);
        let (account, _) = engine
            .signup(
                mondview_engine::SignupInput {
                    passphrase_hash: "a".repeat(64),
                    kdf_params: mondview_engine::KdfParams {
                        algorithm: "argon2id".into(),
                        v: 19,
                        t: 2,
                        m: 19456,
                        p: 1,
                        salt: "AAAAAAAAAAAAAAAAAAAAAA==".into(),
                    },
                },
                None,
            )
            .await
            .expect("signup");
        (engine, account.account_id)
    }

    /// A placeholder needs no key, which is what lets these run locked.
    async fn seed_note(engine: &Engine, account: &str) -> String {
        let row = engine
            .create_note(
                account,
                mondview_engine::NoteCreateInput {
                    note_id: None,
                    note_type: mondview_db::NoteType("capture".into()),
                    initial_snapshot: mondview_engine::InitialSnapshotInput {
                        snapshot_id: None,
                        ciphertext: None,
                        nonce: String::new(),
                        associated_data: String::new(),
                        op_count: 0,
                    },
                    initial_ops: vec![],
                },
            )
            .await
            .expect("create");
        row.note_id
    }

    #[tokio::test]
    async fn filing_a_note_moves_it_and_unfiling_clears_the_path() {
        let (engine, account) = fixture().await;
        let note_id = seed_note(&engine, &account).await;

        let filed = update_metadata(
            &engine,
            &account,
            &note_id,
            UpdateMetadataInput {
                path: Some(Some("captures/today".into())),
                frontmatter: None,
                note_type: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(filed.path.as_deref(), Some("captures/today"));

        // An explicit null unfiles; an absent field would leave it alone.
        let unfiled = update_metadata(
            &engine,
            &account,
            &note_id,
            UpdateMetadataInput {
                path: Some(None),
                frontmatter: None,
                note_type: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(unfiled.path, None);
    }

    #[tokio::test]
    async fn trashing_hides_a_note_from_the_default_list_and_restoring_brings_it_back() {
        let (engine, account) = fixture().await;
        let note_id = seed_note(&engine, &account).await;

        assert!(delete_note(&engine, &account, &note_id).await.unwrap());
        let live = list_notes(&engine, &account, ListNotesInput::default())
            .await
            .unwrap();
        assert!(live.is_empty(), "a trashed note is not live");

        let with_trash = list_notes(
            &engine,
            &account,
            ListNotesInput {
                include_deleted: true,
            },
        )
        .await
        .unwrap();
        assert_eq!(with_trash.len(), 1);
        assert!(with_trash[0].deleted_at.is_some());

        restore_note(&engine, &account, &note_id).await.unwrap();
        assert_eq!(
            list_notes(&engine, &account, ListNotesInput::default())
                .await
                .unwrap()
                .len(),
            1
        );
    }

    #[tokio::test]
    async fn purging_is_permanent() {
        let (engine, account) = fixture().await;
        let note_id = seed_note(&engine, &account).await;
        delete_note(&engine, &account, &note_id).await.unwrap();

        assert!(purge_note(&engine, &account, &note_id).await.unwrap());
        let all = list_notes(
            &engine,
            &account,
            ListNotesInput {
                include_deleted: true,
            },
        )
        .await
        .unwrap();
        assert!(all.is_empty(), "a purged note is gone from the trash too");
    }

    #[tokio::test]
    async fn a_declared_folder_survives_having_no_notes_in_it() {
        let (engine, account) = fixture().await;
        create_folder(&engine, &account, "projects").await.unwrap();

        let folders = list_folders(&engine, &account, false).await.unwrap();
        assert_eq!(folders.len(), 1);
        assert_eq!(folders[0].folder_path, "projects");

        delete_folder(&engine, &account, "projects").await.unwrap();
        assert!(list_folders(&engine, &account, false)
            .await
            .unwrap()
            .is_empty());
    }
}
