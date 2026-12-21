//! What the real program writes to stderr as `connect` when that is not a
//! terminal, as when an agent runs it for the person and reads its output.
//!
//! These run `connect` only. What the bridge writes under an agent's MCP client,
//! which keeps stderr in a log, is covered by the unit tests beside
//! `approval_lines` in `src/main.rs`: `only_a_terminal_is_shown_the_secret` and
//! `the_lines_are_picked_by_the_run_and_where_they_go`.

use std::io::{BufRead, BufReader, Read};
use std::process::{Command, Stdio};

const SECRET: &str = "TESTSECRET000000";
/// The command a bridge built from source names for `connect`, for its server.
const CONNECT: &str = "superstow-bridge --server https://127.0.0.1:1 connect";

/// The approval secret a waiting request was made with is printed nowhere in
/// `connect`'s output, in the address or in the whole code.
#[test]
fn a_log_never_gets_the_approval_secret() {
    let output = connect_output_until(CONNECT);

    assert!(output.contains("these five characters on"), "{output}");
    assert!(!output.contains(SECRET), "{output}");
    assert!(!output.contains("#s="), "{output}");
}

/// `connect` with no terminal is often an agent running it for the person. It
/// is not sent to run `connect` again: it is told where to send the person, and
/// given the page's address without the secret, so it can name the page.
#[test]
fn connect_in_a_log_names_the_page_without_the_secret() {
    let output = connect_output_until("own terminal");

    // The page's address holds the code's first five characters only: the five
    // to type on the page are on the line before.
    let to_type = output
        .lines()
        .find(|line| line.contains("these five characters on "))
        .and_then(|line| line.rsplit(": ").next())
        .unwrap_or_else(|| panic!("no five characters to type in {output}"));
    assert_eq!(to_type.trim().len(), 5, "{output}");
    let page = "https://127.0.0.1:1/connect?code=";
    let named = output
        .lines()
        .find(|line| line.contains(page))
        .unwrap_or_else(|| panic!("no page address in {output}"));
    let linked = named.trim_end().rsplit("code=").next().unwrap_or("");
    assert_eq!(linked.len(), 5, "{named}");
    assert!(!linked.contains(to_type.trim()), "{named}");
    assert!(output.contains("browser"), "{output}");
    assert!(
        output.contains(&format!("run `{CONNECT}` in their own terminal")),
        "{output}"
    );
    assert!(
        !output.contains("in a terminal for the address"),
        "{output}"
    );
    assert!(!output.contains(SECRET), "{output}");
    assert!(!output.contains("#s="), "{output}");
}

/// Run `connect` on a waiting request with stderr piped, read until `until`
/// shows or a few lines have, and return all it wrote.
fn connect_output_until(until: &str) -> String {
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
    child.kill().unwrap();
    child.wait().unwrap();
    stderr.read_to_string(&mut output).unwrap();
    output
}
