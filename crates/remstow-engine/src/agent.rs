//! The agent-scoped read path.
//!
//! A paired agent sees the folders the user shared with it and nothing else.
//! This module is where that is true, and it is deliberately the *only* place:
//! putting the rule in the MCP tool layer would mean every tool written after
//! it has to remember, and the first one that forgets is a disclosure rather
//! than a bug. The engine already owns account scoping; agent scoping is the
//! same idea one level finer, so it lives beside it.
//!
//! [`AgentView`] is the whole surface. An adapter serving an agent holds one of
//! these instead of an `&Engine`, so an unfiltered read is not something it can
//! reach by accident. Reaching one requires going back to the engine
//! explicitly, which is visible in review.
//!
//! # Which deployment holds the data decides how scoping works
//!
//! Two shapes, named by [`AgentScope`]:
//!
//! - **The engine holds the whole vault** (desktop loopback, hosted server).
//!   The sharing rules decide what an agent sees — [`AgentScope::FolderRules`].
//! - **The engine is a mirror holding only what was shared** (the relay). The
//!   desktop enforced the rules before anything was pushed, so everything the
//!   mirror holds is readable and there are no rules to consult —
//!   [`AgentScope::Mirror`]. Absence is the guarantee; asking the mirror to
//!   re-derive sharing from a rules table it does not have would refuse every
//!   read and tell agents nothing is shared.
//!
//! # Refusal is not absence
//!
//! Listing and searching omit unshared notes silently; asking for one by id is
//! refused with [`EngineError::NotAuthorized`]. The two differ on purpose. A
//! filtered list tells an agent nothing it did not already know, but an
//! explicit id proves the caller already knew the note existed, so answering
//! "no such note" would be a lie rather than a boundary. It also gives the
//! agent something true to report: *I am not permitted to read that*, instead
//! of *your vault has nothing on that subject*.

use remstow_db::folder_settings::{self, AgentReadableRule, RuleKind};
use remstow_db::notes::NoteRow;
use remstow_db::snapshots::SnapshotRow;

use crate::error::{EngineError, EngineResult};
use crate::input::NoteQuery;
use crate::notes::RelatedNote;
use crate::Engine;

/// How an agent view decides what its account may read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentScope {
    /// The engine holds the whole account's vault, so the account's sharing
    /// rules decide what an agent sees. The desktop loopback and the hosted
    /// server.
    FolderRules,
    /// The engine is a mirror holding only what was shared: everything it
    /// holds is readable. The desktop enforced the sharing rules at push
    /// time; the mirror never receives an unshared note, so there is nothing
    /// here for rules to do.
    Mirror,
}

/// Notes an agent may read, plus how many were held back.
///
/// The count exists because of what an agent does with a listing: it reasons
/// over it and reports conclusions. Handed a silently-filtered list, it will say
/// the vault has nothing on a subject when the truth is that it was not shown.
/// A number is enough to keep it honest, and a number discloses only that an
/// unshared area exists, which the user already knows.
#[derive(Debug, Clone)]
pub struct ScopedNotes {
    pub rows: Vec<NoteRow>,
    /// How many rows the sharing rules removed. Never a path, title or body.
    pub withheld: usize,
}

/// What an agent is allowed to see, described to the agent itself.
///
/// Shared paths are safe to name: they are shared by definition, and an agent
/// that knows where it may write will not offer to write somewhere it cannot.
/// Withheld paths are counted and never named — the user knows they exist, so
/// the count tells the agent nothing new, while a path would be the disclosure
/// the whole feature is for.
///
/// Folders and individual notes are reported separately rather than merged into
/// one list. An agent that treats a note path as a folder would offer to file
/// new notes *inside* it, and the two answer different questions: "where may I
/// write" versus "what else may I read".
#[derive(Debug, Clone)]
pub struct SharingSummary {
    /// Folders explicitly shared with agents, shallowest first.
    pub readable_folders: Vec<String>,
    /// Individual notes shared with agents, sorted by path. These are readable
    /// but are not places to file anything: a note is not a folder.
    pub readable_files: Vec<String>,
    /// How many folders and notes are explicitly held back. Paths deliberately
    /// absent.
    pub excluded_folders: usize,
}

/// An engine handle scoped to one account **and** to what a paired agent may
/// read. Construct with [`Engine::as_agent`] (folder rules) or
/// [`Engine::as_mirror_agent`] (everything held).
///
/// Reads resolve the account's sharing rules on each call rather than caching
/// them for the view's lifetime. A stale permission is the one kind of
/// staleness this must not have: unsharing a folder has to take effect on the
/// next read, not on the next process restart. The lookup is one indexed query
/// over a table with a handful of rows per account.
pub struct AgentView<'a> {
    engine: &'a Engine,
    account_id: &'a str,
    scope: AgentScope,
}

impl Engine {
    /// Scope this engine to what a paired agent may read for `account_id`,
    /// decided by the account's sharing rules. The desktop loopback and the
    /// hosted server: the engine holds the whole vault.
    pub fn as_agent<'a>(&'a self, account_id: &'a str) -> AgentView<'a> {
        AgentView {
            engine: self,
            account_id,
            scope: AgentScope::FolderRules,
        }
    }

    /// Scope this engine for a **mirror** deployment that holds only what was
    /// shared. Everything it holds is readable: the desktop enforced the
    /// sharing rules before anything was pushed, and the mirror never
    /// receives an unshared note.
    pub fn as_mirror_agent<'a>(&'a self, account_id: &'a str) -> AgentView<'a> {
        AgentView {
            engine: self,
            account_id,
            scope: AgentScope::Mirror,
        }
    }
}

/// The top-level folder of a note path: `work/notes/x` is in `work`. A
/// mirror's sharing summary is derived from the paths it actually holds.
fn path_root(path: &str) -> String {
    path.split('/').next().unwrap_or(path).to_string()
}

impl<'a> AgentView<'a> {
    /// The account this view reads for. Writes still go through the engine, so
    /// adapters need the id back out.
    pub fn account_id(&self) -> &'a str {
        self.account_id
    }

    /// The engine underneath. Named so that stepping outside the agent scope is
    /// a deliberate, greppable act rather than something that reads like an
    /// ordinary call.
    pub fn engine_unscoped(&self) -> &'a Engine {
        self.engine
    }

    /// The pool behind the engine. Crate-internal: the scoped reads in this
    /// module and the push seam beside it both need it, and neither is a place
    /// an adapter should be reaching.
    pub(crate) fn db(&self) -> &remstow_db::DbPool {
        &self.engine.db
    }

    async fn rules(&self) -> EngineResult<Vec<AgentReadableRule>> {
        Ok(folder_settings::list_agent_readable_rules(&self.engine.db, self.account_id).await?)
    }

    /// Whether an agent may read notes at `path`. Exposed because the write
    /// side needs it too: proposing into a folder an agent cannot see would
    /// create a note it could never read back. A mirror holds only what was
    /// shared, so everything in it may be read.
    pub async fn may_read_path(&self, path: Option<&str>) -> EngineResult<bool> {
        if self.scope == AgentScope::Mirror {
            return Ok(true);
        }
        Ok(folder_settings::resolve_agent_readable(
            path,
            &self.rules().await?,
        ))
    }

    /// What this agent may see, in the terms it should report to the user.
    ///
    /// A mirror derives its answer from what it actually holds — the top-level
    /// folders of the notes it was sent — because there are no rules here to
    /// ask: the desktop decided at push time, and what arrived is what was
    /// shared. `can_read` on an empty mirror is then honestly false.
    pub async fn sharing_summary(&self) -> EngineResult<SharingSummary> {
        if self.scope == AgentScope::Mirror {
            // What the desktop said it shared, when it said so. Inferring this
            // from the notes the mirror holds makes a newly shared but EMPTY
            // folder invisible by construction: no notes under it, so nothing
            // to infer from, so an agent asking what it can see is told the
            // folder does not exist.
            if let Some(state) = remstow_db::relay::get(&self.engine.db, self.account_id).await? {
                if let Some(stored) = state.shared_folders.as_deref() {
                    if let Ok(mut folders) = serde_json::from_str::<Vec<String>>(stored) {
                        folders.sort();
                        folders.dedup();
                        return Ok(SharingSummary {
                            readable_folders: folders,
                            // A mirror is told what was shared as folder names;
                            // per-note shares arrive as the notes themselves.
                            readable_files: Vec::new(),
                            excluded_folders: 0,
                        });
                    }
                }
            }
            // Fallback for a mirror last written by a desktop that predates the
            // stored list: infer from what is actually held, as before.
            let rows = self.engine.list_notes(self.account_id, false).await?;
            let mut readable_folders: Vec<String> = rows
                .iter()
                .filter_map(|row| row.path.as_deref())
                .map(path_root)
                .collect();
            readable_folders.sort();
            readable_folders.dedup();
            return Ok(SharingSummary {
                readable_folders,
                readable_files: Vec::new(),
                excluded_folders: 0,
            });
        }
        let rules = self.rules().await?;
        let shared = |want: RuleKind| {
            let mut keys: Vec<String> = rules
                .iter()
                .filter(|rule| rule.agent_readable && rule.kind == want)
                .map(|rule| rule.folder_path.clone())
                .collect();
            keys.sort();
            keys
        };
        Ok(SharingSummary {
            excluded_folders: rules.iter().filter(|rule| !rule.agent_readable).count(),
            readable_folders: shared(RuleKind::Folder),
            readable_files: shared(RuleKind::File),
        })
    }

    /// Narrow rows to what the agent may read, keeping the count of what was
    /// removed. A mirror holds only what was shared, so nothing is removed
    /// and nothing is counted as withheld.
    fn scope_rows(&self, rows: Vec<NoteRow>, rules: &[AgentReadableRule]) -> ScopedNotes {
        if self.scope == AgentScope::Mirror {
            return ScopedNotes { rows, withheld: 0 };
        }
        let before = rows.len();
        let readable: Vec<NoteRow> = rows
            .into_iter()
            .filter(|row| folder_settings::resolve_agent_readable(row.path.as_deref(), rules))
            .collect();
        ScopedNotes {
            withheld: before - readable.len(),
            rows: readable,
        }
    }

    /* ───────────────────────── reads by id: refuse ───────────────────── */

    /// One note by id.
    ///
    /// `Ok(None)` means the note does not exist for this account.
    /// [`EngineError::NotAuthorized`] means it exists and is not shared — see
    /// the module note on why those are different answers.
    pub async fn get_note(&self, note_id: &str) -> EngineResult<Option<NoteRow>> {
        let Some(row) = self.engine.get_note(self.account_id, note_id).await? else {
            return Ok(None);
        };
        if !self.may_read_path(row.path.as_deref()).await? {
            return Err(EngineError::not_authorized(
                "that note is in a folder you have not been given access to",
            ));
        }
        Ok(Some(row))
    }

    /// The head snapshot of a note, refused on the same terms as the note.
    ///
    /// Present on the view even though every caller reaches it just after
    /// [`Self::get_note`], which has already refused. Relying on that ordering
    /// is the failure this module exists to prevent: the guard would live in
    /// the caller, and the next tool written would be one reordered line away
    /// from serving the body of a note it may not read.
    pub async fn get_head_snapshot(&self, note_id: &str) -> EngineResult<Option<SnapshotRow>> {
        self.get_note(note_id).await?;
        self.engine
            .get_head_snapshot(self.account_id, note_id)
            .await
    }

    /* ──────────────────────── reads in bulk: filter ──────────────────── */

    /// Every live note the agent may read.
    pub async fn list_notes(&self, include_deleted: bool) -> EngineResult<ScopedNotes> {
        let rules = self.rules().await?;
        let rows = self
            .engine
            .list_notes(self.account_id, include_deleted)
            .await?;
        Ok(self.scope_rows(rows, &rules))
    }

    /// Notes matching a composed filter, then narrowed to the shared set.
    pub async fn query_notes(&self, query: &NoteQuery) -> EngineResult<ScopedNotes> {
        let rules = self.rules().await?;
        let rows = self.engine.query_notes(self.account_id, query).await?;
        Ok(self.scope_rows(rows, &rules))
    }

    /// Batch-fetch by id. Unreadable ids are omitted rather than refused: a
    /// batch is a listing, and the caller supplied ids it got from one.
    pub async fn get_notes_by_ids(&self, note_ids: &[&str]) -> EngineResult<Vec<NoteRow>> {
        let rules = self.rules().await?;
        let rows = self
            .engine
            .get_notes_by_ids(self.account_id, note_ids)
            .await?;
        Ok(self.scope_rows(rows, &rules).rows)
    }

    /// Metadata search, narrowed to the shared set.
    ///
    /// The narrowing happens after the search, so a shared-set result can be
    /// pushed out of the window by unshared matches. That is a relevance cost,
    /// not a disclosure, and the alternative (pushing the folder rules into the
    /// FTS query) would put the boundary in the query planner rather than in
    /// one reviewable function.
    pub async fn search_notes(
        &self,
        query: &str,
        note_type: Option<&str>,
        limit: i64,
    ) -> EngineResult<ScopedNotes> {
        let rules = self.rules().await?;
        let rows = self
            .engine
            .search_notes(self.account_id, query, note_type, limit)
            .await?;
        Ok(self.scope_rows(rows, &rules))
    }

    /// Links and backlinks, narrowed to the shared set on both sides.
    ///
    /// The subject is checked first: relations of a note the agent may not read
    /// are not something it may enumerate, and returning them would leak the
    /// shape of the unshared area through its edges.
    pub async fn related_notes(
        &self,
        note_id: &str,
        include_links: bool,
        include_backlinks: bool,
        limit: i64,
    ) -> EngineResult<Vec<RelatedNote>> {
        self.get_note(note_id).await?;
        let rules = self.rules().await?;
        let related = self
            .engine
            .related_notes(
                self.account_id,
                note_id,
                include_links,
                include_backlinks,
                limit,
            )
            .await?;
        if self.scope == AgentScope::Mirror {
            return Ok(related);
        }
        Ok(related
            .into_iter()
            .filter(|r| folder_settings::resolve_agent_readable(r.note.path.as_deref(), &rules))
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use remstow_db::{
        accounts::{self, AccountRow},
        notes,
        pool::test_pool,
        AccountStatus, NoteType,
    };

    const ACCOUNT: &str = "ACRN-AGENT-VIEW-TEST-01";
    const NOW: &str = "2026-09-03T00:00:00Z";

    /// A vault with one shared folder, one folder withheld inside it, and one
    /// folder nobody ever mentioned. Notes are inserted directly: these tests
    /// are about the boundary, not about note creation, and going through the
    /// sealed create path would put crypto between the test and what it asserts.
    async fn vault() -> Engine {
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
                created_at: NOW.into(),
            },
        )
        .await
        .unwrap();

        for (id, path) in [
            ("note_shared_0000", Some("work")),
            ("note_shared_0001", Some("work/notes")),
            ("note_withheld_00", Some("work/salaries")),
            ("note_private_000", Some("personal/diary")),
            ("note_unfiled_000", None),
        ] {
            notes::insert(
                &engine.db,
                &NoteRow {
                    note_id: id.into(),
                    account_id: ACCOUNT.into(),
                    note_type: NoteType::new(NoteType::CAPTURE),
                    path: path.map(str::to_string),
                    frontmatter: "{}".into(),
                    structure: None,
                    created_at: NOW.into(),
                    updated_at: NOW.into(),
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

        folder_settings::set_agent_readable(
            &engine.db,
            ACCOUNT,
            "work",
            Some(true),
            RuleKind::Folder,
            NOW,
        )
        .await
        .unwrap();
        folder_settings::set_agent_readable(
            &engine.db,
            ACCOUNT,
            "work/salaries",
            Some(false),
            RuleKind::Folder,
            NOW,
        )
        .await
        .unwrap();
        engine
    }

    fn ids(rows: &[NoteRow]) -> Vec<&str> {
        rows.iter().map(|r| r.note_id.as_str()).collect()
    }

    /// The headline: a vault with nothing shared exposes nothing, which is what
    /// makes installing the app not itself a disclosure.
    #[tokio::test]
    async fn a_vault_with_no_shared_folders_exposes_nothing() {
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
                created_at: NOW.into(),
            },
        )
        .await
        .unwrap();
        notes::insert(
            &engine.db,
            &NoteRow {
                note_id: "note_lonely_0000".into(),
                account_id: ACCOUNT.into(),
                note_type: NoteType::new(NoteType::CAPTURE),
                path: Some("anywhere".into()),
                frontmatter: "{}".into(),
                structure: None,
                created_at: NOW.into(),
                updated_at: NOW.into(),
                deleted_at: None,
                origin_pairing_id: None,
                origin_model: None,
                origin_prompt_hint: None,
                origin_session_id: None,
            },
        )
        .await
        .unwrap();

        let agent = engine.as_agent(ACCOUNT);
        assert!(agent.list_notes(false).await.unwrap().rows.is_empty());
        assert!(agent
            .search_notes("anywhere", None, 50)
            .await
            .unwrap()
            .rows
            .is_empty());
        // And the note is genuinely there for its owner.
        assert_eq!(engine.list_notes(ACCOUNT, false).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn listing_omits_everything_not_shared() {
        let engine = vault().await;
        let scoped = engine.as_agent(ACCOUNT).list_notes(false).await.unwrap();
        assert_eq!(ids(&scoped.rows), ["note_shared_0000", "note_shared_0001"]);
        assert_eq!(scoped.withheld, 3, "an agent must know it was shown a part");
    }

    #[tokio::test]
    async fn search_omits_everything_not_shared() {
        let engine = vault().await;
        let scoped = engine
            .as_agent(ACCOUNT)
            .search_notes("salaries", None, 50)
            .await
            .unwrap();
        assert!(
            scoped.rows.is_empty(),
            "a withheld folder must not surface through search"
        );
    }

    /// A batch is a listing, so unreadable ids drop out rather than refusing
    /// the whole call.
    #[tokio::test]
    async fn a_batch_omits_unreadable_ids_rather_than_failing() {
        let engine = vault().await;
        let rows = engine
            .as_agent(ACCOUNT)
            .get_notes_by_ids(&["note_shared_0001", "note_withheld_00", "note_private_000"])
            .await
            .unwrap();
        assert_eq!(ids(&rows), ["note_shared_0001"]);
    }

    /// The case that distinguishes a boundary from a filtered list. An explicit
    /// id proves the caller already knew the note existed, so "no such note"
    /// would be a lie.
    #[tokio::test]
    async fn asking_for_an_unshared_note_by_id_is_refused_not_empty() {
        let engine = vault().await;
        let agent = engine.as_agent(ACCOUNT);

        assert!(matches!(
            agent.get_note("note_withheld_00").await,
            Err(EngineError::NotAuthorized(_))
        ));
        assert!(matches!(
            agent.get_note("note_private_000").await,
            Err(EngineError::NotAuthorized(_))
        ));
        // A note that genuinely does not exist still reads as absent.
        assert!(agent.get_note("note_nonexistent0").await.unwrap().is_none());
        // And a shared one comes back.
        assert!(agent.get_note("note_shared_0001").await.unwrap().is_some());
    }

    /// Inheritance and override, asserted through the read path rather than
    /// only through the resolver.
    #[tokio::test]
    async fn sharing_inherits_down_and_a_withheld_child_overrides_it() {
        let engine = vault().await;
        let agent = engine.as_agent(ACCOUNT);
        assert!(agent.get_note("note_shared_0001").await.unwrap().is_some());
        assert!(agent.get_note("note_withheld_00").await.is_err());
    }

    #[tokio::test]
    async fn an_unfiled_note_is_not_readable() {
        let engine = vault().await;
        assert!(engine
            .as_agent(ACCOUNT)
            .get_note("note_unfiled_000")
            .await
            .is_err());
    }

    /// Relations must not leak the shape of the unshared area through its
    /// edges, in either direction.
    #[tokio::test]
    async fn relations_of_an_unreadable_subject_are_refused() {
        let engine = vault().await;
        assert!(matches!(
            engine
                .as_agent(ACCOUNT)
                .related_notes("note_withheld_00", true, true, 50)
                .await,
            Err(EngineError::NotAuthorized(_))
        ));
    }

    /// The rule is about agents, not about visibility in general: the same
    /// reads from the user's own client return everything.
    #[tokio::test]
    async fn the_owner_still_sees_everything() {
        let engine = vault().await;
        let rows = engine.list_notes(ACCOUNT, false).await.unwrap();
        assert_eq!(rows.len(), 5);
        assert!(engine
            .get_note(ACCOUNT, "note_withheld_00")
            .await
            .unwrap()
            .is_some());
    }

    /// A body must be as unreachable as the note that holds it, without
    /// depending on the caller having asked for the note first.
    #[tokio::test]
    async fn a_head_snapshot_is_refused_on_the_same_terms_as_its_note() {
        let engine = vault().await;
        assert!(matches!(
            engine
                .as_agent(ACCOUNT)
                .get_head_snapshot("note_withheld_00")
                .await,
            Err(EngineError::NotAuthorized(_))
        ));
    }

    /// Unsharing has to take effect on the next read. A view that cached the
    /// rules for its lifetime would keep serving a folder the user had just
    /// withdrawn.
    #[tokio::test]
    async fn unsharing_takes_effect_on_the_next_read() {
        let engine = vault().await;
        let agent = engine.as_agent(ACCOUNT);
        assert_eq!(agent.list_notes(false).await.unwrap().rows.len(), 2);

        folder_settings::set_agent_readable(
            &engine.db,
            ACCOUNT,
            "work",
            Some(false),
            RuleKind::Folder,
            NOW,
        )
        .await
        .unwrap();

        assert!(agent.list_notes(false).await.unwrap().rows.is_empty());
        assert!(agent.get_note("note_shared_0001").await.is_err());
    }
}
