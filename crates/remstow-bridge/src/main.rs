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

use std::io::IsTerminal;
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use clap::{Parser, Subcommand};
use remstow_crypto::bridge_wrap::{approval_code, fingerprint, new_approval_secret};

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
/// The opener's own output is discarded: in stdio mode this process's stdout is
/// the MCP channel, and a stray line on it would corrupt the protocol.
fn open_browser(url: &str) {
    use std::process::{Command, Stdio};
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

/// Say how to approve this bridge. On a machine with no display (a server over
/// SSH) `xdg-open` can start and exit having opened nothing, so the link is shown
/// as well, to a terminal only. An agent's MCP client keeps this process's stderr
/// in its logs, and the approval secret in the link goes in no log: there the
/// person is sent to a terminal for it.
fn show_approval(url: &str, code: &str, typed: &str) {
    let to_terminal = std::io::stderr().is_terminal();
    for line in approval_lines(url, code, typed, to_terminal) {
        eprintln!("{line}");
    }
}

fn approval_lines(url: &str, code: &str, typed: &str, to_terminal: bool) -> Vec<String> {
    if to_terminal {
        vec![
            format!("Open this address to approve the bridge: {url}"),
            format!("The short code to check on that page: {code}"),
            format!("If the address will not open, type this whole code on the page: {typed}"),
        ]
    } else {
        vec![
            format!("The short code to check on the page that opened: {code}"),
            "If no page opened, run `remstow-bridge connect` in a terminal for the address.".into(),
        ]
    }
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
    /// The secret goes after the `#`, which a browser never sends to any server,
    /// and nowhere else in the address.
    fn approval_url(&self, fingerprint: &str, secret: &str) -> String {
        format!(
            "{}/connect?code={fingerprint}#s={secret}",
            self.state.server
        )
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
        let fingerprint = fingerprint(&pair.public);
        if created.fingerprint != fingerprint {
            return Err(
                "The server answered with a code for a different key. Not connecting.".into(),
            );
        }
        let secret = self
            .state
            .approval_secret
            .get_or_insert_with(new_approval_secret)
            .clone();
        self.state.pending = Some(PendingRequest {
            request_id: created.request_id,
            poll_secret: created.poll_secret,
            expires_at: created.expires_at,
        });
        self.save()?;
        let url = self.approval_url(&fingerprint, &secret);
        (self.open)(&url);
        show_approval(&url, &fingerprint, &approval_code(&fingerprint, &secret));
        // The code stays out of the tool result: the agent, its provider and
        // anything steering it would see it, and anyone holding it can
        // approve this bridge onto their own account.
        Ok(AWAITING_APPROVAL.into())
    }

    /// How to approve a request already waiting, if one is: the address, the code
    /// and the whole code.
    fn pending_approval(&self) -> Result<Option<(String, String, String)>, String> {
        let (None, Some(_), Some(secret)) = (
            &self.state.token,
            &self.state.pending,
            &self.state.approval_secret,
        ) else {
            return Ok(None);
        };
        let pair = self.state.key_pair().map_err(|e| e.to_string())?;
        let code = fingerprint(&pair.public);
        let typed = approval_code(&code, secret);
        Ok(Some((self.approval_url(&code, secret), code, typed)))
    }

    /// For `connect`: an agent's bridge may have made the request with no terminal
    /// to show the address on.
    fn show_pending(&self) -> Result<(), String> {
        if let Some((url, code, typed)) = self.pending_approval()? {
            show_approval(&url, &code, &typed);
        }
        Ok(())
    }

    /// What another run of this bridge has saved, for this server. It may have got
    /// further: `connect` in a terminal while an agent's is running, or two agents
    /// sharing one home. Saved over, its approval would be lost.
    fn saved_here(&self) -> Result<Option<State>, String> {
        Ok(state::load(&self.dir)
            .map_err(|e| e.to_string())?
            .filter(|saved| saved.server == self.state.server))
    }

    fn reread(&mut self) -> Result<(), String> {
        if self.state.token.is_none() {
            if let Some(saved) = self.saved_here()? {
                self.state = saved;
            }
        }
        Ok(())
    }

    /// One step towards an opened vault.
    fn advance(&mut self) -> Result<(), String> {
        self.reread()?;
        if let Some(token) = self.state.token.clone() {
            let client = Client::new(&self.state.server, Some(token)).map_err(|e| e.to_string())?;
            let pair = self.state.key_pair().map_err(|e| e.to_string())?;
            return match Vault::open(
                client,
                &pair,
                self.state.account_id.as_deref(),
                self.state.highest_key_version,
                self.state.approval_secret.as_deref(),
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
                    // This token is gone. Another run may have started over already,
                    // and what it saved is not this token's to wipe.
                    if let Some(saved) = self.saved_here()? {
                        if saved.token != self.state.token {
                            self.state = saved;
                            return self.advance();
                        }
                    }
                    // Revoked in the web app. Start again rather than retry
                    // forever, with a new key pair: whatever made someone
                    // revoke this bridge may have exposed the old one.
                    // It stays bound to its account: a new approval from
                    // anyone else is refused too. It keeps the highest key it
                    // opened: that account's versions only go up. Its approval
                    // secret goes with the old key pair.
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
        // A request from before approval secrets could only end in a bridge that
        // refuses every wrap, so it is made again.
        let pending = self.state.pending.clone();
        let Some(pending) = pending.filter(|_| self.state.approval_secret.is_some()) else {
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
                // Collected by another run, if it has saved by now.
                self.reread()?;
                if self.state.token.is_some() {
                    return self.advance();
                }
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
            if let Err(message) = live.show_pending() {
                eprintln!("{message}");
                return ExitCode::FAILURE;
            }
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
        let code = fingerprint(&state.key_pair().unwrap().public);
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
        let wrap = vault::tests::wrap_for(pair, account_id, version);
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
        state.approval_secret = Some(vault::tests::APPROVED.into());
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
        state.approval_secret = Some(vault::tests::APPROVED.into());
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
        state.approval_secret = Some(vault::tests::APPROVED.into());
        live(dir.path(), state).advance().unwrap();
        let mut saved = state::load(dir.path()).unwrap().unwrap();
        assert_eq!(saved.highest_key_version, 2);

        saved.server = serve_session_at(&pair, "acct_0000wxyz", 1);
        let mut again = live(dir.path(), saved);
        let refused = again.advance().unwrap_err();
        assert!(refused.contains("older shared key"), "{refused}");
        assert!(again.vault.is_none());
    }

    /// A forged wrap at the top version moves nothing: the mark is recorded only
    /// from wraps that verify, so an honest session opens straight after.
    #[test]
    fn a_bad_tag_does_not_move_the_highest_key_version() {
        let dir = tempfile::tempdir().unwrap();
        let mut state = State::new("https://127.0.0.1:1");
        let pair = state.key_pair().unwrap();
        let forged = remstow_crypto::bridge_wrap::seal_to(
            &pair.public,
            &[7; 64],
            &remstow_crypto::ad_for_bridge_wrap("acct_0000wxyz", u32::MAX),
        )
        .unwrap();
        state.server = api::fake::serve(vec![(
            "GET",
            "/bridge/session".into(),
            json!({ "bridge_id": "pair_1", "account_id": "acct_0000wxyz",
                    "shared_key_version": u32::MAX, "wrapped_shared_key": forged })
            .to_string(),
        )]);
        state.token = Some("pair_1.secret".into());
        state.approval_secret = Some(vault::tests::APPROVED.into());
        state.highest_key_version = 2;
        let mut first = live(dir.path(), state);
        let refused = first.advance().unwrap_err();
        assert!(refused.contains("approve it"), "{refused}");
        assert!(first.vault.is_none());
        assert_eq!(first.state.highest_key_version, 2);
        // Nor did a forged session bind the account.
        assert_eq!(first.state.account_id, None);

        let mut saved = first.state.clone();
        saved.server = serve_session_at(&pair, "acct_0000wxyz", 2);
        let mut honest = live(dir.path(), saved);
        honest.advance().unwrap();
        assert!(honest.vault.is_some());
        assert_eq!(honest.state.highest_key_version, 2);
    }

    /// A real key at a lower version than the bridge has opened, as a restored
    /// server serves one, is refused, and the message says what to do.
    #[test]
    fn the_older_key_refusal_names_the_way_out() {
        let dir = tempfile::tempdir().unwrap();
        let mut state = State::new("https://127.0.0.1:1");
        state.server = serve_session_at(&state.key_pair().unwrap(), "acct_0000wxyz", 1);
        state.token = Some("pair_1.secret".into());
        state.approval_secret = Some(vault::tests::APPROVED.into());
        state.highest_key_version = 5;
        let refused = live(dir.path(), state).advance().unwrap_err();
        assert!(refused.contains("remstow-bridge forget"), "{refused}");
    }

    /// A bridge connected before approval secrets existed: what it says, and that
    /// the way out it names is the one that works. A Disconnect in the web app
    /// answers 401, which starts it over with a new request and a secret.
    #[test]
    fn a_bridge_approved_before_secrets_says_to_approve_it_again() {
        let dir = tempfile::tempdir().unwrap();
        let mut state = State::new("https://127.0.0.1:1");
        state.server = serve_session(&state.key_pair().unwrap(), "acct_0000wxyz");
        state.token = Some("pair_1.secret".into());
        state.approval_secret = None;
        state.account_id = Some("acct_0000wxyz".into());
        state.highest_key_version = 1;
        let refused = live(dir.path(), state).advance().unwrap_err();
        assert!(refused.contains("Disconnect this bridge"), "{refused}");
        assert!(refused.contains("approve it"), "{refused}");
    }

    /// A request made, a bridge approved, a session opened: the secret goes in the
    /// address's fragment and nowhere else, and is what the wrap is checked with.
    #[test]
    fn the_approval_secret_goes_in_the_fragment_and_never_to_the_server() {
        use std::sync::Mutex;
        static OPENED: Mutex<String> = Mutex::new(String::new());
        fn remember(url: &str) {
            url.clone_into(&mut OPENED.lock().unwrap());
        }

        let dir = tempfile::tempdir().unwrap();
        let mut state = State::new("https://127.0.0.1:1");
        let pair = state.key_pair().unwrap();
        let code = fingerprint(&pair.public);
        let (server, seen) = api::fake::serve_recorded(vec![
            (
                "POST",
                "/bridge/requests".into(),
                "200 OK",
                json!({ "request_id": "breq_1", "poll_secret": "s", "fingerprint": code,
                        "expires_at": "2099-01-01T00:00:00Z" })
                .to_string(),
            ),
            (
                "POST",
                "/bridge/requests/breq_1/poll".into(),
                "200 OK",
                json!({ "status": "approved", "token": "pair_1.secret" }).to_string(),
            ),
            (
                "GET",
                "/bridge/session".into(),
                "200 OK",
                json!({ "bridge_id": "pair_1", "account_id": "acct_0000wxyz",
                        "shared_key_version": 1,
                        "wrapped_shared_key": "will not open" })
                .to_string(),
            ),
        ]);
        state.server = server.clone();
        let mut live = Live {
            dir: dir.path().to_path_buf(),
            state,
            label: "test laptop".into(),
            vault: None,
            last_poll: None,
            open: remember,
        };
        let asked = live.advance().unwrap_err();
        let secret = live.state.approval_secret.clone().expect("a secret");
        assert!(remstow_crypto::bridge_wrap::is_approval_secret(&secret));
        assert_eq!(
            *OPENED.lock().unwrap(),
            format!("{server}/connect?code={code}#s={secret}")
        );
        assert!(!asked.contains(&secret), "the agent saw it: {asked}");

        // Approved: the secret stays, for the wraps to come.
        let err = live.advance().unwrap_err();
        assert!(!err.contains(&secret), "{err}");
        assert_eq!(live.state.approval_secret.as_deref(), Some(secret.as_str()));
        assert_eq!(live.state.pending, None);
        let saved = std::fs::read_to_string(dir.path().join("state.json")).unwrap();
        assert!(saved.contains(&secret), "it has to survive a restart");

        let requests = seen.lock().unwrap();
        assert!(requests.len() >= 3, "{requests:?}");
        for request in requests.iter() {
            assert!(!request.contains(&secret), "the server saw it: {request}");
        }
    }

    /// `connect` in a terminal collects the approval while an agent's bridge is
    /// running. That bridge's next call must take it from the file, not get a 409,
    /// make a new request, and save over the token.
    #[test]
    fn an_approval_another_run_collected_is_taken_from_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let mut state = State::new("https://127.0.0.1:1");
        let pair = state.key_pair().unwrap();
        let code = fingerprint(&pair.public);
        let wrap = vault::tests::wrap_for(&pair, "acct_0000wxyz", 1);
        state.server = api::fake::serve_status(vec![
            (
                "POST",
                "/bridge/requests/breq_1/poll".into(),
                "409 Conflict",
                json!({ "code": "conflict", "message": "already collected" }).to_string(),
            ),
            (
                "POST",
                "/bridge/requests".into(),
                "200 OK",
                json!({ "request_id": "breq_2", "poll_secret": "s", "fingerprint": code,
                        "expires_at": "2099-01-01T00:00:00Z" })
                .to_string(),
            ),
            (
                "GET",
                "/bridge/session".into(),
                "200 OK",
                json!({ "bridge_id": "pair_1", "account_id": "acct_0000wxyz",
                        "shared_key_version": 1, "wrapped_shared_key": wrap })
                .to_string(),
            ),
        ]);
        state.approval_secret = Some(vault::tests::APPROVED.into());
        state.pending = Some(PendingRequest {
            request_id: "breq_1".into(),
            poll_secret: "s".into(),
            expires_at: "2099-01-01T00:00:00Z".into(),
        });

        // The other run: approved, and saved.
        let mut collected = state.clone();
        collected.pending = None;
        collected.token = Some("pair_1.secret".into());
        state::save(dir.path(), &collected).unwrap();

        let mut agents = live(dir.path(), state);
        agents.advance().unwrap();

        assert!(agents.vault.is_some());
        let saved = state::load(dir.path()).unwrap().unwrap();
        assert_eq!(saved.token.as_deref(), Some("pair_1.secret"));
    }

    /// A page left open holds the secret of the link that opened it, and the code
    /// it finds by stays the same while the key pair does. A request made again
    /// keeps the secret, or that page approves a bridge that refuses every wrap.
    #[test]
    fn a_request_made_again_keeps_the_secret() {
        use std::sync::Mutex;
        static OPENED: Mutex<Vec<String>> = Mutex::new(Vec::new());
        fn remember(url: &str) {
            OPENED.lock().unwrap().push(url.to_string());
        }

        let dir = tempfile::tempdir().unwrap();
        let mut state = State::new("https://127.0.0.1:1");
        let code = fingerprint(&state.key_pair().unwrap().public);
        state.server = api::fake::serve_status(vec![
            (
                "POST",
                "/bridge/requests".into(),
                "200 OK",
                json!({ "request_id": "breq_1", "poll_secret": "s", "fingerprint": code,
                        "expires_at": "2099-01-01T00:00:00Z" })
                .to_string(),
            ),
            (
                "POST",
                "/bridge/requests/breq_1/poll".into(),
                "200 OK",
                json!({ "status": "expired" }).to_string(),
            ),
        ]);
        let mut live = Live {
            dir: dir.path().to_path_buf(),
            state,
            label: "test laptop".into(),
            vault: None,
            last_poll: None,
            open: remember,
        };
        live.advance().unwrap_err();
        live.advance().unwrap_err();
        let opened = OPENED.lock().unwrap();
        assert_eq!(opened.len(), 2, "{opened:?}");
        assert_eq!(opened[0], opened[1]);
    }

    /// Two agents share one bridge. The person disconnects it, one agent's run
    /// starts over and is approved, and the other's first call then presents the old
    /// token. A 401 for that token says nothing about the new one in the file.
    #[test]
    fn a_stale_token_does_not_wipe_a_newer_approval() {
        let dir = tempfile::tempdir().unwrap();
        let old = State::new("https://127.0.0.1:1");
        let mut newer = State::new("https://127.0.0.1:1");
        let pair = newer.key_pair().unwrap();
        let wrap = vault::tests::wrap_for(&pair, "acct_0000wxyz", 1);
        let (server, _seen) = api::fake::serve_with(move |_method, path, whole| {
            if !path.ends_with("/bridge/session") {
                return ("404 Not Found", "{}".to_string());
            }
            if whole.contains("pair_2.secret") {
                let body = json!({ "bridge_id": "pair_2", "account_id": "acct_0000wxyz",
                                   "shared_key_version": 1, "wrapped_shared_key": wrap });
                return ("200 OK", body.to_string());
            }
            let body = json!({ "code": "unauthorised", "message": "revoked" });
            ("401 Unauthorized", body.to_string())
        });
        newer.server = server.clone();
        newer.token = Some("pair_2.secret".into());
        newer.approval_secret = Some(vault::tests::APPROVED.into());
        state::save(dir.path(), &newer).unwrap();
        let mut other = old;
        other.server = server;
        other.token = Some("pair_1.secret".into());

        let mut run = live(dir.path(), other);
        run.advance().unwrap();

        assert!(run.vault.is_some());
        let saved = state::load(dir.path()).unwrap().unwrap();
        assert_eq!(saved.token.as_deref(), Some("pair_2.secret"));
        assert_eq!(saved.key_pair().unwrap().public, pair.public);
    }

    /// Two runs on one fresh state file, each with its request in flight before
    /// either saves. The secret has to be one, or the page opened by the first
    /// approves a bridge that refuses every wrap.
    #[test]
    fn two_runs_on_a_fresh_state_show_one_secret() {
        use std::sync::Mutex;
        static OPENED: Mutex<Vec<String>> = Mutex::new(Vec::new());
        fn remember(url: &str) {
            OPENED.lock().unwrap().push(url.to_string());
        }

        let mut state = State::new("https://127.0.0.1:1");
        let code = fingerprint(&state.key_pair().unwrap().public);
        state.server = api::fake::serve(vec![(
            "POST",
            "/bridge/requests".into(),
            json!({ "request_id": "breq_1", "poll_secret": "s", "fingerprint": code,
                    "expires_at": "2099-01-01T00:00:00Z" })
            .to_string(),
        )]);
        for _ in 0..2 {
            // Each its own directory: neither has seen what the other saved.
            let dir = tempfile::tempdir().unwrap();
            let mut run = Live {
                dir: dir.path().to_path_buf(),
                state: state.clone(),
                label: "test laptop".into(),
                vault: None,
                last_poll: None,
                open: remember,
            };
            run.advance().unwrap_err();
        }
        let opened = OPENED.lock().unwrap();
        assert_eq!(opened.len(), 2, "{opened:?}");
        assert_eq!(opened[0], opened[1]);
    }

    /// A file saved for another server is another bridge's business.
    #[test]
    fn a_saved_state_for_another_server_is_not_taken() {
        let dir = tempfile::tempdir().unwrap();
        let mut elsewhere = State::new("https://elsewhere.example");
        elsewhere.token = Some("pair_9.secret".into());
        state::save(dir.path(), &elsewhere).unwrap();
        let mut state = State::new("https://127.0.0.1:1");
        let code = fingerprint(&state.key_pair().unwrap().public);
        state.server = api::fake::serve(vec![(
            "POST",
            "/bridge/requests".into(),
            json!({ "request_id": "breq_1", "poll_secret": "s", "fingerprint": code,
                    "expires_at": "2099-01-01T00:00:00Z" })
            .to_string(),
        )]);
        let server = state.server.clone();

        let mut run = live(dir.path(), state);
        run.advance().unwrap_err();

        assert_eq!(run.state.server, server);
        assert_eq!(run.state.token, None);
    }

    /// What `serve_with` answers for a bridge whose approval another run collected.
    fn collected_session(path: &str, wrap: &str) -> (&'static str, String) {
        if path.ends_with("/bridge/session") {
            let body = json!({ "bridge_id": "pair_1", "account_id": "acct_0000wxyz",
                               "shared_key_version": 1, "wrapped_shared_key": wrap });
            return ("200 OK", body.to_string());
        }
        ("404 Not Found", "{}".to_string())
    }

    fn waiting_state() -> State {
        let mut state = State::new("https://127.0.0.1:1");
        state.approval_secret = Some(vault::tests::APPROVED.into());
        state.pending = Some(PendingRequest {
            request_id: "breq_1".into(),
            poll_secret: "s".into(),
            expires_at: "2099-01-01T00:00:00Z".into(),
        });
        state
    }

    /// The other run saves while this one is polling: its 409 is that approval.
    #[test]
    fn a_409_while_the_other_run_saves_takes_its_approval() {
        use std::sync::{Arc, Mutex};
        let dir = tempfile::tempdir().unwrap();
        let mut state = waiting_state();
        let wrap = vault::tests::wrap_for(&state.key_pair().unwrap(), "acct_0000wxyz", 1);
        let address = Arc::new(Mutex::new(String::new()));
        let (home, seen_address, mut collected) = (
            dir.path().to_path_buf(),
            Arc::clone(&address),
            state.clone(),
        );
        collected.pending = None;
        collected.token = Some("pair_1.secret".into());
        let (server, _seen) = api::fake::serve_with(move |_method, path, _whole| {
            if path.ends_with("/poll") {
                let mut saved = collected.clone();
                saved.server.clone_from(&seen_address.lock().unwrap());
                state::save(&home, &saved).unwrap();
                let body = json!({ "code": "conflict", "message": "collected" });
                return ("409 Conflict", body.to_string());
            }
            collected_session(path, &wrap)
        });
        address.lock().unwrap().clone_from(&server);
        state.server = server;

        let mut run = live(dir.path(), state);
        run.advance().unwrap();

        assert!(run.vault.is_some());
        let saved = state::load(dir.path()).unwrap().unwrap();
        assert_eq!(saved.token.as_deref(), Some("pair_1.secret"));
    }

    /// Saved before this run asked at all: it does not need to poll.
    #[test]
    fn an_approval_already_saved_is_taken_before_polling() {
        let dir = tempfile::tempdir().unwrap();
        let mut state = waiting_state();
        let wrap = vault::tests::wrap_for(&state.key_pair().unwrap(), "acct_0000wxyz", 1);
        let (server, _seen) = api::fake::serve_with(move |_method, path, _whole| {
            if path.ends_with("/poll") {
                return ("200 OK", json!({ "status": "pending" }).to_string());
            }
            collected_session(path, &wrap)
        });
        state.server = server;
        let mut collected = state.clone();
        collected.pending = None;
        collected.token = Some("pair_1.secret".into());
        state::save(dir.path(), &collected).unwrap();

        let mut run = live(dir.path(), state);
        run.advance().unwrap();

        assert!(run.vault.is_some());
    }

    /// `connect` shows what an agent's bridge had no terminal to show, and nothing
    /// once there is nothing to approve.
    #[test]
    fn a_waiting_request_can_be_shown_again() {
        let dir = tempfile::tempdir().unwrap();
        let mut state = State::new("https://example.test");
        let code = fingerprint(&state.key_pair().unwrap().public);
        let mut live = live(dir.path(), {
            state.approval_secret = Some(vault::tests::APPROVED.into());
            state.clone()
        });
        assert!(live.pending_approval().unwrap().is_none(), "no request yet");

        live.state.pending = Some(PendingRequest {
            request_id: "breq_1".into(),
            poll_secret: "s".into(),
            expires_at: "2099-01-01T00:00:00Z".into(),
        });
        let (url, shown, typed) = live.pending_approval().unwrap().expect("waiting");
        assert_eq!(
            url,
            format!(
                "https://example.test/connect?code={code}#s={}",
                vault::tests::APPROVED
            )
        );
        assert_eq!(shown, code);
        assert_eq!(typed, approval_code(&code, vault::tests::APPROVED));

        live.state.token = Some("pair_1.secret".into());
        assert!(live.pending_approval().unwrap().is_none(), "approved");
    }

    /// In a log nothing shows the secret. Only a terminal gets it.
    #[test]
    fn only_a_terminal_is_shown_the_secret() {
        let (url, typed) = (
            "https://example.test/connect?code=AAAAA-BBBBB#s=SECRET",
            "AAAAA-BBBBB-SECR-ET",
        );
        let logged = approval_lines(url, "AAAAA-BBBBB", typed, false).join("\n");
        assert!(!logged.contains("SECR"), "{logged}");
        assert!(logged.contains("AAAAA-BBBBB"), "{logged}");
        assert!(logged.contains("remstow-bridge connect"), "{logged}");
        let shown = approval_lines(url, "AAAAA-BBBBB", typed, true).join("\n");
        assert!(shown.contains(url) && shown.contains(typed), "{shown}");
    }

    /// A request from before secrets is not collected: the approval would end in a
    /// bridge refusing every wrap. It is made again, with a secret.
    #[test]
    fn a_waiting_request_with_no_secret_is_made_again() {
        let dir = tempfile::tempdir().unwrap();
        let mut state = State::new("https://127.0.0.1:1");
        let code = fingerprint(&state.key_pair().unwrap().public);
        state.server = api::fake::serve(vec![(
            "POST",
            "/bridge/requests".into(),
            json!({ "request_id": "breq_2", "poll_secret": "s", "fingerprint": code,
                    "expires_at": "2099-01-01T00:00:00Z" })
            .to_string(),
        )]);
        state.pending = Some(PendingRequest {
            request_id: "breq_1".into(),
            poll_secret: "s".into(),
            expires_at: "2099-01-01T00:00:00Z".into(),
        });
        state.approval_secret = None;
        let mut live = live(dir.path(), state);
        live.advance().unwrap_err();
        assert_eq!(
            live.state.pending.expect("asked again").request_id,
            "breq_2"
        );
        assert!(live.state.approval_secret.is_some());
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
        state.approval_secret = Some(vault::tests::APPROVED.into());
        state.account_id = Some("acct_0000wxyz".into());
        state.highest_key_version = 3;
        live(dir.path(), state).advance().unwrap_err();
        let saved = state::load(dir.path()).unwrap().unwrap();
        assert_eq!(saved.token, None, "the revoke reset ran");
        assert_eq!(saved.highest_key_version, 3);
        assert_ne!(
            saved.approval_secret.as_deref(),
            Some(vault::tests::APPROVED),
            "the secret went with the old key pair"
        );
    }

    /// A bridge bound to one account refuses a session for another, so a
    /// re-approval from someone else's browser cannot take it over.
    #[test]
    fn a_bound_bridge_refuses_a_session_for_another_account() {
        let dir = tempfile::tempdir().unwrap();
        let mut state = State::new("http://127.0.0.1:1");
        state.server = serve_session(&state.key_pair().unwrap(), "acct_0000them");
        state.token = Some("pair_1.secret".into());
        state.approval_secret = Some(vault::tests::APPROVED.into());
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
                    "pending": null, "token": "pair_1.secret",
                    "approval_secret": vault::tests::APPROVED })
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
