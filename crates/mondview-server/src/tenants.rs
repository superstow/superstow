//! The tenant map — the relay's composition root.
//!
//! Two planes, one process:
//!
//! - **Control plane**: one SQLite file for identity and billing. No note
//!   bodies. It answers two questions: does this account exist, and which
//!   account owns this pairing id.
//! - **Data plane**: one SQLite file per tenant under `tenants/`, holding
//!   that tenant's notes, pairings, proposals and relay state. Each open is
//!   one [`Engine`] plus the MCP adapter over it.
//!
//! The map hands a request the engine for the account that authenticated —
//! and **fails closed**: an account the control plane does not know, or one
//! whose file does not exist, gets no pool at all. An unknown `account_id`
//! is a refused request, never an empty vault, and never a file created on
//! demand. Only checkout (or the one-tenant dogfood equivalent) creates a
//! tenant file, next to the control-plane row that makes it real.
//!
//! Isolation is the file, not a `WHERE` clause: a query bug, a write stall,
//! a restore or an offboard touches one customer, not every customer. The
//! `account_id` column stays on every data-plane row as defence in depth,
//! in case a pool handle is ever pointed at the wrong file.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use dashmap::DashMap;
use mondview_db::DbPool;
use mondview_engine::Engine;
use mondview_mcp::McpState;

/// Everything a request needs once its account is known: the engine to run
/// writes through, and the MCP adapter to serve agents with. Built once per
/// tenant file and reused, so the MCP rate limiter's windows survive across
/// requests.
#[derive(Clone)]
pub struct TenantHandle {
    pub engine: Engine,
    pub mcp: McpState,
}

/// Identity edge + data-plane pool table. Cheap to clone.
#[derive(Clone)]
pub struct TenantMap {
    control: DbPool,
    dir: PathBuf,
    handles: Arc<DashMap<String, Arc<TenantHandle>>>,
    embedding_worker: Option<Arc<mondview_embeddings::EmbeddingWorker>>,
}

impl TenantMap {
    /// Open the control plane and prepare to serve tenant files from `dir`.
    /// Neither plane is read ahead of a request: handles are opened lazily,
    /// so adding a tenant (a control row plus an empty file) needs no restart.
    pub async fn open(
        control_url: &str,
        tenants_dir: impl Into<PathBuf>,
        embedding_worker: Option<Arc<mondview_embeddings::EmbeddingWorker>>,
    ) -> Result<Self, mondview_db::DbError> {
        let control = mondview_db::connect(control_url).await?;
        mondview_db::run_control_migrations(&control).await?;
        Ok(Self {
            control,
            dir: tenants_dir.into(),
            handles: Arc::new(DashMap::new()),
            embedding_worker,
        })
    }

    /// The control-plane pool. Identity, billing and the allowlist are
    /// answered here, never from a tenant file.
    pub fn control(&self) -> &DbPool {
        &self.control
    }

    /// The pairing half of the identity edge: which account owns this
    /// pairing id. `None` means unknown — fail closed, never go looking in
    /// tenant files.
    pub async fn pairing_account(&self, pairing_id: &str) -> Option<String> {
        mondview_db::control::pairing_account(&self.control, pairing_id)
            .await
            .ok()
            .flatten()
    }

    /// Record that a pairing belongs to an account. Provisioning calls this
    /// after the pairing row exists in the tenant file; this index is what
    /// makes the pairing live on the identity edge.
    pub async fn index_pairing(
        &self,
        pairing_id: &str,
        account_id: &str,
        created_at: &str,
    ) -> Result<(), mondview_db::DbError> {
        mondview_db::control::index_pairing(&self.control, pairing_id, account_id, created_at).await
    }

    /// The OAuth half of the identity edge: which account an immutable
    /// GitHub subject is allowlisted to. Consulted per request, so removing
    /// a row kills a live token's access on its next use.
    /// Forget a pairing's index row, when the pairing is revoked.
    pub async fn remove_pairing_index(&self, pairing_id: &str) -> Result<(), mondview_db::DbError> {
        mondview_db::control::remove_pairing_index(&self.control, pairing_id).await?;
        Ok(())
    }

    pub async fn allowlist_account(&self, subject: &str) -> Option<String> {
        mondview_db::control::allowlist_account(&self.control, subject)
            .await
            .ok()
            .flatten()
    }

    /// An account's provision credential, for the registration endpoint to
    /// verify. `None` means the account has none.
    pub async fn provision_credential(
        &self,
        account_id: &str,
    ) -> Option<mondview_db::control::ProvisionCredentialRow> {
        mondview_db::control::provision_credential(&self.control, account_id)
            .await
            .ok()
            .flatten()
    }

    /// The data plane: the handle for an account's tenant file, opening it if
    /// this is the first request since boot.
    ///
    /// Fails closed. Returns `None` — no pool, no file, no side effect — when
    /// the account is unknown to the control plane, when the id could not be
    /// a file name, or when the file does not exist. This is the seam a
    /// request crosses to reach somebody's vault, and the only door.
    pub async fn handle_for(&self, account_id: &str) -> Option<Arc<TenantHandle>> {
        if !is_safe_account_id(account_id) {
            return None;
        }
        if let Some(handle) = self.handles.get(account_id) {
            return Some(handle.clone());
        }
        if !mondview_db::control::account_exists(&self.control, account_id)
            .await
            .ok()?
        {
            return None;
        }
        let path = self.tenant_path(account_id);
        if !path.exists() {
            return None;
        }

        // `connect` creates missing files, so existence was checked above and
        // this open only ever succeeds for a file checkout already made.
        let pool = mondview_db::connect(&sqlite_url(&path)).await.ok()?;
        mondview_db::run_migrations(&pool).await.ok()?;
        let engine = Engine::without_sink(pool);
        // A mirror: this file holds only what the desktop pushed because it
        // was shared, so every read through MCP may read it.
        let mcp = McpState::from_engine_mirror(engine.clone(), self.embedding_worker.clone());
        let handle = Arc::new(TenantHandle { engine, mcp });

        // A concurrent first request may open the same file twice; both
        // engines are valid over it and the last handle inserted wins. The
        // loser's pool is dropped unused.
        self.handles.insert(account_id.to_string(), handle.clone());
        Some(handle)
    }

    /// Drop a cached handle, e.g. when the tenant is offboarded and its file
    /// deleted. Without this the cached engine keeps serving from the deleted
    /// file's pool until restart — offboarding must call it.
    pub fn evict(&self, account_id: &str) {
        self.handles.remove(account_id);
    }

    fn tenant_path(&self, account_id: &str) -> PathBuf {
        self.dir.join(format!("{account_id}.db"))
    }
}

/// Whether an account id can safely become a file name under `tenants/`.
///
/// Account ids arrive from the control plane — our own database — but the
/// file name is built from them, so the check is defence in depth against a
/// corrupted or hostile row rather than against untrusted input. Anything
/// outside letters, digits and dashes (including path separators and `..`)
/// is refused before a path is ever constructed. The operator CLI uses the
/// same check, so the operator path and the request path agree on the shape.
pub fn is_safe_account_id(account_id: &str) -> bool {
    !account_id.is_empty()
        && account_id.len() <= 64
        && account_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn sqlite_url(path: &Path) -> String {
    format!("sqlite://{}", path.display())
}

#[cfg(test)]
mod tests {
    use super::*;
    use mondview_db::control;

    const NOW: &str = "2026-09-07T00:00:00Z";

    async fn map_in(dir: &Path) -> TenantMap {
        let control_url = format!("sqlite://{}/control.db", dir.display());
        std::fs::create_dir_all(dir.join("tenants")).unwrap();
        let map = TenantMap::open(&control_url, dir.join("tenants"), None)
            .await
            .unwrap();
        control::insert_account(map.control(), "ACRN-REAL-0001", None, NOW)
            .await
            .unwrap();
        map
    }

    /// An account the control plane knows but with no file on disk gets no
    /// pool — and, critically, no file is created for it. The tenant file is
    /// checkout's job, never the request path's.
    #[tokio::test]
    async fn a_known_account_without_a_file_fails_closed() {
        let dir = tempfile::tempdir().unwrap();
        let map = map_in(dir.path()).await;

        let handle = map.handle_for("ACRN-REAL-0001").await;
        assert!(handle.is_none());
        assert!(
            !dir.path().join("tenants/ACRN-REAL-0001.db").exists(),
            "the request path must never create a tenant file"
        );
    }

    /// An unknown account id gets the same refusal, and `..` or a path
    /// separator in an id can never construct a path outside `tenants/`.
    #[tokio::test]
    async fn unsafe_or_unknown_account_ids_fail_closed() {
        let dir = tempfile::tempdir().unwrap();
        let map = map_in(dir.path()).await;

        for bad in ["ACRN-UNKNOWN-9999", "../escape", "", "a/b", "a\\b", "a.b"] {
            assert!(map.handle_for(bad).await.is_none(), "{bad} must refuse");
        }
        let created: Vec<_> = std::fs::read_dir(dir.path().join("tenants"))
            .unwrap()
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(
            created.is_empty(),
            "a failed lookup must not leave a file behind: {created:?}"
        );
    }

    /// A file that exists without a control row is not a tenant: a stray or
    /// restored file must not serve until the control plane knows the account.
    #[tokio::test]
    async fn a_file_without_a_control_row_is_not_a_tenant() {
        let dir = tempfile::tempdir().unwrap();
        let map = map_in(dir.path()).await;
        std::fs::create_dir_all(dir.path().join("tenants")).unwrap();
        let pool = mondview_db::connect(&sqlite_url(&dir.path().join("tenants/ACRN-STRAY-01.db")))
            .await
            .unwrap();
        mondview_db::run_migrations(&pool).await.unwrap();

        assert!(map.handle_for("ACRN-STRAY-01").await.is_none());
    }

    #[test]
    fn account_id_shape_is_filename_safe() {
        assert!(is_safe_account_id("ACRN-A3F2-7B7C-4D6E-2F2C"));
        assert!(!is_safe_account_id(""));
        assert!(!is_safe_account_id("with/slash"));
        assert!(!is_safe_account_id("with\\slash"));
        assert!(!is_safe_account_id(".."));
        assert!(!is_safe_account_id("sp ace"));
        assert!(!is_safe_account_id(&"x".repeat(65)));
    }
}
