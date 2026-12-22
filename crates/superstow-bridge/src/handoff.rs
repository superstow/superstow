//! A way back to the approval page from the agent's chat, in any browser.
//!
//! The approval address carries the approval secret after its `#`, and the
//! secret never goes in front of the agent: the agent, its provider and anything
//! steering it would see it, and with it and the code anyone could approve this
//! bridge onto their own account. So when the page that opened is lost (closed,
//! or opened in a browser the person does not use for superstow), the agent is
//! given a local address instead. Opened in a browser on this machine, it sends
//! that browser on to the approval address of the request waiting now.
//!
//! What it gives out, and to whom:
//!
//! - It listens on 127.0.0.1 only, so nothing off this machine can reach it.
//! - The path is a random token made for this run, which only the agent's
//!   chat holds. A request for any other path gets nothing.
//! - The Host must be this address, so a web page that points its own name at
//!   127.0.0.1 (DNS rebinding) gets nothing.
//! - Only a browser navigating to it (`Sec-Fetch-Mode: navigate`) is sent on.
//!   A tool that fetches the address, such as an agent's own, gets nothing; a
//!   program that fakes the header could as well read this bridge's state file,
//!   which holds the secret, so that is no new exposure.
//! - Once nothing waits (approved, or a new request not made yet), it sends
//!   nowhere.
//!
//! The person still types the five characters on the page: this only gets the
//! browser there with the secret, as the page that opened would have.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// The most of a request read: a browser's request line and headers fit well
/// inside it.
const HEAD_MAX_BYTES: usize = 8 * 1024;

/// How long one connection may take to send its whole request, so a client
/// that sends nothing, or a byte at a time, cannot hold up the next: the
/// connections are answered one by one.
const READ_TIMEOUT: Duration = Duration::from_secs(2);

/// The local address, and the approval address it sends a browser on to.
pub struct Handoff {
    link: String,
    target: Arc<Mutex<Option<String>>>,
}

impl Handoff {
    /// Listen on a free local port. `None` if none could be had: the agent is
    /// then given the other ways to the page.
    pub fn start() -> Option<Self> {
        let listener = TcpListener::bind("127.0.0.1:0").ok()?;
        let port = listener.local_addr().ok()?.port();
        let token = uuid::Uuid::new_v4().simple().to_string();
        let target: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let served = Arc::clone(&target);
        let guard = Guard { port, token };
        let link = format!("http://127.0.0.1:{port}/{}", guard.token);
        std::thread::Builder::new()
            .name("approval-handoff".into())
            .spawn(move || {
                for stream in listener.incoming().flatten() {
                    let target = served.lock().map(|t| t.clone()).unwrap_or(None);
                    // One that fails is that client's loss alone.
                    let _ = answer(stream, &guard, target.as_deref());
                }
            })
            .ok()?;
        Some(Self { link, target })
    }

    /// The address to give the agent.
    pub fn link(&self) -> &str {
        &self.link
    }

    /// Send a browser on to `url` from now on, or, with `None`, nowhere.
    pub fn point_at(&self, url: Option<String>) {
        if let Ok(mut target) = self.target.lock() {
            *target = url;
        }
    }
}

/// What a request has to match to be sent on.
struct Guard {
    port: u16,
    token: String,
}

fn answer(mut stream: TcpStream, guard: &Guard, target: Option<&str>) -> std::io::Result<()> {
    let deadline = Instant::now() + READ_TIMEOUT;
    let head = read_head(&mut stream, deadline)?;
    stream.set_write_timeout(Some(READ_TIMEOUT))?;
    stream.write_all(respond(&head, guard, target).as_bytes())?;
    stream.flush()
}

/// The request line and headers, up to the blank line or `HEAD_MAX_BYTES`,
/// read by `deadline` or not at all.
fn read_head(stream: &mut TcpStream, deadline: Instant) -> std::io::Result<String> {
    let mut head = Vec::new();
    let mut chunk = [0u8; 1024];
    while head.len() < HEAD_MAX_BYTES && !head.windows(4).any(|w| w == b"\r\n\r\n") {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(std::io::ErrorKind::TimedOut.into());
        }
        stream.set_read_timeout(Some(left))?;
        let n = stream.read(&mut chunk)?;
        if n == 0 {
            break;
        }
        head.extend_from_slice(&chunk[..n]);
    }
    Ok(String::from_utf8_lossy(&head).into_owned())
}

/// The whole response to a request whose line and headers are `head`.
fn respond(head: &str, guard: &Guard, target: Option<&str>) -> String {
    let plain = |status: &str, text: &str| {
        format!(
            "HTTP/1.1 {status}\r\nContent-Type: text/plain; charset=utf-8\r\n\
             X-Content-Type-Options: nosniff\r\nCache-Control: no-store\r\n\
             Content-Length: {}\r\nConnection: close\r\n\r\n{text}",
            text.len()
        )
    };
    let mut request = head.split("\r\n").next().unwrap_or("").split(' ');
    let (method, path) = (request.next().unwrap_or(""), request.next().unwrap_or(""));
    let header = |name: &str| {
        head.split("\r\n").skip(1).find_map(|line| {
            let (key, value) = line.split_once(':')?;
            key.trim()
                .eq_ignore_ascii_case(name)
                .then(|| value.trim().to_string())
        })
    };
    let expected = format!("/{}", guard.token);
    let host_ok = header("host").is_some_and(|host| {
        [
            format!("127.0.0.1:{}", guard.port),
            format!("localhost:{}", guard.port),
        ]
        .iter()
        .any(|h| host.eq_ignore_ascii_case(h))
    });
    if method != "GET" || !same(path, &expected) || !host_ok {
        return plain("404 Not Found", "Not found.");
    }
    if !header("sec-fetch-mode").is_some_and(|m| m.eq_ignore_ascii_case("navigate")) {
        return plain(
            "403 Forbidden",
            "Open this address in your web browser, on the computer the bridge runs on.",
        );
    }
    let Some(target) = target else {
        return plain(
            "410 Gone",
            "This bridge is not waiting for approval now. If it is not approved yet, ask your \
             agent to try again, then open the address it gives.",
        );
    };
    format!(
        "HTTP/1.1 303 See Other\r\nLocation: {target}\r\nCache-Control: no-store\r\n\
         Referrer-Policy: no-referrer\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    )
}

/// Compare a path with the token's in time that does not depend on where they
/// differ, so the token cannot be found a character at a time.
fn same(path: &str, expected: &str) -> bool {
    path.len() == expected.len()
        && path
            .bytes()
            .zip(expected.bytes())
            .fold(0u8, |diff, (a, b)| diff | (a ^ b))
            == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Only a browser opening this run's own address on this machine is sent on
    /// to the page, and only while a request waits. Anything else is told
    /// nothing of the address it would go to.
    #[test]
    fn only_a_browser_opening_this_address_is_sent_on_while_a_request_waits() {
        let guard = Guard {
            port: 4100,
            token: "a".repeat(32),
        };
        let page = "https://superstow.example/connect?code=AAAAA#s=SECRET";
        let path = format!("/{}", guard.token);
        let browser = "Sec-Fetch-Mode: navigate\r\nSec-Fetch-Dest: document\r\n";
        for (what, method, path, host, headers, waiting, sent_on) in [
            (
                "a browser",
                "GET",
                path.as_str(),
                "127.0.0.1:4100",
                browser,
                true,
                true,
            ),
            (
                "by name",
                "GET",
                path.as_str(),
                "LOCALHOST:4100",
                browser,
                true,
                true,
            ),
            (
                "nothing waits",
                "GET",
                path.as_str(),
                "127.0.0.1:4100",
                browser,
                false,
                false,
            ),
            (
                "a fetching tool",
                "GET",
                path.as_str(),
                "127.0.0.1:4100",
                "",
                true,
                false,
            ),
            (
                "a fetch from a page",
                "GET",
                path.as_str(),
                "127.0.0.1:4100",
                "Sec-Fetch-Mode: cors\r\n",
                true,
                false,
            ),
            (
                "another token",
                "GET",
                "/bbbb",
                "127.0.0.1:4100",
                browser,
                true,
                false,
            ),
            (
                "the token cut short",
                "GET",
                &path[..20],
                "127.0.0.1:4100",
                browser,
                true,
                false,
            ),
            (
                "a rebound name",
                "GET",
                path.as_str(),
                "evil.example:4100",
                browser,
                true,
                false,
            ),
            (
                "another port",
                "GET",
                path.as_str(),
                "127.0.0.1:4101",
                browser,
                true,
                false,
            ),
            (
                "a post",
                "POST",
                path.as_str(),
                "127.0.0.1:4100",
                browser,
                true,
                false,
            ),
        ] {
            let head = format!("{method} {path} HTTP/1.1\r\nHost: {host}\r\n{headers}\r\n");
            let answer = respond(&head, &guard, waiting.then_some(page));
            assert_eq!(
                answer.contains(&format!("\r\nLocation: {page}\r\n")),
                sent_on,
                "{what}: {answer}"
            );
            assert_eq!(answer.contains("SECRET"), sent_on, "{what}: {answer}");
        }
    }

    /// One client sending its request a byte at a time, each in time for the
    /// read before, cannot hold the address up for the browser after it.
    #[test]
    fn a_slow_client_does_not_hold_up_the_next() {
        let handoff = Handoff::start().expect("a local port");
        let host = handoff.link()["http://".len()..]
            .split_once('/')
            .expect("a path")
            .0
            .to_string();
        let mut slow = TcpStream::connect(&host).unwrap();
        let trickle = std::thread::spawn(move || {
            let started = Instant::now();
            while started.elapsed() < READ_TIMEOUT * 5 {
                if slow.write_all(b"G").is_err() {
                    return;
                }
                std::thread::sleep(READ_TIMEOUT / 4);
            }
        });
        std::thread::sleep(READ_TIMEOUT / 4);

        let mut next = TcpStream::connect(&host).unwrap();
        next.set_read_timeout(Some(READ_TIMEOUT * 3)).unwrap();
        write!(next, "GET / HTTP/1.1\r\nHost: {host}\r\n\r\n").unwrap();
        let mut answer = String::new();
        next.read_to_string(&mut answer)
            .expect("answered before the slow client finished");
        assert!(answer.starts_with("HTTP/1.1 404"), "{answer}");
        trickle.join().unwrap();
    }
}
