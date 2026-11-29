//! What the real program writes to stderr when that is not a terminal, as under an
//! agent's MCP client, which keeps it in a log.

use std::io::{BufRead, BufReader, Read};
use std::process::{Command, Stdio};

const SECRET: &str = "TESTSECRET000000";

#[test]
fn a_log_never_gets_the_approval_secret() {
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
    // The waiting request is shown first, before the first poll fails.
    let mut output = String::new();
    while !output.contains("superstow-bridge connect") && !output.contains("If the address") {
        assert_ne!(stderr.read_line(&mut output).unwrap(), 0, "{output}");
    }
    child.kill().unwrap();
    child.wait().unwrap();
    stderr.read_to_string(&mut output).unwrap();

    assert!(output.contains("The short code"), "{output}");
    assert!(!output.contains(SECRET), "{output}");
    assert!(!output.contains("#s="), "{output}");
}

/// `connect` with no terminal is often an agent running it for the person. It
/// is not sent to run `connect` again: it is told where to send the person, and
/// given the page's address without the secret, so it can name the page.
#[test]
fn connect_in_a_log_names_the_page_without_the_secret() {
    let output = connect_output_until("own terminal");

    let code = output
        .split("The short code: ")
        .nth(1)
        .and_then(|rest| rest.split('.').next())
        .unwrap_or_else(|| panic!("no short code in {output}"));
    let page = format!("https://127.0.0.1:1/connect?code={code}");
    let named = output
        .lines()
        .find(|line| line.contains(&page))
        .unwrap_or_else(|| panic!("no page address in {output}"));
    assert!(named.trim_end().ends_with(&page), "{named}");
    assert!(output.contains("browser"), "{output}");
    assert!(
        output.contains("run `superstow-bridge connect` in their own terminal"),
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
