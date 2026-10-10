//! The bridge's side of the server API. Everything it receives is sealed; this
//! module only moves bytes and maps errors.

use std::time::Duration;

use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, thiserror::Error)]
pub enum ApiError {
    #[error("the server address must be https (or http to this machine): {0}")]
    InsecureServer(String),
    #[error("could not reach the server: {0}")]
    Unreachable(String),
    #[error("the server refused the bridge's token; connect it again")]
    Unauthorised,
    #[error("not found")]
    NotFound,
    #[error("{message}")]
    Server {
        status: u16,
        code: String,
        message: String,
        details: Value,
    },
    #[error("the server sent something the bridge does not understand")]
    BadResponse,
}

/// Only https, or plain http to this machine (a server run locally for
/// development). The token rides in a header and would otherwise be sent in
/// the clear.
pub fn check_server(url: &str) -> Result<(), ApiError> {
    let insecure = || ApiError::InsecureServer(url.to_string());
    let parsed = url::Url::parse(url).map_err(|_| insecure())?;
    // No credentials in the address: `http://localhost:1@evil.example` is a
    // request to evil.example, whatever it starts with.
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(insecure());
    }
    let local = matches!(
        parsed.host(),
        Some(url::Host::Domain("localhost"))
            | Some(url::Host::Ipv4(std::net::Ipv4Addr::LOCALHOST))
            | Some(url::Host::Ipv6(std::net::Ipv6Addr::LOCALHOST))
    );
    match parsed.scheme() {
        "https" if parsed.host().is_some() => Ok(()),
        "http" if local => Ok(()),
        _ => Err(insecure()),
    }
}

#[derive(Debug, Clone, Serialize)]
struct CreateRequest<'a> {
    public_key: &'a str,
    label: &'a str,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CreatedRequest {
    pub request_id: String,
    pub poll_secret: String,
    pub fingerprint: String,
    pub expires_at: String,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum PollResult {
    Pending,
    Approved { token: String },
    Denied,
    Expired,
}

#[derive(Debug, Clone, Deserialize)]
pub struct BridgeSession {
    pub bridge_id: String,
    pub account_id: String,
    pub shared_key_version: u32,
    pub wrapped_shared_key: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SharedNote {
    pub note_id: String,
    pub meta: Option<String>,
    pub access: String,
    pub seal_key: u32,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SharedSnapshot {
    pub snapshot_id: String,
    pub ciphertext: String,
    pub seal_key: u32,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SharedDoc {
    pub payload: String,
}

pub struct Client {
    agent: ureq::Agent,
    base: String,
    token: Option<String>,
}

impl Client {
    pub fn new(server: &str, token: Option<String>) -> Result<Self, ApiError> {
        check_server(server)?;
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(10))
            .timeout(Duration::from_secs(60))
            .user_agent(concat!("remstow-bridge/", env!("CARGO_PKG_VERSION")))
            // Never follow a redirect: it could carry the token somewhere
            // else, or downgrade the connection.
            .redirects(0)
            .build();
        Ok(Self {
            agent,
            base: format!("{}/api/v1", server.trim_end_matches('/')),
            token,
        })
    }

    fn call<T: DeserializeOwned>(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
    ) -> Result<T, ApiError> {
        let mut req = self.agent.request(method, &format!("{}{path}", self.base));
        if let Some(token) = &self.token {
            req = req.set("authorization", &format!("Bridge {token}"));
        }
        let res = match body {
            Some(b) => req.send_json(b),
            None => req.call(),
        };
        match res {
            Ok(r) => r.into_json::<T>().map_err(|_| ApiError::BadResponse),
            Err(ureq::Error::Status(401, _)) => Err(ApiError::Unauthorised),
            Err(ureq::Error::Status(404, _)) => Err(ApiError::NotFound),
            Err(ureq::Error::Status(status, r)) => {
                let v: Value = r.into_json().unwrap_or(Value::Null);
                Err(ApiError::Server {
                    status,
                    code: v["code"].as_str().unwrap_or("server_error").to_string(),
                    message: v["message"]
                        .as_str()
                        .unwrap_or("the server refused the request")
                        .to_string(),
                    details: v["details"].clone(),
                })
            }
            Err(e) => Err(ApiError::Unreachable(e.to_string())),
        }
    }

    pub fn create_request(
        &self,
        public_key: &str,
        label: &str,
    ) -> Result<CreatedRequest, ApiError> {
        let body = serde_json::to_value(CreateRequest { public_key, label }).expect("serialises");
        self.call("POST", "/bridge/requests", Some(&body))
    }

    pub fn poll_request(
        &self,
        request_id: &str,
        poll_secret: &str,
    ) -> Result<PollResult, ApiError> {
        let body = serde_json::json!({ "poll_secret": poll_secret });
        self.call(
            "POST",
            &format!("/bridge/requests/{request_id}/poll"),
            Some(&body),
        )
    }

    pub fn session(&self) -> Result<BridgeSession, ApiError> {
        self.call("GET", "/bridge/session", None)
    }

    pub fn notes(&self) -> Result<Vec<SharedNote>, ApiError> {
        self.call("GET", "/bridge/notes", None)
    }

    pub fn snapshot(&self, note_id: &str) -> Result<SharedSnapshot, ApiError> {
        self.call("GET", &format!("/bridge/notes/{note_id}"), None)
    }

    pub fn shared_rules(&self) -> Result<Option<SharedDoc>, ApiError> {
        self.call("GET", "/bridge/rules", None)
    }

    pub fn propose(&self, body: &Value) -> Result<Value, ApiError> {
        self.call("POST", "/bridge/proposals", Some(body))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_https_or_loopback_http_is_accepted() {
        for ok in [
            "https://notes.example",
            "http://localhost:3011",
            "http://127.0.0.1",
            "http://[::1]:8080/",
        ] {
            assert!(check_server(ok).is_ok(), "{ok}");
        }
        for bad in [
            "http://notes.example",
            "http://localhost.evil.example",
            "http://127.0.0.1.nip.io",
            "http://localhost:1@evil.example",
            "https://user:pass@notes.example",
            "ftp://x",
            "notes.example",
        ] {
            assert!(check_server(bad).is_err(), "{bad}");
        }
    }
}
