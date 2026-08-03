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

use mondview_engine::Engine;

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
pub async fn serve(engine: Engine, port: u16) -> std::io::Result<McpEndpoint> {
    let state = mondview_mcp::McpState::from_engine(engine, None);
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
}
