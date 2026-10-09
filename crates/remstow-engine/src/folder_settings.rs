//! Agent access rules: one level (private, shared, trusted) per folder or per
//! note. Single-write, no events.
//!
//! A rule is keyed on a folder path or on a single note path, and `kind` says
//! which. The two behave identically here; the only difference is how far the
//! key reaches, which the db layer resolves.
//!
//! Reading the rules to decide what an agent may see is not here: that is
//! [`crate::agent::AgentView`], so the boundary has one home.

use remstow_db::folder_settings::{self, Access, RuleKind};

use crate::error::{EngineError, EngineResult};
use crate::{now_iso, validation, Engine};

/// A rule key has to be a valid path either way; a folder key additionally may
/// not be empty, because "" would be a rule over the entire vault written by
/// accident rather than on purpose.
fn validate_rule_key(key: &str, kind: RuleKind) -> EngineResult<()> {
    match kind {
        RuleKind::Folder => validation::validate_folder_path(key),
        RuleKind::File => {
            if key.is_empty() {
                return Err(EngineError::invalid_input("path: must not be empty"));
            }
            validation::validate_path(Some(key))
        }
    }
}

impl Engine {
    /// Set the access level on a folder or a single note, or clear it.
    ///
    /// `None` removes the rule so the item inherits from whatever covers it;
    /// `Some(Access::Private)` holds it back even inside a shared or trusted
    /// parent. Every level is one write: there is no second flag to fall out
    /// of step, so no state exists in which something is trusted but unseen.
    pub async fn set_access(
        &self,
        account_id: &str,
        key: &str,
        kind: RuleKind,
        access: Option<Access>,
    ) -> EngineResult<()> {
        validate_rule_key(key, kind)?;
        // A note and a folder can share a path (`work.md` beside `work/`), but
        // one row holds one rule per path. Writing the folder's level onto the
        // note's row would quietly change the note -- trusting a note the user
        // had made private -- so a clash is refused rather than resolved.
        let existing = folder_settings::list_for_account(&self.db, account_id)
            .await?
            .into_iter()
            .find(|row| row.folder_path == key);
        // Clearing is kind-aware below, so only setting a level can clash.
        if let (Some(row), Some(_)) = (existing, access) {
            if row.kind != kind {
                return Err(EngineError::conflict(
                    format!(
                        "{key} already has a rule for the {} of that name; change that one instead",
                        match row.kind {
                            RuleKind::Folder => "folder",
                            RuleKind::File => "note",
                        }
                    ),
                    serde_json::Value::Null,
                ));
            }
        }
        folder_settings::set_access(&self.db, account_id, key, access, kind, &now_iso()).await?;
        Ok(())
    }

    /// Remove a rule entirely, whichever kind it is. Returns `true` if a row
    /// was deleted.
    pub async fn delete_folder_setting(
        &self,
        account_id: &str,
        folder_path: &str,
    ) -> EngineResult<bool> {
        Ok(folder_settings::delete(&self.db, account_id, folder_path).await?)
    }

    /* ───────────────────────────── reads ───────────────────────────── */

    /// Every rule for the account.
    pub async fn list_folder_settings(
        &self,
        account_id: &str,
    ) -> EngineResult<Vec<remstow_db::folder_settings::FolderSettingRow>> {
        Ok(folder_settings::list_for_account(&self.db, account_id).await?)
    }

    /// The access level at `path`. `None` path = unfiled, which is private.
    pub async fn access_at(&self, account_id: &str, path: Option<&str>) -> EngineResult<Access> {
        Ok(folder_settings::access_at(&self.db, account_id, path).await?)
    }
}

#[cfg(test)]
mod tests {
    use remstow_db::folder_settings::{Access, RuleKind};
    use remstow_db::{
        accounts::{self, AccountRow},
        notes::{self, NoteRow},
        pool::test_pool,
        AccountStatus,
    };

    use crate::input::NoteMetadataPatchInput;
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
                created_at: "2026-09-03T00:00:00Z".into(),
            },
        )
        .await
        .unwrap();
        engine
    }

    /// A note on disk, inserted directly: these tests are about what happens to
    /// its *rules* when its path changes, and going through the sealed create
    /// path would put crypto between the test and what it asserts.
    async fn note_at(engine: &Engine, note_id: &str, path: &str) {
        notes::insert(
            &engine.db,
            &NoteRow {
                note_id: note_id.into(),
                account_id: ACCOUNT.into(),
                path: Some(path.into()),
                frontmatter: "{}".into(),
                structure: None,
                created_at: "2026-09-16T00:00:00Z".into(),
                updated_at: "2026-09-16T00:00:00Z".into(),
                deleted_at: None,
                origin_pairing_id: None,
                origin_model: None,
                origin_prompt_hint: None,
                origin_session_id: None,
            },
        )
        .await
        .unwrap();
    }

    fn move_to(path: Option<&str>) -> NoteMetadataPatchInput {
        NoteMetadataPatchInput {
            path: Some(path.map(str::to_string)),
            frontmatter: None,
            structure: None,
        }
    }

    /* ───────────── cascades, at the engine seam ───────────── */

    /// User story 5, the leak half: a withheld note that is renamed must stay
    /// withheld. A rule left at the old path would silently re-expose it.
    #[tokio::test]
    async fn a_renamed_note_stays_withheld() {
        let engine = engine().await;
        note_at(&engine, "note_rename_001", "work/salary").await;
        engine
            .set_access(ACCOUNT, "work", RuleKind::Folder, Some(Access::Shared))
            .await
            .unwrap();
        engine
            .set_access(
                ACCOUNT,
                "work/salary",
                RuleKind::File,
                Some(Access::Private),
            )
            .await
            .unwrap();

        engine
            .patch_note_metadata(ACCOUNT, "note_rename_001", move_to(Some("work/pay")), None)
            .await
            .unwrap();

        let agent = engine.as_agent(ACCOUNT);
        assert!(!agent.may_read_path(Some("work/pay")).await.unwrap());
        assert!(
            agent.may_read_path(Some("work/salary")).await.unwrap(),
            "and the vacated path inherits from the folder again"
        );
    }

    /// The loss half of the same story: a note shared on its own keeps its
    /// share when it is renamed, rather than quietly going private.
    #[tokio::test]
    async fn a_renamed_note_keeps_its_share() {
        let engine = engine().await;
        note_at(&engine, "note_rename_002", "private/one").await;
        engine
            .set_access(ACCOUNT, "private/one", RuleKind::File, Some(Access::Shared))
            .await
            .unwrap();

        engine
            .patch_note_metadata(
                ACCOUNT,
                "note_rename_002",
                move_to(Some("private/renamed")),
                None,
            )
            .await
            .unwrap();

        assert!(engine
            .as_agent(ACCOUNT)
            .may_read_path(Some("private/renamed"))
            .await
            .unwrap());
    }

    /// Unfiled notes stay private, so the rule goes rather than waiting to be
    /// re-applied to whatever path the note lands on next.
    #[tokio::test]
    async fn unfiling_a_shared_note_drops_its_rule() {
        let engine = engine().await;
        note_at(&engine, "note_unfile_0001", "private/one").await;
        engine
            .set_access(ACCOUNT, "private/one", RuleKind::File, Some(Access::Shared))
            .await
            .unwrap();

        engine
            .patch_note_metadata(ACCOUNT, "note_unfile_0001", move_to(None), None)
            .await
            .unwrap();

        let rows = engine.list_folder_settings(ACCOUNT).await.unwrap();
        assert!(
            rows.is_empty(),
            "no rule is left pointing at a vacated path"
        );
        assert!(!engine
            .as_agent(ACCOUNT)
            .may_read_path(Some("private/one"))
            .await
            .unwrap());
    }

    /// A moved folder takes its notes, so it has to take their rules. The
    /// withheld note is the one that matters: leaving its rule behind would
    /// share it the moment the folder landed.
    #[tokio::test]
    async fn a_moved_folder_carries_the_rules_inside_it() {
        let engine = engine().await;
        note_at(&engine, "note_movefld_001", "work/salary").await;
        engine
            .set_access(ACCOUNT, "work", RuleKind::Folder, Some(Access::Shared))
            .await
            .unwrap();
        engine
            .set_access(
                ACCOUNT,
                "work/salary",
                RuleKind::File,
                Some(Access::Private),
            )
            .await
            .unwrap();

        engine
            .move_folder(ACCOUNT, "work", "archive")
            .await
            .unwrap();

        let agent = engine.as_agent(ACCOUNT);
        assert!(agent.may_read_path(Some("archive/other")).await.unwrap());
        assert!(
            !agent.may_read_path(Some("archive/salary")).await.unwrap(),
            "the withheld note is still withheld at its new home"
        );
        assert!(
            !agent.may_read_path(Some("work/other")).await.unwrap(),
            "and the old folder no longer shares anything"
        );
    }

    /* ───────────── per-file rules, at the engine seam ───────────── */

    /// The headline: one note leaves a private folder, and nothing else does.
    #[tokio::test]
    async fn sharing_one_note_does_not_share_its_folder() {
        let engine = engine().await;
        engine
            .set_access(ACCOUNT, "private/one", RuleKind::File, Some(Access::Shared))
            .await
            .unwrap();

        let agent = engine.as_agent(ACCOUNT);
        assert!(agent.may_read_path(Some("private/one")).await.unwrap());
        assert!(!agent.may_read_path(Some("private/two")).await.unwrap());
        assert!(!agent.may_read_path(Some("private")).await.unwrap());
    }

    /// And the carve-out: one note stays back while its folder is shared.
    #[tokio::test]
    async fn withholding_one_note_leaves_the_rest_of_the_folder_shared() {
        let engine = engine().await;
        engine
            .set_access(ACCOUNT, "work", RuleKind::Folder, Some(Access::Shared))
            .await
            .unwrap();
        engine
            .set_access(
                ACCOUNT,
                "work/salary",
                RuleKind::File,
                Some(Access::Private),
            )
            .await
            .unwrap();

        let agent = engine.as_agent(ACCOUNT);
        assert!(agent.may_read_path(Some("work/anything")).await.unwrap());
        assert!(!agent.may_read_path(Some("work/salary")).await.unwrap());
    }

    /// Withholding the folder still beats nothing, but a note's own share beats
    /// the folder. Unfiled stays refused at the seam, not only in the db.
    #[tokio::test]
    async fn an_unfiled_note_is_refused_however_much_is_shared() {
        let engine = engine().await;
        engine
            .set_access(ACCOUNT, "work", RuleKind::Folder, Some(Access::Shared))
            .await
            .unwrap();
        assert!(!engine.as_agent(ACCOUNT).may_read_path(None).await.unwrap());
    }

    /// The summary an agent reads has to separate the two, or an agent told
    /// "you can see work/report" will try to file new notes inside it.
    #[tokio::test]
    async fn the_summary_reports_notes_apart_from_folders() {
        let engine = engine().await;
        engine
            .set_access(ACCOUNT, "work", RuleKind::Folder, Some(Access::Shared))
            .await
            .unwrap();
        engine
            .set_access(ACCOUNT, "private/one", RuleKind::File, Some(Access::Shared))
            .await
            .unwrap();
        engine
            .set_access(
                ACCOUNT,
                "private/two",
                RuleKind::File,
                Some(Access::Private),
            )
            .await
            .unwrap();

        let summary = engine.as_agent(ACCOUNT).sharing_summary().await.unwrap();
        assert_eq!(summary.readable_folders, ["work"]);
        assert_eq!(summary.readable_files, ["private/one"]);
        assert_eq!(
            summary.excluded_folders, 1,
            "withheld paths are counted, never named"
        );
    }

    /* ───────────── levels ───────────── */

    /// A trusted item is readable and trusted; its neighbours are neither.
    #[tokio::test]
    async fn a_trusted_note_is_readable_and_trusted_on_its_own() {
        let engine = engine().await;
        engine
            .set_access(
                ACCOUNT,
                "private/one",
                RuleKind::File,
                Some(Access::Trusted),
            )
            .await
            .unwrap();
        assert_eq!(
            engine
                .access_at(ACCOUNT, Some("private/one"))
                .await
                .unwrap(),
            Access::Trusted
        );
        assert_eq!(
            engine
                .access_at(ACCOUNT, Some("private/two"))
                .await
                .unwrap(),
            Access::Private,
            "a trusted note must not trust its neighbours"
        );
        assert!(engine
            .as_agent(ACCOUNT)
            .may_read_path(Some("private/one"))
            .await
            .unwrap());
    }

    /// The old model deleted the whole rule when trust was turned off, so a
    /// trusted folder "untrusted" became private. Choosing shared keeps it
    /// shared.
    #[tokio::test]
    async fn stepping_down_from_trusted_keeps_the_item_shared() {
        let engine = engine().await;
        engine
            .set_access(ACCOUNT, "work", RuleKind::Folder, Some(Access::Trusted))
            .await
            .unwrap();
        engine
            .set_access(ACCOUNT, "work", RuleKind::Folder, Some(Access::Shared))
            .await
            .unwrap();
        assert_eq!(
            engine.access_at(ACCOUNT, Some("work/x")).await.unwrap(),
            Access::Shared
        );
    }

    /// Clearing a rule makes the item inherit again, rather than pinning it.
    #[tokio::test]
    async fn clearing_a_rule_inherits_from_the_parent() {
        let engine = engine().await;
        engine
            .set_access(ACCOUNT, "work", RuleKind::Folder, Some(Access::Trusted))
            .await
            .unwrap();
        engine
            .set_access(
                ACCOUNT,
                "work/careful",
                RuleKind::Folder,
                Some(Access::Shared),
            )
            .await
            .unwrap();
        engine
            .set_access(ACCOUNT, "work/careful", RuleKind::Folder, None)
            .await
            .unwrap();
        assert_eq!(
            engine
                .access_at(ACCOUNT, Some("work/careful/x"))
                .await
                .unwrap(),
            Access::Trusted
        );
    }

    /// A note and a folder named alike cannot overwrite each other's rule.
    #[tokio::test]
    async fn a_note_rule_and_a_folder_rule_on_one_path_do_not_collide() {
        let engine = engine().await;
        engine
            .set_access(ACCOUNT, "work", RuleKind::File, Some(Access::Private))
            .await
            .unwrap();
        let err = engine
            .set_access(ACCOUNT, "work", RuleKind::Folder, Some(Access::Trusted))
            .await
            .unwrap_err();
        assert!(
            matches!(err, crate::error::EngineError::Conflict { .. }),
            "{err:?}"
        );
        // Clearing the folder's (absent) rule leaves the note's alone.
        engine
            .set_access(ACCOUNT, "work", RuleKind::Folder, None)
            .await
            .unwrap();
        let rows = engine.list_folder_settings(ACCOUNT).await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].kind, RuleKind::File);
        assert_eq!(rows[0].access, Access::Private);
    }

    /// A rule key is a path: traversal and empty folder keys are refused.
    #[tokio::test]
    async fn a_bad_key_is_refused() {
        let engine = engine().await;
        for (key, kind) in [
            ("", RuleKind::Folder),
            ("a/../b", RuleKind::Folder),
            ("", RuleKind::File),
        ] {
            assert!(engine
                .set_access(ACCOUNT, key, kind, Some(Access::Shared))
                .await
                .is_err());
        }
    }
}
