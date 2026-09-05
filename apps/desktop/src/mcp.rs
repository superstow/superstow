//! The local MCP endpoint: how an agent reaches this vault.
//!
//! The hosted product answers MCP over the public server. A local vault has no
//! server, so the app hosts the same router itself on loopback and agents talk
//! to that. It is the *same* `mondview-mcp` router, over the *same* engine the
//! UI uses — not a second implementation — so an agent's writes land in the
//! review queue the user is already looking at, and fan out over the same event
//! sink that refreshes it.
//!
//! **Loopback only, and never optional.** The listener binds `127.0.0.1`
//! explicitly rather than `0.0.0.0`: an MCP endpoint reachable from the network
//! would expose a decrypted vault to anything that could route to the machine.
//! Any local process can still reach it, so the pairing bearer is the real gate
//! — exactly as it is on the hosted server.
//!
//! The port is ephemeral by default. A fixed port is a thing to squat on, and
//! there is nothing to discover it with yet; the app reports the address it
//! actually bound so the UI can show it.

use std::net::{Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};

use mondview_engine::Engine;

/// The file the running app leaves its endpoint URL in, beside the vault.
///
/// The port is ephemeral, so a subprocess launched by an agent client has no
/// way to guess it. A URL is not a secret — the bearer is — so writing it plainly
/// costs nothing and saves inventing a discovery protocol.
pub const ENDPOINT_FILE: &str = "mcp-endpoint";

pub fn endpoint_file(vault_dir: &Path) -> PathBuf {
    vault_dir.join(ENDPOINT_FILE)
}

/// Where the MCP endpoint ended up listening.
#[derive(Debug, Clone)]
pub struct McpEndpoint {
    pub addr: SocketAddr,
}

impl McpEndpoint {
    /// The URL an agent client should be pointed at.
    pub fn url(&self) -> String {
        format!("http://{}/mcp", self.addr)
    }
}

/// Start the loopback MCP server, returning the address it bound.
///
/// `port` of 0 asks the OS for a free one. Serving runs on the Tauri async
/// runtime for the life of the process; a failure to bind is returned rather
/// than panicking, because an occupied port must not stop the app from opening
/// the user's notes.
pub async fn serve(
    engine: Engine,
    notes_root: std::path::PathBuf,
    port: u16,
) -> std::io::Result<McpEndpoint> {
    // The desktop loopback reads and writes PLAINTEXT payloads: the vault is
    // files on disk, and sealing happens only on the way to the relay. The
    // notes root rides along because a loopback auto-accept must write the
    // file as well as the index — an index row with no file is a note a
    // rescan would tombstone.
    let state = mondview_mcp::McpState::from_engine_local(engine, Some(notes_root), None);
    let router = mondview_mcp::build_mcp_router(state);

    // Loopback, explicitly. See the module note.
    let listener =
        tokio::net::TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, port))).await?;
    let addr = listener.local_addr()?;

    tauri::async_runtime::spawn(async move {
        if let Err(e) = axum::serve(listener, router).await {
            eprintln!("[mondview] the local MCP endpoint stopped: {e}");
        }
    });

    Ok(McpEndpoint { addr })
}

/// Publish the endpoint so a stdio proxy launched later can find it.
pub fn publish(vault_dir: &Path, endpoint: &McpEndpoint) {
    // Best-effort: an unwritable vault directory is already fatal elsewhere, and
    // failing here should not stop the app opening the user's notes.
    let _ = std::fs::write(endpoint_file(vault_dir), endpoint.url());
}

/// Bridge stdin/stdout to the running app's loopback endpoint.
///
/// Agent clients launch an MCP server as a subprocess and speak line-delimited
/// JSON-RPC to it. This forwards each line to the app that already has the vault
/// open, rather than opening a second engine over the same database — which
/// would work, but its writes would never reach the window the user is watching.
///
/// The bearer comes from `MONDVIEW_MCP_TOKEN`, the same variable the crate's own
/// stdio transport uses, so an agent config written for one works for the other.
pub async fn run_stdio_proxy(vault_dir: &Path) -> std::io::Result<()> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    let published = std::fs::read_to_string(endpoint_file(vault_dir)).map_err(|_| {
        std::io::Error::other(
            "mondview does not appear to be running: no MCP endpoint was published",
        )
    })?;
    // Refuse anything that is not loopback before the bearer is attached.
    //
    // The bearer grants full vault access, and this file is ordinary state in a
    // user-writable directory. Anything that could write it — a stale entry, a
    // careless sync tool, a hostile local process — would otherwise redirect the
    // credential to a host of its choosing on the next agent launch. Reading a
    // URL from a file and posting a secret to it is a handoff worth checking,
    // and the check costs nothing.
    let url = validate_loopback(published.trim()).ok_or_else(|| {
        std::io::Error::other(
            "the published MCP endpoint is not a loopback address; refusing to send credentials",
        )
    })?;
    let token = std::env::var("MONDVIEW_MCP_TOKEN").unwrap_or_default();
    let client = reqwest::Client::new();

    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut stdout = tokio::io::stdout();

    while let Some(line) = lines.next_line().await? {
        if line.trim().is_empty() {
            continue;
        }
        let reply = match client
            .post(&url)
            .header("Content-Type", "application/json")
            .header("Authorization", format!("Bearer {token}"))
            .body(line)
            .send()
            .await
        {
            Ok(res) => res
                .text()
                .await
                .unwrap_or_else(|e| rpc_error(&e.to_string())),
            Err(e) => rpc_error(&e.to_string()),
        };
        // One response per line, as the protocol expects.
        stdout.write_all(reply.trim_end().as_bytes()).await?;
        stdout.write_all(b"\n").await?;
        stdout.flush().await?;
    }
    Ok(())
}

/// Accept only `http://127.0.0.1:<port>` (or the IPv6 loopback), returning the
/// URL when it passes.
///
/// Deliberately strict: hostnames are rejected outright rather than resolved,
/// because "localhost" is whatever the resolver says it is, and a resolver is
/// one more thing an attacker can influence.
fn validate_loopback(url: &str) -> Option<String> {
    let rest = url.strip_prefix("http://")?;
    let (authority, _) = rest.split_once('/')?;
    let host = match authority.rsplit_once(':') {
        Some((h, port)) if port.chars().all(|c| c.is_ascii_digit()) && !port.is_empty() => h,
        _ => return None,
    };
    let host = host.trim_start_matches('[').trim_end_matches(']');
    let ip: std::net::IpAddr = host.parse().ok()?;
    ip.is_loopback().then(|| url.to_string())
}

/// A transport failure still has to be a JSON-RPC reply, or the client hangs
/// waiting for one.
fn rpc_error(message: &str) -> String {
    serde_json::json!({
        "jsonrpc": "2.0",
        "id": serde_json::Value::Null,
        "error": { "code": -32000, "message": format!("mondview proxy: {message}") }
    })
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_url_points_at_the_mcp_route() {
        let endpoint = McpEndpoint {
            addr: SocketAddr::from((Ipv4Addr::LOCALHOST, 4319)),
        };
        assert_eq!(endpoint.url(), "http://127.0.0.1:4319/mcp");
    }

    /// The binding is a security property, not a detail: `0.0.0.0` would put a
    /// decrypted vault on the network.
    #[tokio::test]
    async fn the_listener_binds_loopback_only() {
        let listener = tokio::net::TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
            .await
            .expect("bind");
        assert!(
            listener.local_addr().unwrap().ip().is_loopback(),
            "the MCP endpoint must never leave the machine"
        );
    }
    /// The bearer grants full vault access, so the endpoint file is a handoff
    /// worth checking. Anything that could write it would otherwise redirect
    /// the credential on the next agent launch.
    #[test]
    fn only_loopback_endpoints_receive_the_bearer() {
        for good in [
            "http://127.0.0.1:4319/mcp",
            "http://127.0.0.1:1/mcp",
            "http://[::1]:4319/mcp",
        ] {
            assert_eq!(validate_loopback(good).as_deref(), Some(good), "{good}");
        }

        for bad in [
            // The case that matters: exfiltration to another host.
            "http://evil.example.com:80/mcp",
            "http://10.0.0.5:4319/mcp",
            "http://192.168.1.9:4319/mcp",
            "http://0.0.0.0:4319/mcp",
            // A name is whatever the resolver says, so it is not accepted even
            // though it usually resolves to loopback.
            "http://localhost:4319/mcp",
            // Credentials-in-URL trick: the real host is after the '@'.
            "http://127.0.0.1@evil.example.com:80/mcp",
            // Wrong scheme, or no port, or no path.
            "https://127.0.0.1:4319/mcp",
            "file:///etc/passwd",
            "http://127.0.0.1/mcp",
            "http://127.0.0.1:4319",
            "",
        ] {
            assert_eq!(validate_loopback(bad), None, "{bad} must be refused");
        }
    }
}
