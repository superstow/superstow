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
