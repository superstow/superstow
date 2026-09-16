//! Sharing and trust rules — the auto-accept flag and the agent-readable
//! opinion. Single-write, no events.
//!
//! A rule is keyed on a folder path or on a single note path, and `kind` says
//! which. The two behave identically here; the only difference is how far the
//! key reaches, which the db layer resolves.
//!
//! Reading the sharing rules to decide what an agent may see is not here: that
//! is [`crate::agent::AgentView`], so the boundary has one home.

use remstow_db::folder_settings::{self, RuleKind};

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
    /// Create or update the auto-accept setting on a folder or a single note.
    ///
    /// Trusting something no agent can see is refused. Auto-accept means
    /// "commit an agent's proposal here without review", and an agent that
    /// cannot read the target cannot propose into it either, so the setting
    /// would describe something that can never happen. Worse, it reads as a
    /// grant: a user looking at a trusted row reasonably believes agents are
    /// working in it.
    ///
    /// Turning trust *off* is always allowed. Un-sharing something that is no
    /// longer readable also turns trust off: what agents cannot see cannot stay
    /// on the trusted list.
    pub async fn upsert_folder_setting(
        &self,
        account_id: &str,
        key: &str,
        auto_accept: bool,
        kind: RuleKind,
    ) -> EngineResult<()> {
        validate_rule_key(key, kind)?;
        if auto_accept
            && !folder_settings::resolve_agent_readable(
                Some(key),
                &folder_settings::list_agent_readable_rules(&self.db, account_id).await?,
            )
        {
            let subject = match kind {
                RuleKind::Folder => "folder",
                RuleKind::File => "note",
            };
            return Err(EngineError::invalid_input(format!(
                "share this {subject} with agents before trusting it: \
                 auto-accept applies to proposals, and an agent cannot propose \
                 into a {subject} it cannot see"
            )));
        }
        folder_settings::upsert(&self.db, account_id, key, auto_accept, kind, &now_iso()).await?;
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
        key: &str,
        agent_readable: Option<bool>,
        kind: RuleKind,
    ) -> EngineResult<()> {
        validate_rule_key(key, kind)?;
        folder_settings::set_agent_readable(
            &self.db,
            account_id,
            key,
            agent_readable,
            kind,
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
            folder_settings::upsert(
                &self.db,
                account_id,
                &row.folder_path,
                false,
                row.kind,
                &now,
            )
            .await?;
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
    use remstow_db::folder_settings::RuleKind;
    use remstow_db::{
        accounts::{self, AccountRow},
        notes::{self, NoteRow},
        pool::test_pool,
        AccountStatus, NoteType,
    };

    use crate::error::EngineError;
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
                polar_customer_id: None,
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
                note_type: NoteType::new(NoteType::CAPTURE),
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
            note_type: None,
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
            .set_folder_agent_readable(ACCOUNT, "work", Some(true), RuleKind::Folder)
            .await
            .unwrap();
        engine
            .set_folder_agent_readable(ACCOUNT, "work/salary", Some(false), RuleKind::File)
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
            .set_folder_agent_readable(ACCOUNT, "private/one", Some(true), RuleKind::File)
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
            .set_folder_agent_readable(ACCOUNT, "private/one", Some(true), RuleKind::File)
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
            .set_folder_agent_readable(ACCOUNT, "work", Some(true), RuleKind::Folder)
            .await
            .unwrap();
        engine
            .set_folder_agent_readable(ACCOUNT, "work/salary", Some(false), RuleKind::File)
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
            .set_folder_agent_readable(ACCOUNT, "private/one", Some(true), RuleKind::File)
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
            .set_folder_agent_readable(ACCOUNT, "work", Some(true), RuleKind::Folder)
            .await
            .unwrap();
        engine
            .set_folder_agent_readable(ACCOUNT, "work/salary", Some(false), RuleKind::File)
            .await
            .unwrap();

        let agent = engine.as_agent(ACCOUNT);
        assert!(agent.may_read_path(Some("work/anything")).await.unwrap());
        assert!(!agent.may_read_path(Some("work/salary")).await.unwrap());
    }

    /// Trust follows sharing at this granularity too: a note shared only by its
    /// own rule is readable, so trusting it describes something that can happen.
    #[tokio::test]
    async fn a_note_shared_by_its_own_rule_can_be_trusted() {
        let engine = engine().await;
        assert!(
            engine
                .upsert_folder_setting(ACCOUNT, "private/one", true, RuleKind::File)
                .await
                .is_err(),
            "trusting an unshared note is refused, like an unshared folder"
        );

        engine
            .set_folder_agent_readable(ACCOUNT, "private/one", Some(true), RuleKind::File)
            .await
            .unwrap();
        engine
            .upsert_folder_setting(ACCOUNT, "private/one", true, RuleKind::File)
            .await
            .unwrap();

        assert!(engine
            .is_path_trusted(ACCOUNT, Some("private/one"))
            .await
            .unwrap());
        assert!(
            !engine
                .is_path_trusted(ACCOUNT, Some("private/two"))
                .await
                .unwrap(),
            "a trusted note must not trust its neighbours"
        );
    }

    /// The refusal names what the user was looking at. "share this folder"
    /// when they clicked a note is the kind of message that makes people think
    /// the app did something else.
    #[tokio::test]
    async fn the_refusal_says_note_when_the_rule_is_a_note() {
        let engine = engine().await;
        let err = engine
            .upsert_folder_setting(ACCOUNT, "private/one", true, RuleKind::File)
            .await
            .unwrap_err();
        let EngineError::InvalidInput(message) = err else {
            panic!("expected invalid input");
        };
        assert!(message.contains("note"), "{message}");
        assert!(!message.contains("folder"), "{message}");
    }

    /// Withholding the folder still beats nothing, but a note's own share beats
    /// the folder. Unfiled stays refused at the seam, not only in the db.
    #[tokio::test]
    async fn an_unfiled_note_is_refused_however_much_is_shared() {
        let engine = engine().await;
        engine
            .set_folder_agent_readable(ACCOUNT, "work", Some(true), RuleKind::Folder)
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
            .set_folder_agent_readable(ACCOUNT, "work", Some(true), RuleKind::Folder)
            .await
            .unwrap();
        engine
            .set_folder_agent_readable(ACCOUNT, "private/one", Some(true), RuleKind::File)
            .await
            .unwrap();
        engine
            .set_folder_agent_readable(ACCOUNT, "private/two", Some(false), RuleKind::File)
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

    /// Auto-accept describes what happens to an agent's proposal. An agent that
    /// cannot see the folder cannot propose into it, so the setting would
    /// describe something that can never happen while reading, to the user, like
    /// a grant.
    #[tokio::test]
    async fn a_folder_cannot_be_trusted_before_it_is_shared() {
        let engine = engine().await;
        assert!(matches!(
            engine
                .upsert_folder_setting(ACCOUNT, "captures", true, RuleKind::Folder)
                .await,
            Err(EngineError::InvalidInput(_))
        ));

        engine
            .set_folder_agent_readable(ACCOUNT, "captures", Some(true), RuleKind::Folder)
            .await
            .unwrap();
        engine
            .upsert_folder_setting(ACCOUNT, "captures", true, RuleKind::Folder)
            .await
            .unwrap();
    }

    /// Inherited sharing counts: a child of a shared folder is readable, so it
    /// is trustable without a rule of its own.
    #[tokio::test]
    async fn a_child_of_a_shared_folder_can_be_trusted() {
        let engine = engine().await;
        engine
            .set_folder_agent_readable(ACCOUNT, "work", Some(true), RuleKind::Folder)
            .await
            .unwrap();
        engine
            .upsert_folder_setting(ACCOUNT, "work/inbox", true, RuleKind::Folder)
            .await
            .unwrap();
    }

    /// A withheld child is not readable however shared its parent is.
    #[tokio::test]
    async fn a_withheld_child_cannot_be_trusted() {
        let engine = engine().await;
        engine
            .set_folder_agent_readable(ACCOUNT, "work", Some(true), RuleKind::Folder)
            .await
            .unwrap();
        engine
            .set_folder_agent_readable(ACCOUNT, "work/salaries", Some(false), RuleKind::Folder)
            .await
            .unwrap();
        assert!(engine
            .upsert_folder_setting(ACCOUNT, "work/salaries", true, RuleKind::Folder)
            .await
            .is_err());
    }

    /// Unsharing a trusted folder takes it off the trusted list. A folder
    /// agents cannot see cannot stay trusted.
    #[tokio::test]
    async fn unsharing_a_trusted_folder_clears_trust() {
        let engine = engine().await;
        engine
            .set_folder_agent_readable(ACCOUNT, "captures", Some(true), RuleKind::Folder)
            .await
            .unwrap();
        engine
            .upsert_folder_setting(ACCOUNT, "captures", true, RuleKind::Folder)
            .await
            .unwrap();
        engine
            .set_folder_agent_readable(ACCOUNT, "captures", None, RuleKind::Folder)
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
            .set_folder_agent_readable(ACCOUNT, "work", Some(true), RuleKind::Folder)
            .await
            .unwrap();
        engine
            .upsert_folder_setting(ACCOUNT, "work", true, RuleKind::Folder)
            .await
            .unwrap();
        engine
            .upsert_folder_setting(ACCOUNT, "work/inbox", true, RuleKind::Folder)
            .await
            .unwrap();
        engine
            .set_folder_agent_readable(ACCOUNT, "work/inbox", Some(false), RuleKind::Folder)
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
            .set_folder_agent_readable(ACCOUNT, "captures", Some(true), RuleKind::Folder)
            .await
            .unwrap();
        engine
            .upsert_folder_setting(ACCOUNT, "captures", true, RuleKind::Folder)
            .await
            .unwrap();
        engine
            .set_folder_agent_readable(ACCOUNT, "captures", None, RuleKind::Folder)
            .await
            .unwrap();

        engine
            .upsert_folder_setting(ACCOUNT, "captures", false, RuleKind::Folder)
            .await
            .unwrap();
    }
}
