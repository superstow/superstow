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
    /// Over a limit. Said in full, with how long to wait, because the agent
    /// reads it and decides what to do next. `this_bridge` when the server
    /// said it was the limit on this bridge's calls, not some other one (the
    /// approval limiters, or a proxy in front of the server).
    #[error("{}", rate_limited_text(*retry_after_secs, *this_bridge))]
    RateLimited {
        retry_after_secs: Option<u64>,
        this_bridge: bool,
    },
    /// A disconnected bridge still holds the shared key, so the server files no
    /// proposal until the browser has changed it. This bridge's own key is
    /// current: opening the vault again would change nothing.
    #[error(
        "Superstow did not take this, and nothing was saved. The user disconnected a bridge, and \
         no agent can propose anything until their browser has finished changing the shared key. \
         Ask them to open Superstow in their browser and unlock it, which finishes the change. If \
         this is still refused after that, saving any shared note there finishes it too. Then \
         send the same call again."
    )]
    RotationOwed,
    #[error("{message}")]
    Server { status: u16, message: String },
    #[error("the server sent something the bridge does not understand")]
    BadResponse,
}

/// The message the server's per-bridge limiter refuses with.
const BRIDGE_LIMIT_MESSAGE: &str = "too many requests from this bridge";

fn rate_limited_text(retry_after_secs: Option<u64>, this_bridge: bool) -> String {
    let wait = match retry_after_secs {
        // A zero would read as "now", which the limit has just refused.
        Some(0 | 1) => "in 1 second".to_string(),
        Some(n) => format!("in {n} seconds"),
        // The limits are per minute or longer; a minute is the usual wait.
        None => "in a minute".to_string(),
    };
    if this_bridge {
        format!("Superstow's rate limit for this bridge was reached. Try again {wait}.")
    } else {
        format!("Superstow is rate limiting requests. Try again {wait}.")
    }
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
    #[serde(skip_serializing_if = "Option::is_none")]
    previous_bridge: Option<&'a str>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CreatedRequest {
    pub request_id: String,
    pub poll_secret: String,
    pub fingerprint: String,
    pub expires_at: String,
    /// The account `previous_bridge` was on has been deleted. An older server
    /// never says so.
    #[serde(default)]
    pub account_gone: bool,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum PollResult {
    /// Still waiting. `blocked_reason` names why superstow last refused to
    /// approve it (`bridge_limit`, `other_account`), if it did; an older
    /// server names none.
    Pending {
        #[serde(default)]
        blocked_reason: Option<String>,
    },
    Approved {
        token: String,
    },
    Expired,
}

#[derive(Debug, Clone, Deserialize)]
pub struct BridgeSession {
    pub bridge_id: String,
    pub account_id: String,
    pub shared_key_version: u32,
    pub wrapped_shared_key: String,
    /// The newest bridge release; an older server names none.
    #[serde(default)]
    pub latest_bridge_version: Option<String>,
    /// What this bridge is called in superstow, which the person chose when
    /// approving it or renamed it to since; an older server names none.
    #[serde(default)]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SharedNote {
    pub note_id: String,
    pub meta: Option<String>,
    /// Moves on with every change to the note's record: an edit that rewrites
    /// the record names the version it read, and the server refuses any other.
    #[serde(default)]
    pub meta_version: i64,
    pub access: String,
    pub seal_key: u32,
    /// The note's current head, so a body already read at it need not be
    /// fetched again. `Some(None)` for a note with no body yet; `None` from a
    /// server too old to say, which must not read as "no body".
    #[serde(default, deserialize_with = "named")]
    pub head_snapshot_id: Option<Option<String>>,
}

/// A field that is there, `null` included, as `Some`; absent is the default.
fn named<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(d).map(Some)
}

#[derive(Debug, Clone, Deserialize)]
pub struct SharedSnapshot {
    pub note_id: String,
    pub snapshot_id: String,
    pub ciphertext: String,
    pub seal_key: u32,
}

/// The most notes one batch read may name: the server's limit.
pub const HEADS_PER_REQUEST: usize = 100;

/// The answer to a batch read.
#[derive(Debug, Clone, Deserialize)]
pub struct SharedHeads {
    /// The heads of the notes asked for that this bridge may read; a note it
    /// may not read, or that is gone, is left out.
    pub heads: Vec<SharedSnapshot>,
    /// The ids the response did not get to before it was full: ask again.
    pub remaining: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SharedDoc {
    pub payload: String,
    /// The server's version of it, bound into what it was sealed with.
    pub version: i64,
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
            .user_agent(concat!("superstow-bridge/", env!("CARGO_PKG_VERSION")))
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
            Err(ureq::Error::Status(429, r)) => {
                // The header in whole seconds, as the server sends it; the
                // details carry the same for anything that drops headers.
                let header = r.header("retry-after").and_then(|v| v.trim().parse().ok());
                let body: Value = r.into_json().unwrap_or(Value::Null);
                Err(ApiError::RateLimited {
                    retry_after_secs: header.or(body["details"]["retry_after_secs"].as_u64()),
                    this_bridge: body["message"] == BRIDGE_LIMIT_MESSAGE,
                })
            }
            Err(ureq::Error::Status(status, r)) => {
                let v: Value = r.into_json().unwrap_or(Value::Null);
                if status == 409 && v["details"]["rotation_owed"] == true {
                    return Err(ApiError::RotationOwed);
                }
                Err(ApiError::Server {
                    status,
                    message: v["message"]
                        .as_str()
                        .unwrap_or("the server refused the request")
                        .to_string(),
                })
            }
            Err(e) => Err(ApiError::Unreachable(e.to_string())),
        }
    }

    /// Ask to be approved. `previous_bridge` is the id this bridge was last
    /// connected under, if it was: an older server refuses a field it does not
    /// know, and is asked again without it.
    pub fn create_request(
        &self,
        public_key: &str,
        label: &str,
        previous_bridge: Option<&str>,
    ) -> Result<CreatedRequest, ApiError> {
        let ask = |previous_bridge| {
            let body = serde_json::to_value(CreateRequest {
                public_key,
                label,
                previous_bridge,
            })
            .expect("serialises");
            self.call("POST", "/bridge/requests", Some(&body))
        };
        match ask(previous_bridge) {
            Err(ApiError::Server {
                status: 400 | 422, ..
            }) if previous_bridge.is_some() => ask(None),
            answer => answer,
        }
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

    /// The heads of up to [`HEADS_PER_REQUEST`] notes in one request.
    pub fn heads(&self, note_ids: &[&str]) -> Result<SharedHeads, ApiError> {
        let body = serde_json::json!({ "note_ids": note_ids });
        self.call("POST", "/bridge/notes/heads", Some(&body))
    }

    pub fn shared_rules(&self) -> Result<Option<SharedDoc>, ApiError> {
        self.call("GET", "/bridge/rules", None)
    }

    pub fn propose(&self, body: &Value) -> Result<Value, ApiError> {
        self.call("POST", "/bridge/proposals", Some(body))
    }
}

/// A loopback server answering each request by method and exact path, for
/// driving the bridge in tests without a real server.
#[cfg(test)]
pub mod fake {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    use serde_json::{json, Value};

    /// What `GET /bridge/session` answers bridge `pair_1` of `account`: the
    /// shared key `version`, sealed to the bridge as `wrap`.
    pub fn session_json(account: &str, version: u32, wrap: &str) -> Value {
        json!({ "bridge_id": "pair_1", "account_id": account,
                "shared_key_version": version, "wrapped_shared_key": wrap })
    }

    /// Serve `routes` (method, path under `/api/v1`, JSON body) until the
    /// test ends; anything else is a 404. Returns the server's address.
    pub fn serve(routes: Vec<(&'static str, String, String)>) -> String {
        serve_status(
            routes
                .into_iter()
                .map(|(m, p, b)| (m, p, "200 OK", b))
                .collect(),
        )
    }

    /// As `serve`, with each route's status line given.
    pub fn serve_status(routes: Vec<(&'static str, String, &'static str, String)>) -> String {
        serve_recorded(routes).0
    }

    /// As `serve_status`, keeping every request whole: its request line, headers
    /// and body, for a test that searches what the server saw.
    pub fn serve_recorded(
        routes: Vec<(&'static str, String, &'static str, String)>,
    ) -> (String, Arc<Mutex<Vec<String>>>) {
        serve_with(move |method, path, _whole| {
            routes
                .iter()
                .find(|(m, p, _, _)| *m == method && path == format!("/api/v1{p}"))
                .map_or(("404 Not Found", "{}".to_string()), |(_, _, s, b)| {
                    (*s, b.clone())
                })
        })
    }

    /// Answer each request as `answer` says, given its method, path and the whole
    /// request, for a test whose answer depends on who is asking or on when.
    pub fn serve_with(
        answer: impl Fn(&str, &str, &str) -> (&'static str, String) + Send + 'static,
    ) -> (String, Arc<Mutex<Vec<String>>>) {
        serve_headed(move |method, path, whole| {
            let (status, text) = answer(method, path, whole);
            (status, String::new(), text)
        })
    }

    /// As `serve_with`, with header lines (each ending `\r\n`) to add to the
    /// answer, for a test of what a response's headers say.
    pub fn serve_headed(
        answer: impl Fn(&str, &str, &str) -> (&'static str, String, String) + Send + 'static,
    ) -> (String, Arc<Mutex<Vec<String>>>) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let saw = Arc::clone(&seen);
        let listener = TcpListener::bind("127.0.0.1:0").expect("binds");
        let port = listener.local_addr().expect("has an address").port();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let mut reader = BufReader::new(stream.try_clone().expect("clones"));
                let mut line = String::new();
                if reader.read_line(&mut line).is_err() {
                    continue;
                }
                let mut parts = line.split_whitespace();
                let method = parts.next().unwrap_or("").to_string();
                let path = parts.next().unwrap_or("").to_string();
                let mut length = 0;
                let mut whole = line.clone();
                loop {
                    let mut header = String::new();
                    if reader.read_line(&mut header).is_err() || header.trim().is_empty() {
                        break;
                    }
                    whole.push_str(&header);
                    if let Some(v) = header.to_ascii_lowercase().strip_prefix("content-length:") {
                        length = v.trim().parse().unwrap_or(0);
                    }
                }
                let mut body = vec![0; length];
                let _ = reader.read_exact(&mut body);
                whole.push_str(&String::from_utf8_lossy(&body));
                saw.lock().expect("not poisoned").push(whole.clone());
                let (status, headers, text) = answer(&method, &path, &whole);
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\n{headers}\
                     Content-Length: {}\r\nConnection: close\r\n\r\n{text}",
                    text.len()
                );
            }
        });
        (format!("http://127.0.0.1:{port}"), seen)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A server answering every request with 429, `headers` and `body`.
    fn limited(headers: &'static str, body: Value) -> Client {
        let (url, _) = fake::serve_headed(move |_, _, _| {
            ("429 Too Many Requests", headers.into(), body.to_string())
        });
        Client::new(&url, Some("pair_1.secret".into())).expect("loopback")
    }

    /// A refusal for going over the limit says how long to wait, from the
    /// header, else from the details, else roughly.
    #[test]
    fn a_rate_limited_answer_says_how_long_to_wait() {
        let bridge = serde_json::json!({ "code": "rate_limited",
                                         "message": "too many requests from this bridge",
                                         "details": { "retry_after_secs": 9 } });
        let polls = serde_json::json!({ "code": "rate_limited", "message": "too many polls" });
        for (client, wait, this_bridge) in [
            (
                limited("Retry-After: 17\r\n", bridge.clone()),
                Some(17),
                true,
            ),
            (limited("", bridge), Some(9), true),
            (limited("Retry-After: 5\r\n", polls), Some(5), false),
            // A proxy's refusal: no body this bridge reads, no usable header.
            (limited("Retry-After: soon\r\n", Value::Null), None, false),
        ] {
            let refused = client.notes().expect_err("limited");
            assert!(
                matches!(refused, ApiError::RateLimited { retry_after_secs, this_bridge: b }
                         if retry_after_secs == wait && b == this_bridge),
                "{refused:?}"
            );
        }
        let text = |wait, this_bridge| {
            ApiError::RateLimited {
                retry_after_secs: wait,
                this_bridge,
            }
            .to_string()
        };
        assert_eq!(
            text(Some(17), true),
            "Superstow's rate limit for this bridge was reached. Try again in 17 seconds."
        );
        assert_eq!(
            text(None, false),
            "Superstow is rate limiting requests. Try again in a minute."
        );
        assert!(text(Some(1), true).ends_with("Try again in 1 second."));
        // A zero would read as "now": at least a second.
        assert!(text(Some(0), false).ends_with("Try again in 1 second."));
    }

    /// The server reads a bridge's version from exactly this header, so its
    /// format is pinned here (the server's tests parse the same shape).
    #[test]
    fn every_request_names_the_bridge_and_its_version() {
        let (url, seen) = fake::serve_recorded(vec![]);
        let client = Client::new(&url, Some("pair_1.secret".into())).expect("loopback");
        let _ = client.notes();
        let seen = seen.lock().expect("not poisoned");
        let ua = seen[0]
            .lines()
            .find_map(|l| {
                l.to_ascii_lowercase()
                    .starts_with("user-agent:")
                    .then(|| l[11..].trim().to_string())
            })
            .expect("a User-Agent header");
        assert_eq!(
            ua,
            format!("superstow-bridge/{}", env!("CARGO_PKG_VERSION"))
        );
    }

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
