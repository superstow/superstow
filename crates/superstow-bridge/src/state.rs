//! What the bridge keeps between runs: its key pair, the server it talks to,
//! and, once approved, its token.
//!
//! One JSON file, readable only by the user (`0600` on Unix), written by
//! replacing it atomically so a crash mid-write cannot leave half a key. The
//! file holds the bridge's secret key and its token, which together let anyone
//! read the shared notes, so it is treated like an SSH private key.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{Deserialize, Serialize};
use superstow_crypto::bridge_wrap::{new_approval_secret, BridgeKeyPair};
use zeroize::Zeroizing;

#[derive(Debug, thiserror::Error)]
pub enum StateError {
    #[error("could not read or write the bridge state at {path}: {source}")]
    Io {
        path: PathBuf,
        source: std::io::Error,
    },
    #[error("the bridge state at {0} is damaged; delete it and connect again")]
    Corrupt(PathBuf),
}

/// A pairing request the bridge has made and not yet collected.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PendingRequest {
    pub request_id: String,
    pub poll_secret: String,
    pub expires_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct State {
    pub server: String,
    /// Base64url X25519 secret key.
    secret_key: String,
    #[serde(default)]
    pub pending: Option<PendingRequest>,
    /// `bridge_id.secret`, once approved.
    #[serde(default)]
    pub token: Option<String>,
    /// The account this bridge serves, bound on its first successful open.
    /// A file written before this field existed has none, and binds then.
    #[serde(default)]
    pub account_id: Option<String>,
    /// The id superstow gave this bridge on that account, recorded only once its
    /// session has opened there, so it never names a bridge on any other. Sent
    /// with a new request, so that only that account can approve it.
    #[serde(default)]
    pub bridge_id: Option<String>,
    /// `bridge_id` was read from the token of a file that kept none. That token may
    /// have come from another account and never been opened, so the id can say
    /// whose approval to wait for, but not that this bridge's account is gone.
    #[serde(default)]
    pub id_from_token: bool,
    /// The server said that account has been deleted. The next account to approve
    /// this bridge is then taken, as on a first connection.
    #[serde(default)]
    pub account_gone: bool,
    /// Bound, but the agent has not yet been told which account: kept on
    /// disk so a bridge that stops before its first tool result still says.
    #[serde(default)]
    pub notice_owed: bool,
    /// The highest shared key version this bridge has opened. A session
    /// below it is refused: the server is handing back a key a revoked
    /// bridge may still hold. A file written before this field existed has
    /// 0, and records the first key it opens.
    #[serde(default)]
    pub highest_key_version: u32,
    /// The highest version of the sealed rules for bridges this bridge has opened.
    /// An older copy served again could say a folder is still trusted, so one below
    /// it is read as no rules: everything waits for review.
    #[serde(default)]
    pub highest_rules_version: u32,
    /// What a wrap from the browser that approved this bridge is authenticated
    /// with. Given only to the browser, in the address's fragment. Made with the key
    /// pair and lasting as long, like the code it travels with: a request made again
    /// finds a page left open on the old link, and two runs read one file. A file
    /// written before this field existed has none: a waiting request is made again,
    /// and if it is approved already, every wrap is refused until the person approves
    /// the bridge again.
    #[serde(default)]
    pub approval_secret: Option<String>,
}

impl State {
    pub fn new(server: &str) -> Self {
        let pair = BridgeKeyPair::generate();
        Self {
            server: server.trim_end_matches('/').to_string(),
            secret_key: URL_SAFE_NO_PAD.encode(*pair.secret),
            pending: None,
            token: None,
            account_id: None,
            bridge_id: None,
            id_from_token: false,
            account_gone: false,
            notice_owed: false,
            highest_key_version: 0,
            highest_rules_version: 0,
            approval_secret: Some(new_approval_secret()),
        }
    }

    /// Whether `other` holds the same key pair: the same bridge, not a new one made
    /// after a `forget`.
    pub fn same_key_pair(&self, other: &State) -> bool {
        self.secret_key == other.secret_key
    }

    pub fn key_pair(&self) -> Result<BridgeKeyPair, StateError> {
        let bytes = Zeroizing::new(
            URL_SAFE_NO_PAD
                .decode(&self.secret_key)
                .map_err(|_| StateError::Corrupt(PathBuf::new()))?,
        );
        let secret: [u8; 32] = bytes
            .as_slice()
            .try_into()
            .map_err(|_| StateError::Corrupt(PathBuf::new()))?;
        Ok(BridgeKeyPair::from_secret(Zeroizing::new(secret)))
    }
}

/// Where the state file lives when neither `--home` nor
/// `$SUPERSTOW_BRIDGE_HOME` names a place (the command line reads both): the
/// platform's per-user config directory.
pub fn default_dir() -> PathBuf {
    if cfg!(windows) {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            return PathBuf::from(appdata).join("superstow-bridge");
        }
    }
    if cfg!(target_os = "macos") {
        if let Some(home) = std::env::var_os("HOME") {
            return PathBuf::from(home).join("Library/Application Support/superstow-bridge");
        }
    }
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
        .unwrap_or_else(|| PathBuf::from("."));
    base.join("superstow-bridge")
}

fn state_path(dir: &Path) -> PathBuf {
    dir.join("state.json")
}

pub fn load(dir: &Path) -> Result<Option<State>, StateError> {
    let path = state_path(dir);
    match fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|_| StateError::Corrupt(path)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(source) => Err(StateError::Io { path, source }),
    }
}

pub fn save(dir: &Path, state: &State) -> Result<(), StateError> {
    let io = |source| StateError::Io {
        path: dir.to_path_buf(),
        source,
    };
    // Only a directory this bridge makes is narrowed to its owner; one the
    // person pointed it at keeps the permissions they gave it.
    if !dir.exists() {
        fs::create_dir_all(dir).map_err(io)?;
        restrict_dir(dir).map_err(io)?;
    }
    let tmp = dir.join(format!("state.json.{}", std::process::id()));
    {
        let mut file = open_private(&tmp).map_err(io)?;
        file.write_all(&serde_json::to_vec_pretty(state).expect("state serialises"))
            .map_err(io)?;
        file.sync_all().map_err(io)?;
    }
    fs::rename(&tmp, state_path(dir)).map_err(io)
}

/// Forget the bridge entirely: its key, its token, its server. False when there
/// was none here.
pub fn remove(dir: &Path) -> Result<bool, StateError> {
    match fs::remove_file(state_path(dir)) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(source) => Err(StateError::Io {
            path: state_path(dir),
            source,
        }),
    }
}

#[cfg(unix)]
fn open_private(path: &Path) -> std::io::Result<fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)
}

#[cfg(not(unix))]
fn open_private(path: &Path) -> std::io::Result<fs::File> {
    fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(path)
}

#[cfg(unix)]
fn restrict_dir(dir: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
}

#[cfg(not(unix))]
fn restrict_dir(_dir: &Path) -> std::io::Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn state_round_trips_and_keeps_its_key() {
        let dir = tempfile::tempdir().unwrap();
        assert!(load(dir.path()).unwrap().is_none());
        let state = State::new("https://example.test/");
        assert_eq!(state.server, "https://example.test");
        save(dir.path(), &state).unwrap();
        let back = load(dir.path()).unwrap().unwrap();
        assert_eq!(
            back.key_pair().unwrap().public,
            state.key_pair().unwrap().public
        );
        assert!(remove(dir.path()).unwrap());
        assert!(!remove(dir.path()).unwrap(), "nothing left to forget");
        assert!(load(dir.path()).unwrap().is_none());
    }

    #[test]
    fn the_highest_key_version_round_trips() {
        let dir = tempfile::tempdir().unwrap();
        let mut state = State::new("https://example.test");
        state.highest_key_version = 3;
        save(dir.path(), &state).unwrap();
        assert_eq!(load(dir.path()).unwrap().unwrap().highest_key_version, 3);
    }

    /// A file from before accounts were bound and key versions recorded
    /// still loads, with neither.
    #[test]
    fn a_state_file_without_the_newer_fields_still_loads() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            state_path(dir.path()),
            br#"{ "server": "https://example.test", "secret_key": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "pending": null, "token": "pair_1.secret" }"#,
        )
        .unwrap();
        let old = load(dir.path()).unwrap().unwrap();
        assert_eq!(old.account_id, None);
        assert_eq!(old.highest_key_version, 0);
        assert_eq!(old.approval_secret, None);
        assert!(old.key_pair().is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn the_state_file_is_readable_only_by_its_owner() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        save(dir.path(), &State::new("https://example.test")).unwrap();
        let mode = fs::metadata(state_path(dir.path()))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    #[test]
    fn a_damaged_file_is_reported_not_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(state_path(dir.path()), b"{ not json").unwrap();
        assert!(matches!(load(dir.path()), Err(StateError::Corrupt(_))));
    }
}
