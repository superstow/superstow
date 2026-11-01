//! `remstow-bridge`: serves the notes you shared to your AI agents over MCP,
//! decrypting them on your own machine.
//!
//! Started by an agent's MCP client over stdio, for example:
//!
//! ```text
//! claude mcp add remstow -- remstow-bridge --server https://remstow.com
//! ```
//!
//! The first time a tool is called it asks the server to approve it, opens
//! your browser on the approval page, and tells the agent to wait. You confirm
//! the code in the browser; the next tool call works.

#![forbid(unsafe_code)]

mod api;
mod mcp;
mod state;
mod vault;

use std::path::PathBuf;
use std::process::ExitCode;
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use clap::{Parser, Subcommand};

use crate::api::{ApiError, Client, PollResult};
use crate::state::{PendingRequest, State};
use crate::vault::{Vault, VaultError};

/// Where the hosted remstow lives, unless told otherwise.
const DEFAULT_SERVER: &str = "https://remstow.com";

#[derive(Parser)]
#[command(
    name = "remstow-bridge",
    version,
    about = "Serve your shared remstow notes to AI agents over MCP"
)]
struct Cli {
    /// The remstow server (the address you open the web app at).
    #[arg(long, env = "REMSTOW_SERVER", global = true)]
    server: Option<String>,
    /// What this bridge is called in your list of bridges.
    #[arg(long, global = true)]
    label: Option<String>,
    /// Where the bridge keeps its key and token.
    #[arg(long, env = "REMSTOW_BRIDGE_HOME", global = true)]
    home: Option<PathBuf>,
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Subcommand)]
enum Command {
    /// Serve MCP over stdio (what an agent runs). The default.
    Stdio,
    /// Approve this bridge now, waiting in the terminal.
    Connect,
    /// Say whether this bridge is approved, and where it points.
    Status,
    /// Forget this bridge's key and token. Revoke it in the web app too.
    Forget,
}

fn default_label() -> String {
    std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .ok()
        .or_else(|| {
            std::fs::read_to_string("/etc/hostname")
                .ok()
                .map(|s| s.trim().to_string())
        })
        .filter(|s| !s.is_empty())
        .map(|h| format!("bridge on {h}"))
        .unwrap_or_else(|| "bridge".into())
        .chars()
        .take(64)
        .collect()
}

/// Open a URL in the default browser, best effort. The URL is passed as one
/// argument, never through a shell.
///
/// The link is always printed to stderr as well. On a machine with no display
/// (a server over SSH) `xdg-open` can start and exit having opened nothing, so
/// a spawn that succeeds proves nothing. The opener's own output is discarded:
/// in stdio mode this process's stdout is the MCP channel, and a stray line on
/// it would corrupt the protocol.
fn open_browser(url: &str) {
    use std::process::{Command, Stdio};
    eprintln!("Open this address to approve the bridge: {url}");
    let mut command = if cfg!(target_os = "macos") {
        let mut c = Command::new("open");
        c.arg(url);
        c
    } else if cfg!(windows) {
        let mut c = Command::new("rundll32");
        c.args(["url.dll,FileProtocolHandler", url]);
        c
    } else {
        let mut c = Command::new("xdg-open");
        c.arg(url);
        c
    };
    let _ = command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
}

/// What the agent is told while the bridge waits. No code and no link: those
/// go to stderr and the browser, where only the user sees them.
const AWAITING_APPROVAL: &str = "This bridge is not approved yet. Ask the user to approve it in \
the browser window that opened, checking the code against the one this bridge printed, then try again.";

/// The bridge as an MCP backend: approved and opened, or on its way there.
struct Live {
    dir: PathBuf,
    state: State,
    label: String,
    vault: Option<Vault>,
    last_poll: Option<Instant>,
    /// Opens the approval page; tests pass one that opens nothing.
    open: fn(&str),
}

impl Live {
    fn approval_url(&self, fingerprint: &str) -> String {
        format!("{}/connect?code={fingerprint}", self.state.server)
    }

    fn save(&self) -> Result<(), String> {
        state::save(&self.dir, &self.state).map_err(|e| e.to_string())
    }

    /// Make a new approval request and open the browser on it.
    fn request(&mut self) -> Result<String, String> {
        let client = Client::new(&self.state.server, None).map_err(|e| e.to_string())?;
        let pair = self.state.key_pair().map_err(|e| e.to_string())?;
        let created = client
            .create_request(&URL_SAFE_NO_PAD.encode(pair.public), &self.label)
            .map_err(|e| e.to_string())?;
        // The code comes from this bridge's own key, never from the server's
        // answer: a server that registered its own key would hand back that
        // key's code, and the person would approve the server.
        let fingerprint = remstow_crypto::bridge_wrap::fingerprint(&pair.public);
        if created.fingerprint != fingerprint {
            return Err(
                "The server answered with a code for a different key. Not connecting.".into(),
            );
        }
        self.state.pending = Some(PendingRequest {
            request_id: created.request_id,
            poll_secret: created.poll_secret,
            expires_at: created.expires_at,
        });
        self.save()?;
        let url = self.approval_url(&fingerprint);
        (self.open)(&url);
        eprintln!("The code to check on that page: {fingerprint}");
        // The code stays out of the tool result: the agent, its provider and
        // anything steering it would see it, and anyone holding it can
        // approve this bridge onto their own account.
        Ok(AWAITING_APPROVAL.into())
    }

    /// One step towards an opened vault.
    fn advance(&mut self) -> Result<(), String> {
        if let Some(token) = self.state.token.clone() {
            let client = Client::new(&self.state.server, Some(token)).map_err(|e| e.to_string())?;
            let pair = self.state.key_pair().map_err(|e| e.to_string())?;
            return match Vault::open(
                client,
                &pair,
                self.state.account_id.as_deref(),
                self.state.highest_key_version,
            ) {
                Ok(v) => {
                    eprintln!("remstow-bridge: connected to account {}", v.account_hint());
                    let mut changed = false;
                    if self.state.account_id.is_none() {
                        self.state.account_id = Some(v.account_id().to_string());
                        self.state.notice_owed = true;
                        changed = true;
                    }
                    if v.key_version() > self.state.highest_key_version {
                        self.state.highest_key_version = v.key_version();
                        changed = true;
                    }
                    if changed {
                        self.save()?;
                    }
                    self.vault = Some(v);
                    Ok(())
                }
                Err(VaultError::Api(ApiError::Unauthorised)) => {
                    // Revoked in the web app. Start again rather than retry
                    // forever, with a new key pair: whatever made someone
                    // revoke this bridge may have exposed the old one.
                    // It stays bound to its account: a new approval from
                    // anyone else is refused too. It keeps the highest key it
                    // opened: that account's versions only go up.
                    let account_id = self.state.account_id.take();
                    let highest = self.state.highest_key_version;
                    self.state = State::new(&self.state.server);
                    self.state.account_id = account_id;
                    self.state.highest_key_version = highest;
                    self.save()?;
                    Err(format!(
                        "This bridge was disconnected in remstow. {}",
                        self.request()?
                    ))
                }
                Err(e) => Err(e.to_string()),
            };
        }
        let Some(pending) = self.state.pending.clone() else {
            return Err(self.request()?);
        };
        // Do not poll on every call of a burst.
        if self
            .last_poll
            .is_some_and(|t| t.elapsed() < Duration::from_secs(2))
        {
            return Err("Still waiting for approval in the browser.".into());
        }
        self.last_poll = Some(Instant::now());
        let client = Client::new(&self.state.server, None).map_err(|e| e.to_string())?;
        match client.poll_request(&pending.request_id, &pending.poll_secret) {
            Ok(PollResult::Approved { token }) => {
                self.state.token = Some(token);
                self.state.pending = None;
                self.save()?;
                self.advance()
            }
            Ok(PollResult::Pending) => Err(AWAITING_APPROVAL.into()),
            Ok(PollResult::Denied) => {
                self.state.pending = None;
                self.save()?;
                Err("The approval was declined in the browser.".into())
            }
            // Expired, gone, or collected by a response this bridge never got
            // (a crash, a dropped connection): ask again rather than loop.
            Ok(PollResult::Expired)
            | Err(ApiError::NotFound)
            | Err(ApiError::Server { status: 409, .. }) => {
                self.state.pending = None;
                Err(self.request()?)
            }
            Err(e) => Err(e.to_string()),
        }
    }
}

impl mcp::Backend for Live {
    fn reset(&mut self) {
        self.vault = None;
    }

    /// Which account a newly bound bridge joined, once, ahead of the next
    /// successful tool result.
    fn take_notice(&mut self) -> Option<String> {
        if !self.state.notice_owed {
            return None;
        }
        let notice = format!(
            "This bridge is now connected to remstow account {} as \"{}\". \
             Tell the user, so they can check it is their account.",
            self.vault.as_ref()?.account_hint(),
            self.label
        );
        self.state.notice_owed = false;
        // A failed save only means the notice is shown again next run.
        let _ = self.save();
        Some(notice)
    }

    fn vault(&mut self) -> Result<&mut Vault, String> {
        if self.vault.is_none() {
            self.advance()?;
        }
        self.vault
            .as_mut()
            .ok_or_else(|| "The bridge is not ready.".to_string())
    }
}

fn load_or_create(dir: &std::path::Path, server: Option<&str>) -> Result<State, String> {
    let existing = state::load(dir).map_err(|e| e.to_string())?;
    let server = server.map(str::to_string);
    let state = match existing {
        // A different server is a different account: start fresh.
        Some(s)
            if server
                .as_deref()
                .is_none_or(|w| w.trim_end_matches('/') == s.server) =>
        {
            s
        }
        _ => State::new(server.as_deref().unwrap_or(DEFAULT_SERVER)),
    };
    api::check_server(&state.server).map_err(|e| e.to_string())?;
    state::save(dir, &state).map_err(|e| e.to_string())?;
    Ok(state)
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    let dir = cli.home.clone().unwrap_or_else(state::default_dir);
    let label = cli.label.clone().unwrap_or_else(default_label);

    if matches!(cli.command, Some(Command::Forget)) {
        return match state::remove(&dir) {
            Ok(()) => {
                eprintln!("Forgotten. Revoke it in the web app too, under Settings, Agents.");
                ExitCode::SUCCESS
            }
            Err(e) => {
                eprintln!("{e}");
                ExitCode::FAILURE
            }
        };
    }

    let state = match load_or_create(&dir, cli.server.as_deref()) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::FAILURE;
        }
    };
    let mut live = Live {
        dir,
        state,
        label,
        vault: None,
        last_poll: None,
        open: open_browser,
    };

    match cli.command {
        Some(Command::Status) => {
            let approved = live.state.token.is_some();
            eprintln!(
                "server: {}\nstate: {}\napproved: {}",
                live.state.server,
                live.dir.display(),
                if approved { "yes" } else { "no" }
            );
            ExitCode::SUCCESS
        }
        Some(Command::Connect) => {
            let deadline = Instant::now() + Duration::from_secs(10 * 60);
            loop {
                match live.advance() {
                    Ok(()) => {
                        eprintln!(
                            "Approved. Agents can now reach your shared notes through this bridge."
                        );
                        return ExitCode::SUCCESS;
                    }
                    Err(message) => {
                        eprintln!("{message}");
                        if Instant::now() > deadline || message.contains("declined") {
                            return ExitCode::FAILURE;
                        }
                        std::thread::sleep(Duration::from_secs(3));
                    }
                }
            }
        }
        Some(Command::Stdio) | None => match mcp::serve(&mut live) {
            Ok(()) => ExitCode::SUCCESS,
            Err(e) => {
                eprintln!("{e}");
                ExitCode::FAILURE
            }
        },
        Some(Command::Forget) => unreachable!("handled above"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// The approval code is not secret from the agent, so it must not be
    /// put in front of the agent: anyone it leaks to could approve first.
    #[test]
    fn the_agent_is_never_handed_the_approval_code() {
        let dir = tempfile::tempdir().unwrap();
        let mut state = State::new("http://127.0.0.1:1");
        let code = remstow_crypto::bridge_wrap::fingerprint(&state.key_pair().unwrap().public);
        state.server = api::fake::serve(vec![
            (
                "POST",
                "/bridge/requests".into(),
                json!({ "request_id": "breq_1", "poll_secret": "s", "fingerprint": code,
                        "expires_at": "2099-01-01T00:00:00Z" })
                .to_string(),
            ),
            (
                "POST",
                "/bridge/requests/breq_1/poll".into(),
                json!({ "status": "pending" }).to_string(),
            ),
        ]);
        let mut live = Live {
            dir: dir.path().to_path_buf(),
            state,
            label: "test laptop".into(),
            vault: None,
            last_poll: None,
            open: |_| {},
        };
        let asked = live.advance().unwrap_err();
        assert!(asked.contains("approve"), "{asked}");
        assert!(
            !asked.contains(&code),
            "the request step showed the code: {asked}"
        );
        let waiting = live.advance().unwrap_err();
        assert!(
            !waiting.contains(&code),
            "the waiting step showed the code: {waiting}"
        );
    }

    /// A fake server whose `/bridge/session` hands `pair` the shared key for
    /// `account_id`.
    fn serve_session(
        pair: &remstow_crypto::bridge_wrap::BridgeKeyPair,
        account_id: &str,
    ) -> String {
        serve_session_at(pair, account_id, 1)
    }

    /// As `serve_session`, at shared key `version`.
    fn serve_session_at(
        pair: &remstow_crypto::bridge_wrap::BridgeKeyPair,
        account_id: &str,
        version: u32,
    ) -> String {
        let wrap = remstow_crypto::bridge_wrap::seal_to(
            &pair.public,
            &[7; 32],
            &remstow_crypto::ad_for_bridge_wrap(account_id, version),
        )
        .unwrap();
        api::fake::serve(vec![(
            "GET",
            "/bridge/session".into(),
            json!({ "bridge_id": "pair_1", "account_id": account_id,
                    "shared_key_version": version, "wrapped_shared_key": wrap })
            .to_string(),
        )])
    }

    fn live(dir: &std::path::Path, state: State) -> Live {
        Live {
            dir: dir.to_path_buf(),
            state,
            label: "test laptop".into(),
            vault: None,
            last_poll: None,
            open: |_| {},
        }
    }

    /// An approved bridge with no account yet (new, or from an older state
    /// file) binds to the account it opens, saves it, and says so once.
    #[test]
    fn the_first_open_binds_the_account_and_says_which() {
        let dir = tempfile::tempdir().unwrap();
        let mut state = State::new("http://127.0.0.1:1");
        state.server = serve_session(&state.key_pair().unwrap(), "acct_0000wxyz");
        state.token = Some("pair_1.secret".into());
        let mut live = live(dir.path(), state);
        live.advance().unwrap();
        assert_eq!(live.state.account_id.as_deref(), Some("acct_0000wxyz"));
        let saved = state::load(dir.path()).unwrap().unwrap();
        assert_eq!(saved.account_id.as_deref(), Some("acct_0000wxyz"));
        let notice = mcp::Backend::take_notice(&mut live).unwrap();
        assert!(
            notice.contains("wxyz") && notice.contains("test laptop"),
            "{notice}"
        );
        assert!(mcp::Backend::take_notice(&mut live).is_none());
    }

    /// The notice is the person's one chance to see which account a bridge
    /// joined, so a bridge that binds and then stops before any tool result
    /// has shown it still owes it on its next run.
    #[test]
    fn the_account_notice_survives_a_restart_until_shown() {
        let dir = tempfile::tempdir().unwrap();
        let mut state = State::new("http://127.0.0.1:1");
        state.server = serve_session(&state.key_pair().unwrap(), "acct_0000wxyz");
        state.token = Some("pair_1.secret".into());
        live(dir.path(), state).advance().unwrap();

        let mut again = live(dir.path(), state::load(dir.path()).unwrap().unwrap());
        again.advance().unwrap();
        let notice = mcp::Backend::take_notice(&mut again).expect("still owed");
        assert!(notice.contains("wxyz"), "{notice}");

        let mut third = live(dir.path(), state::load(dir.path()).unwrap().unwrap());
        third.advance().unwrap();
        assert!(mcp::Backend::take_notice(&mut third).is_none());
    }

    /// The highest key a bridge has opened survives a restart, so a server
    /// that goes back to an older wrap after a rotation is refused then too.
    #[test]
    fn a_bridge_refuses_an_older_key_than_it_has_used() {
        let dir = tempfile::tempdir().unwrap();
        let mut state = State::new("http://127.0.0.1:1");
        let pair = state.key_pair().unwrap();
        state.server = serve_session_at(&pair, "acct_0000wxyz", 2);
        state.token = Some("pair_1.secret".into());
        live(dir.path(), state).advance().unwrap();
        let mut saved = state::load(dir.path()).unwrap().unwrap();
        assert_eq!(saved.highest_key_version, 2);

        saved.server = serve_session_at(&pair, "acct_0000wxyz", 1);
        let mut again = live(dir.path(), saved);
        let refused = again.advance().unwrap_err();
        assert!(refused.contains("older shared key"), "{refused}");
        assert!(again.vault.is_none());
    }

    /// A revoke starts the bridge again with a new key pair, but not below
    /// the key it had opened: the account's versions only go up.
    #[test]
    fn a_revoked_bridge_keeps_the_highest_key_it_opened() {
        let dir = tempfile::tempdir().unwrap();
        let mut state = State::new("http://127.0.0.1:1");
        state.server = api::fake::serve_status(vec![(
            "GET",
            "/bridge/session".into(),
            "401 Unauthorized",
            json!({ "code": "unauthorised", "message": "revoked" }).to_string(),
        )]);
        state.token = Some("pair_1.secret".into());
        state.account_id = Some("acct_0000wxyz".into());
        state.highest_key_version = 3;
        live(dir.path(), state).advance().unwrap_err();
        let saved = state::load(dir.path()).unwrap().unwrap();
        assert_eq!(saved.token, None, "the revoke reset ran");
        assert_eq!(saved.highest_key_version, 3);
    }

    /// A bridge bound to one account refuses a session for another, so a
    /// re-approval from someone else's browser cannot take it over.
    #[test]
    fn a_bound_bridge_refuses_a_session_for_another_account() {
        let dir = tempfile::tempdir().unwrap();
        let mut state = State::new("http://127.0.0.1:1");
        state.server = serve_session(&state.key_pair().unwrap(), "acct_0000them");
        state.token = Some("pair_1.secret".into());
        state.account_id = Some("acct_00000mine".into());
        let mut live = live(dir.path(), state);
        let refused = live.advance().unwrap_err();
        assert!(refused.contains("forget"), "{refused}");
        assert!(live.vault.is_none());
        assert_eq!(live.state.account_id.as_deref(), Some("acct_00000mine"));
    }

    /// A state file written by an approved bridge before accounts were bound
    /// (a token, no `account_id`) still opens, and binds on that open.
    #[test]
    fn an_approved_state_file_from_before_binding_opens_and_binds() {
        use zeroize::Zeroizing;

        let dir = tempfile::tempdir().unwrap();
        let secret = [9u8; 32];
        let pair = remstow_crypto::bridge_wrap::BridgeKeyPair::from_secret(Zeroizing::new(secret));
        let server = serve_session(&pair, "acct_0000wxyz");
        std::fs::write(
            dir.path().join("state.json"),
            json!({ "server": server, "secret_key": URL_SAFE_NO_PAD.encode(secret),
                    "pending": null, "token": "pair_1.secret" })
            .to_string(),
        )
        .unwrap();
        let old = state::load(dir.path()).unwrap().unwrap();
        assert_eq!(old.token.as_deref(), Some("pair_1.secret"));
        assert_eq!(old.account_id, None);
        let mut live = live(dir.path(), old);
        live.advance().unwrap();
        assert!(live.vault.is_some());
        let saved = state::load(dir.path()).unwrap().unwrap();
        assert_eq!(saved.account_id.as_deref(), Some("acct_0000wxyz"));
        assert_eq!(saved.token.as_deref(), Some("pair_1.secret"));
    }
}
