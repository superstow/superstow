//! What the real program writes to stderr as `connect` when that is not a
//! terminal, as when an agent runs it for the person and reads its output.
//!
//! These run `connect` only. What the bridge writes under an agent's MCP client,
//! which keeps stderr in a log, is covered by the unit tests beside
//! `approval_lines` in `src/main.rs`: `only_a_terminal_is_shown_the_secret` and
//! `the_lines_are_picked_by_the_run_and_where_they_go`.

use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Command, Stdio};

const SECRET: &str = "TESTSECRET000000";

/// Whether `output` holds the secret in any form: whole, in the dashed groups
/// of the whole code, or as the first group that code would start it with.
fn holds_secret(output: &str) -> bool {
    output.replace('-', "").contains(SECRET) || output.contains(&SECRET[..4])
}
/// The command a bridge built from source names for `connect`, for its server.
const CONNECT: &str = "superstow-bridge --server https://127.0.0.1:1 connect";

/// The approval secret a waiting request was made with is printed nowhere in
/// `connect`'s output, in the address or in the whole code.
#[test]
fn a_log_never_gets_the_approval_secret() {
    let output = connect_output_until("these five characters on", |_| ());

    assert!(output.contains("these five characters on"), "{output}");
    assert!(!holds_secret(&output), "{output}");
    assert!(!output.contains("#s="), "{output}");
}

/// `connect` with no terminal is often an agent running it for the person. It
/// is not sent to run `connect` again, nor given a page address that the page
/// refuses without its secret: it is given a local address, and a browser on
/// this machine opening it is sent on to the whole approval address.
#[test]
fn connect_in_a_log_leads_a_browser_to_the_page_without_the_secret() {
    connect_output_until("works only on this computer", follow_the_local_address);
}

/// Check `output` from a `connect` still running: the five characters, no
/// secret, and a local address that sends a browser on to the approval page.
fn follow_the_local_address(output: &str) {
    let to_type = output
        .lines()
        .find(|line| line.contains("these five characters on "))
        .and_then(|line| line.rsplit(": ").next())
        .unwrap_or_else(|| panic!("no five characters to type in {output}"));
    assert_eq!(to_type.trim().len(), 5, "{output}");
    assert!(!output.contains("/connect?code="), "{output}");
    assert!(!output.contains(CONNECT), "{output}");
    assert!(!holds_secret(output), "{output}");
    assert!(!output.contains("#s="), "{output}");

    let link = output
        .split_whitespace()
        .find(|word| word.starts_with("http://127.0.0.1:"))
        .unwrap_or_else(|| panic!("no local address in {output}"));
    let (host, path) = link["http://".len()..].split_once('/').unwrap();
    let mut stream = std::net::TcpStream::connect(host).unwrap();
    write!(
        stream,
        "GET /{path} HTTP/1.1\r\nHost: {host}\r\nSec-Fetch-Mode: navigate\r\n\r\n"
    )
    .unwrap();
    let mut answer = String::new();
    stream.read_to_string(&mut answer).unwrap();
    let page = "https://127.0.0.1:1/connect?code=";
    assert!(
        answer.contains(&format!("\r\nLocation: {page}"))
            && answer.contains(&format!("#s={SECRET}\r\n")),
        "{answer}"
    );
}

/// Run `connect` on a waiting request with stderr piped, read until `until`
/// shows or a few lines have, hand that to `while_running` before stopping it,
/// and return all it wrote.
fn connect_output_until(until: &str, while_running: impl FnOnce(&str)) -> String {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("state.json"),
        serde_json::json!({
            "server": "https://127.0.0.1:1",
            "secret_key": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            "pending": { "request_id": "breq_1", "poll_secret": "s",
                         "expires_at": "2099-01-01T00:00:00Z" },
            "approval_secret": SECRET,
        })
        .to_string(),
    )
    .unwrap();

    let mut child = Command::new(env!("CARGO_BIN_EXE_superstow-bridge"))
        .arg("--home")
        .arg(dir.path())
        .arg("connect")
        .env_remove("SUPERSTOW_SERVER")
        // A browser can open here, as on a desktop: on Linux that takes a display.
        .env("DISPLAY", ":0")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stderr = BufReader::new(child.stderr.take().unwrap());
    // The approval lines come first, then a failed poll every few seconds: a
    // few lines are enough to see them all without waiting out the run.
    let mut output = String::new();
    for _ in 0..6 {
        if output.contains(until) || stderr.read_line(&mut output).unwrap() == 0 {
            break;
        }
    }
    // Stop it even if the check fails, so no run is left behind.
    let checked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| while_running(&output)));
    child.kill().unwrap();
    child.wait().unwrap();
    stderr.read_to_string(&mut output).unwrap();
    if let Err(failed) = checked {
        std::panic::resume_unwind(failed);
    }
    output
}
