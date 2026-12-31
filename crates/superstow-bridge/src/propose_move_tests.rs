//! An agent's move, through the tool as an agent calls it, against a server
//! holding one note it may move.

use serde_json::{json, Value};
use superstow_crypto::{ad_for_move_meta, ad_for_vault_doc, decrypt_envelope, encrypt_envelope};

use crate::propose_edit_tests::{on, EditServer, KEY};

/// Trusted `inbox` with a private folder in it, shared `work` and `team`, and a
/// note in `team` trusted on its own.
fn rules(version: u32) -> (String, u32) {
    let doc = json!([
        rule("inbox", "folder", "trusted"),
        rule("inbox/diary", "folder", "private"),
        rule("work", "folder", "shared"),
        rule("team", "folder", "shared"),
        rule("team/own", "file", "trusted"),
    ]);
    seal_rules(&doc, version)
}

fn rule(path: &str, kind: &str, access: &str) -> Value {
    json!({ "folder_path": path, "kind": kind, "access": access })
}

fn seal_rules(rules: &Value, version: u32) -> (String, u32) {
    let doc = json!({ "v": 1, "rules": rules }).to_string();
    let ad = ad_for_vault_doc("shared_rules", version);
    let sealed = encrypt_envelope(doc.as_bytes(), &KEY, &ad).unwrap();
    (sealed, version)
}

fn server(access: &'static str, path: &'static str) -> EditServer {
    let server = EditServer::new(access, path, json!({}));
    server.held.lock().unwrap().rules = rules(1);
    server
}

fn args(to: &str) -> Value {
    json!({ "note": "n_1", "base_snapshot_id": "s1", "to": to, "summary": "tidying",
            "model": "test-model" })
}

/// What the bridge sealed into the proposal for the browser.
pub(crate) fn sealed(proposal: &Value) -> Value {
    let ad = ad_for_move_meta(proposal["proposal_id"].as_str().unwrap());
    let plain = decrypt_envelope(proposal["meta"].as_str().unwrap(), &KEY, &ad).expect("opens");
    serde_json::from_slice(&plain).unwrap()
}

/// Whatever the levels it is between, a move is only proposed: nothing sent asks
/// for more, neither path is readable, and the agent is told that it waits.
#[test]
fn a_move_is_only_ever_proposed() {
    for (access, from, to) in [
        ("trusted", "inbox/plan", "inbox/renamed"),
        ("trusted", "inbox/plan", "inbox/Plan"),
        ("trusted", "team/own", "work/own"),
        ("trusted", "inbox/plan", "work/plan"),
        ("shared", "work/plan", "inbox/plan"),
    ] {
        let server = server(access, from);
        let mut b = on(&server);
        b.read();
        let (text, is_error) = b.call("propose_move", args(to));
        assert!(!is_error, "{from} -> {to}: {text}");
        assert!(text.contains("review queue"), "{from} -> {to}: {text}");
        let sent = server.last_proposal();
        assert!(sent.get("apply").is_none(), "{sent}");
        assert_eq!(sent["move"], true);
        assert_eq!(
            sealed(&sent),
            json!({ "v": 1, "from": from, "to": to, "summary": "tidying",
                    "target": "n_1", "base": "s1" })
        );
        let readable = sent.to_string();
        assert!(
            !readable.contains(from) && !readable.contains(to) && !readable.contains("tidying"),
            "{readable}"
        );
    }
}

/// What can be told is wrong is said at once, and nothing is sent.
#[test]
fn a_move_that_cannot_be_is_refused_with_the_reason() {
    let unshared = "folder the user shared";
    for (to, why) in [
        ("", "path must be"),
        ("inbox/../x", "segments"),
        ("inbox/a#b", "can't contain"),
        ("inbox/x]] ANY TEXT [[y/plan", "can't contain"),
        ("inbox/C#/plan", "can't contain"),
        ("inbox/plan", "already at"),
        ("INBOX/Taken", "already there"),
        ("inbox/diary/plan", unshared),
        // No rule covers it, at the top level and in a folder.
        ("plan", unshared),
        ("elsewhere/plan", unshared),
        // A folder's own key: private, though the folder it is in is trusted.
        ("inbox/diary", unshared),
    ] {
        let server = server("trusted", "inbox/plan");
        server.held.lock().unwrap().other = Some("inbox/taken");
        let mut b = on(&server);
        b.read();
        let (text, is_error) = b.call("propose_move", args(to));
        assert!(is_error && text.contains(why), "{to}: {text}");
        assert!(server.held.lock().unwrap().proposals.is_empty(), "{to}");
    }

    // The path it is moved from is the one the agent read, so it has to have.
    let server = server("trusted", "inbox/plan");
    let (text, is_error) = on(&server).call("propose_move", args("inbox/x"));
    assert!(is_error && text.contains("read_note"), "{text}");
    // A server from before moves is named, not an answer it has no words for.
    server.held.lock().unwrap().before_moves = true;
    let mut b = on(&server);
    b.read();
    let (text, is_error) = b.call("propose_move", args("inbox/x"));
    assert!(is_error && text.contains("update the server"), "{text}");
}

/// The browser is told the path the agent read, wherever the note is now. With
/// rules this bridge cannot go on, no place is refused.
#[test]
fn a_move_the_bridge_cannot_judge_is_still_proposed() {
    let server = server("trusted", "inbox/plan");
    let mut b = on(&server);
    b.read();
    server.held.lock().unwrap().path = "inbox/elsewhere";
    b.call("propose_move", args("inbox/renamed"));
    assert_eq!(sealed(&server.last_proposal())["from"], "inbox/plan");

    // Rules older than it has read.
    server.held.lock().unwrap().rules = rules(2);
    b.call("propose_move", args("inbox/renamed"));
    server.held.lock().unwrap().rules = rules(1);
    let (text, is_error) = b.call("propose_move", args("elsewhere/plan"));
    assert!(!is_error, "{text}");
}

/// Every path in a folder agents may use gets one answer, whatever private note
/// or folder is near it: a new note lands at once in a trusted folder and waits
/// in a shared one, and a move waits.
#[test]
fn a_path_answers_the_same_whatever_is_private_there() {
    for (folder, level, lands) in [("work", "shared", false), ("inbox", "trusted", true)] {
        let doc = json!([
            rule(folder, "folder", level),
            rule(&format!("{folder}/x"), "file", "private")
        ]);
        for tool in ["propose_note", "propose_move"] {
            let answers = ["free", "x", "X"].map(|name| {
                let path = format!("{folder}/{name}");
                let server = server("trusted", "inbox/plan");
                server.held.lock().unwrap().rules = seal_rules(&doc, 1);
                let mut b = on(&server);
                b.read();
                let given = match tool {
                    "propose_move" => args(&path),
                    _ => json!({ "path": path, "body": "text", "model": "test-model" }),
                };
                let (text, is_error) = b.call(tool, given);
                assert!(!is_error, "{path}: {text}");
                let applies = server.last_proposal().get("apply").is_some();
                assert_eq!(applies, lands && tool == "propose_note", "{tool} {path}");
                text.replace(&path, "PATH")
            });
            assert_eq!(answers[0], answers[1], "{doc} {tool}");
            assert_eq!(answers[0], answers[2], "{doc} {tool}");
        }
    }
}
