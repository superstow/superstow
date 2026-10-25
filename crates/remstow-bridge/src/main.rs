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

/// The bridge as an MCP backend: approved and opened, or on its way there.
struct Live {
    dir: PathBuf,
    state: State,
    label: String,
    vault: Option<Vault>,
    last_poll: Option<Instant>,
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
        open_browser(&url);
        Ok(format!(
            "This bridge is not approved yet. In the browser window that opened (or at {url}), \
             check the code is {fingerprint} and approve it, then try again."
        ))
    }

    /// One step towards an opened vault.
    fn advance(&mut self) -> Result<(), String> {
        if let Some(token) = self.state.token.clone() {
            let client = Client::new(&self.state.server, Some(token)).map_err(|e| e.to_string())?;
            let pair = self.state.key_pair().map_err(|e| e.to_string())?;
            return match Vault::open(client, &pair) {
                Ok(v) => {
                    eprintln!("remstow-bridge: connected to account {}", v.account_hint());
                    self.vault = Some(v);
                    Ok(())
                }
                Err(VaultError::Api(ApiError::Unauthorised)) => {
                    // Revoked in the web app. Start again rather than retry
                    // forever, with a new key pair: whatever made someone
                    // revoke this bridge may have exposed the old one.
                    self.state = State::new(&self.state.server);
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
            Ok(PollResult::Pending) => {
                let pair = self.state.key_pair().map_err(|e| e.to_string())?;
                let code = remstow_crypto::bridge_wrap::fingerprint(&pair.public);
                Err(format!(
                    "Waiting for approval. Open {} and approve code {code}, then try again.",
                    self.approval_url(&code)
                ))
            }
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
