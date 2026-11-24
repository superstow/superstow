//! MCP over stdio: newline-delimited JSON-RPC 2.0 on stdin and stdout.
//!
//! Only stdout carries protocol messages; everything a person should read
//! (the approval code, errors) goes to stderr or into a tool result.

use std::io::{BufRead, Write};

use serde_json::{json, Map, Value};

use crate::api::HEADS_PER_REQUEST;
use crate::vault::{Provenance, Vault, VaultError};

const PROTOCOL_VERSION: &str = "2025-06-18";
/// How many results a list or search returns unless asked for fewer.
const DEFAULT_LIMIT: usize = 50;
const MAX_LIMIT: usize = 500;

/// What the tools run against: an opened vault, or the reason there is none
/// yet (not approved), which every tool call reports instead of failing.
pub trait Backend {
    fn vault(&mut self) -> Result<&mut Vault, String>;
    /// Forget the opened vault, so the next call opens it again (after the
    /// shared key rotated, say).
    fn reset(&mut self) {}
    /// A line to show once, ahead of the next successful tool result (which
    /// account a newly approved bridge joined).
    fn take_notice(&mut self) -> Option<String> {
        None
    }
    /// Keep what a call learned for the next run (the highest rules version read).
    fn record(&mut self) {}
}

const INSTRUCTIONS: &str =
    "superstow is the user's notes. You can read only the notes they shared \
with agents, and what you write is a proposal: on a note or folder they marked trusted it can land \
at once, depending on their plan, otherwise it waits for them to review it. Read a note before \
proposing an edit to it, and pass the snapshot_id you read as base_snapshot_id.";

fn tools() -> Value {
    json!([
        {
            "name": "list_notes",
            "description": "List the notes shared with you: path, id, and level: trusted (your edits can land at once) or shared (they are reviewed).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "folder": { "type": "string", "description": "Only notes at or under this folder path." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": MAX_LIMIT }
                }
            }
        },
        {
            "name": "read_note",
            "description": "Read one shared note's body and frontmatter, by id or path. Returns the snapshot_id to pass to propose_edit.",
            "inputSchema": {
                "type": "object",
                "properties": { "note": { "type": "string", "description": "A note id or exact path." } },
                "required": ["note"]
            }
        },
        {
            "name": "search_notes",
            "description": "Search the shared notes' titles, frontmatter and text. Every word must appear.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": MAX_LIMIT }
                },
                "required": ["query"]
            }
        },
        {
            "name": "propose_note",
            "description": "Propose a new note. In a trusted folder it can be created at once, depending on the user's plan; otherwise it waits for review.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Folder path and title, e.g. research/llm-evals." },
                    "body": { "type": "string", "description": "Markdown." },
                    "frontmatter": { "type": "object", "description": "Optional flat key/value metadata." },
                    "summary": { "type": "string", "description": "One line on why, shown to the reviewer." },
                    "model": { "type": "string" }
                },
                "required": ["path", "body"]
            }
        },
        {
            "name": "propose_edit",
            "description": "Propose a replacement body for a shared note. On a trusted note it can land at once, depending on the user's plan, if nobody changed it since you read it; otherwise it waits for review.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "note": { "type": "string", "description": "A note id or exact path." },
                    "base_snapshot_id": { "type": "string", "description": "The snapshot_id read_note returned." },
                    "body": { "type": "string", "description": "The whole new body, markdown." },
                    "summary": { "type": "string" },
                    "model": { "type": "string" }
                },
                "required": ["note", "base_snapshot_id", "body"]
            }
        }
    ])
}

fn text_result(text: String, is_error: bool) -> Value {
    json!({ "content": [{ "type": "text", "text": text }], "isError": is_error })
}

fn arg_str<'a>(args: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str)
}

fn limit(args: &Map<String, Value>) -> usize {
    args.get("limit")
        .and_then(Value::as_u64)
        .map_or(DEFAULT_LIMIT, |n| (n as usize).clamp(1, MAX_LIMIT))
}

fn call_tool(backend: &mut dyn Backend, name: &str, args: &Map<String, Value>) -> Value {
    for attempt in 0..2 {
        let vault = match backend.vault() {
            Ok(v) => v,
            Err(message) => return text_result(message, true),
        };
        let ran = run_tool(vault, name, args);
        backend.record();
        match ran {
            Ok(text) => {
                let text = match backend.take_notice() {
                    Some(notice) => format!("{notice}\n\n{text}"),
                    None => text,
                };
                return text_result(text, false);
            }
            // The shared key moved on (a bridge was disconnected and the key
            // rotated), or this bridge was disconnected: open the vault again,
            // which starts a new approval for a token refused, and retry once.
            Err(e) if attempt == 0 && key_changed(&e) => backend.reset(),
            Err(e) => return text_result(e.to_string(), true),
        }
    }
    text_result("The bridge could not reopen the vault.".into(), true)
}

fn key_changed(e: &VaultError) -> bool {
    matches!(
        e,
        VaultError::KeyUnopenable
            | VaultError::OlderKey
            | VaultError::Api(crate::api::ApiError::Unauthorised)
            | VaultError::Api(crate::api::ApiError::Server { status: 409, .. })
    )
}

fn run_tool(
    vault: &mut Vault,
    name: &str,
    args: &Map<String, Value>,
) -> Result<String, VaultError> {
    // Only the model name travels readable. The summary is the agent's words
    // about the note, so it goes sealed with the proposal, never here.
    let provenance = Provenance {
        model: arg_str(args, "model").map(|m| m.chars().take(100).collect()),
        session_id: None,
    };
    match name {
        "list_notes" => {
            let folder = arg_str(args, "folder").map(|f| f.trim_matches('/').to_string());
            let n = limit(args);
            let notes = vault.notes()?;
            let lines: Vec<String> = notes
                .iter()
                .filter(|note| match (&folder, &note.path) {
                    (None, _) => true,
                    (Some(f), Some(p)) => p == f || p.starts_with(&format!("{f}/")),
                    (Some(_), None) => false,
                })
                .take(n)
                .map(|note| {
                    format!(
                        "{}  ({}, {})",
                        note.path.as_deref().unwrap_or("(unfiled)"),
                        note.note_id,
                        note.access
                    )
                })
                .collect();
            Ok(if lines.is_empty() {
                "No shared notes here. The user shares notes and folders from the superstow web app."
                    .into()
            } else {
                lines.join("\n")
            })
        }
        "read_note" => {
            let wanted = arg_str(args, "note")
                .ok_or_else(|| VaultError::Invalid("note is required".into()))?;
            let note = vault.find(wanted)?;
            let body = vault.body(&note.note_id)?;
            Ok(format!(
                "path: {}\nid: {}\naccess: {}\nsnapshot_id: {}\nfrontmatter: {}\n\n{}",
                note.path.as_deref().unwrap_or("(unfiled)"),
                note.note_id,
                note.access,
                body.snapshot_id,
                Value::Object(note.frontmatter.clone()),
                body.text
            ))
        }
        "search_notes" => {
            let query = arg_str(args, "query").unwrap_or("").to_lowercase();
            let terms: Vec<&str> = query.split_whitespace().take(16).collect();
            if terms.is_empty() {
                return Err(VaultError::Invalid("query is required".into()));
            }
            let n = limit(args);
            let notes = vault.notes()?.to_vec();
            let mut hits = Vec::new();
            let mut unreadable = 0;
            // A batch read's worth at a time, so a search that has its hits
            // early reads no further.
            'notes: for chunk in notes.chunks(HEADS_PER_REQUEST) {
                let heads: Vec<String> = chunk
                    .iter()
                    .map(|note| {
                        format!(
                            "{} {}",
                            note.path.as_deref().unwrap_or(""),
                            Value::Object(note.frontmatter.clone())
                        )
                        .to_lowercase()
                    })
                    .collect();
                let unmatched: Vec<&str> = chunk
                    .iter()
                    .zip(&heads)
                    .filter(|(_, head)| !terms.iter().all(|t| head.contains(t)))
                    .map(|(note, _)| note.note_id.as_str())
                    .collect();
                // A note deleted since the listing is left out, and one that
                // will not open is counted and said. A failed request ends
                // the search: answering that nothing matched when notes went
                // unread would be a wrong answer.
                let bodies = vault.bodies(&unmatched)?;
                unreadable += bodies.unreadable;
                for (note, head) in chunk.iter().zip(&heads) {
                    let body = bodies
                        .texts
                        .get(&note.note_id)
                        .map(|b| b.to_lowercase())
                        .unwrap_or_default();
                    if terms.iter().all(|t| head.contains(t) || body.contains(t)) {
                        hits.push(format!(
                            "{}  ({})",
                            note.path.as_deref().unwrap_or("(unfiled)"),
                            note.note_id
                        ));
                        if hits.len() >= n {
                            break 'notes;
                        }
                    }
                }
            }
            Ok(match (hits.is_empty(), unreadable) {
                (true, 0) => "No shared note matches.".into(),
                (true, n) => {
                    format!("No match in the notes that could be read; {n} could not be read.")
                }
                (false, 0) => hits.join("\n"),
                (false, 1) => format!("{}\n\n1 shared note could not be read.", hits.join("\n")),
                (false, n) => format!("{}\n\n{n} shared notes could not be read.", hits.join("\n")),
            })
        }
        "propose_note" => {
            let path = arg_str(args, "path")
                .ok_or_else(|| VaultError::Invalid("path is required".into()))?;
            let body = arg_str(args, "body")
                .ok_or_else(|| VaultError::Invalid("body is required".into()))?;
            let frontmatter = args
                .get("frontmatter")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            let res = vault.propose_note(
                path,
                body,
                frontmatter,
                arg_str(args, "summary"),
                &provenance,
            )?;
            Ok(describe(&res, path))
        }
        "propose_edit" => {
            let wanted = arg_str(args, "note")
                .ok_or_else(|| VaultError::Invalid("note is required".into()))?;
            let base = arg_str(args, "base_snapshot_id").ok_or_else(|| {
                VaultError::Invalid("base_snapshot_id is required; read the note first".into())
            })?;
            let body = arg_str(args, "body")
                .ok_or_else(|| VaultError::Invalid("body is required".into()))?;
            let note = vault.find(wanted)?;
            let res =
                vault.propose_edit(&note, base, body, arg_str(args, "summary"), &provenance)?;
            Ok(describe(
                &res,
                note.path.as_deref().unwrap_or(&note.note_id),
            ))
        }
        other => Err(VaultError::Invalid(format!("unknown tool {other}"))),
    }
}

fn describe(res: &Value, path: &str) -> String {
    if res["status"] == "applied" {
        format!("Saved to {path}. It is in a trusted place, so it landed at once; the user can undo it.")
    } else {
        format!("Proposed for {path}. It waits in the user's review queue.")
    }
}

/// Handle one JSON-RPC message. Returns the response, or `None` for a
/// notification.
pub fn handle(backend: &mut dyn Backend, msg: &Value) -> Option<Value> {
    let id = msg.get("id").cloned();
    let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
    let ok = |result: Value| json!({ "jsonrpc": "2.0", "id": id, "result": result });
    let err = |code: i64, message: &str| json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } });
    id.as_ref()?;
    Some(match method {
        "initialize" => ok(json!({
            "protocolVersion": msg["params"]["protocolVersion"].as_str().unwrap_or(PROTOCOL_VERSION),
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "superstow", "version": env!("CARGO_PKG_VERSION") },
            "instructions": INSTRUCTIONS,
        })),
        "ping" => ok(json!({})),
        "tools/list" => ok(json!({ "tools": tools() })),
        "tools/call" => {
            let name = msg["params"]["name"].as_str().unwrap_or("");
            let empty = Map::new();
            let args = msg["params"]["arguments"].as_object().unwrap_or(&empty);
            ok(call_tool(backend, name, args))
        }
        _ => err(-32601, "method not found"),
    })
}

/// Serve until stdin closes.
pub fn serve(backend: &mut dyn Backend) -> std::io::Result<()> {
    let stdin = std::io::stdin();
    let mut out = std::io::stdout().lock();
    for line in stdin.lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let response = match serde_json::from_str::<Value>(&line) {
            Ok(msg) => handle(backend, &msg),
            Err(_) => Some(json!({
                "jsonrpc": "2.0", "id": null,
                "error": { "code": -32700, "message": "parse error" }
            })),
        };
        if let Some(r) = response {
            writeln!(out, "{r}")?;
            out.flush()?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::tests::NoteServer;

    struct NotConnected;
    impl Backend for NotConnected {
        fn vault(&mut self) -> Result<&mut Vault, String> {
            Err("Approve this bridge in your browser first.".into())
        }
    }

    /// Opens the vault from each server in turn, the next one after every
    /// reset, carrying the highest key opened as the bridge does.
    struct Reopens {
        pair: superstow_crypto::bridge_wrap::BridgeKeyPair,
        servers: Vec<String>,
        opened: usize,
        highest: u32,
        vault: Option<Vault>,
    }
    impl Backend for Reopens {
        fn vault(&mut self) -> Result<&mut Vault, String> {
            if self.vault.is_none() {
                let server = self.servers.get(self.opened).ok_or("no server left")?;
                self.opened += 1;
                let client = crate::api::Client::new(server, Some("pair_1.secret".into()))
                    .map_err(|e| e.to_string())?;
                let v = Vault::open(
                    client,
                    &self.pair,
                    None,
                    self.highest,
                    Some(crate::vault::tests::APPROVED),
                )
                .map_err(|e| e.to_string())?;
                self.highest = self.highest.max(v.key_version());
                self.vault = Some(v);
            }
            self.vault.as_mut().ok_or_else(|| "not opened".into())
        }
        fn reset(&mut self) {
            self.vault = None;
        }
    }

    /// A server at shared key `version` whose one listed note is sealed
    /// under `row_key`, and which takes proposals.
    fn at(
        pair: &superstow_crypto::bridge_wrap::BridgeKeyPair,
        version: u32,
        row_key: u32,
    ) -> String {
        crate::vault::tests::serve_at(
            pair,
            version,
            vec![
                (
                    "GET",
                    "/bridge/notes".into(),
                    json!([{ "note_id": "n_1", "meta": null, "access": "shared",
                             "seal_key": row_key }])
                    .to_string(),
                ),
                ("GET", "/bridge/rules".into(), "null".into()),
                ("POST", "/bridge/proposals".into(), "{}".into()),
            ],
        )
    }

    fn propose(backend: &mut Reopens) -> Value {
        let args = json!({ "path": "inbox/x", "body": "agent text" });
        call_tool(backend, "propose_note", args.as_object().unwrap())
    }

    fn reopens(
        pair: superstow_crypto::bridge_wrap::BridgeKeyPair,
        servers: Vec<String>,
    ) -> Reopens {
        Reopens {
            pair,
            servers,
            opened: 0,
            highest: 0,
            vault: None,
        }
    }

    /// After a rotation the open session is on the old key while the notes
    /// name the new one: the bridge opens again once, with the new wrap.
    #[test]
    fn a_proposal_after_a_rotation_reopens_with_the_new_key() {
        let pair = superstow_crypto::bridge_wrap::BridgeKeyPair::generate();
        let servers = vec![at(&pair, 1, 2), at(&pair, 2, 2)];
        let mut b = reopens(pair, servers);
        let res = propose(&mut b);
        assert_eq!(res["isError"], false, "{res}");
        assert_eq!(b.opened, 2);
    }

    /// A server that keeps handing out the old wrap is refused after the one
    /// reopen, not retried until it gives in.
    #[test]
    fn a_server_still_on_the_old_key_is_refused_after_one_reopen() {
        let pair = superstow_crypto::bridge_wrap::BridgeKeyPair::generate();
        let servers = vec![at(&pair, 1, 2), at(&pair, 1, 2), at(&pair, 2, 2)];
        let mut b = reopens(pair, servers);
        let res = propose(&mut b);
        assert_eq!(res["isError"], true, "{res}");
        assert!(
            res["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("older shared key"),
            "{res}"
        );
        assert_eq!(b.opened, 2);
    }

    /// The reopen cannot go below the key already opened.
    #[test]
    fn the_reopen_refuses_an_older_key_than_the_one_it_replaced() {
        let pair = superstow_crypto::bridge_wrap::BridgeKeyPair::generate();
        let servers = vec![at(&pair, 2, 3), at(&pair, 1, 1)];
        let mut b = reopens(pair, servers);
        let res = propose(&mut b);
        assert_eq!(res["isError"], true, "{res}");
        assert!(
            res["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("older shared key"),
            "{res}"
        );
        assert_eq!(b.opened, 2);
    }

    /// A bridge on a [`NoteServer`], opened on its first tool call.
    struct OnServer<'a> {
        server: &'a NoteServer,
        vault: Option<Vault>,
    }
    impl Backend for OnServer<'_> {
        fn vault(&mut self) -> Result<&mut Vault, String> {
            Ok(self.vault.get_or_insert_with(|| self.server.open()))
        }
    }

    fn on(server: &NoteServer) -> OnServer<'_> {
        OnServer {
            server,
            vault: None,
        }
    }

    /// Call `tool`, returning its text, whether it is an error, and the
    /// requests the server was asked meanwhile.
    fn run(b: &mut OnServer<'_>, tool: &str, args: Value) -> (String, bool, Vec<String>) {
        let from = b.server.asked();
        let res = call_tool(b, tool, args.as_object().expect("an object"));
        (
            res["content"][0]["text"].as_str().unwrap_or("").to_string(),
            res["isError"] == true,
            b.server.lines_since(from),
        )
    }

    /// The kinds of request among `asked`, counted.
    fn tally(asked: &[String]) -> std::collections::BTreeMap<&str, usize> {
        let mut kinds = std::collections::BTreeMap::new();
        for line in asked {
            let kind = match line.as_str() {
                "GET /api/v1/bridge/session" => "session",
                "GET /api/v1/bridge/notes" => "listing",
                "POST /api/v1/bridge/notes/heads" => "heads",
                l if l.starts_with("GET /api/v1/bridge/notes/") => "one note",
                _ => "other",
            };
            *kinds.entry(kind).or_insert(0) += 1;
        }
        kinds
    }

    /// A search reads the bodies it needs a hundred to a request, and none it
    /// already holds at their current head.
    #[test]
    fn a_search_over_500_notes_costs_a_handful_of_requests() {
        let server = NoteServer::new(500, usize::MAX);
        let mut b = on(&server);
        let search = json!({ "query": "absent" });
        let (text, is_error, asked) = run(&mut b, "search_notes", search.clone());
        assert_eq!(
            (text.as_str(), is_error),
            ("No shared note matches.", false)
        );
        let cold = tally(&asked);
        assert_eq!(
            cold,
            [("heads", 5), ("listing", 1), ("session", 1)].into(),
            "cold"
        );

        // Again within the listing's few seconds: nothing to ask.
        let (_, _, asked) = run(&mut b, "search_notes", search.clone());
        assert_eq!(asked, Vec::<String>::new(), "warm");

        // Again later: the listing only, every head unmoved.
        b.vault.as_mut().expect("opened").expire_listing();
        let (_, _, asked) = run(&mut b, "search_notes", search.clone());
        assert_eq!(tally(&asked), [("listing", 1)].into(), "warm, relisted");

        // A note edited since is read again, and found.
        server.edit(321, "now it mentions an absent friend");
        b.vault.as_mut().expect("opened").expire_listing();
        let (text, _, asked) = run(&mut b, "search_notes", search);
        assert_eq!(tally(&asked), [("heads", 1), ("listing", 1)].into());
        assert_eq!(text, "notes/n0321  (n0321)");
    }

    /// A search that has its hits stops reading.
    #[test]
    fn a_search_reads_no_further_than_its_hits() {
        let server = NoteServer::new(500, usize::MAX);
        let mut b = on(&server);
        let (text, _, asked) = run(
            &mut b,
            "search_notes",
            json!({ "query": "body text", "limit": 5 }),
        );
        assert_eq!(text.lines().count(), 5, "{text}");
        assert_eq!(tally(&asked)["heads"], 1);
    }

    /// After a search, reading a note it read costs nothing.
    #[test]
    fn a_read_after_a_search_costs_no_request() {
        let server = NoteServer::new(500, usize::MAX);
        let mut b = on(&server);
        run(&mut b, "search_notes", json!({ "query": "absent" }));
        let (text, _, asked) = run(&mut b, "read_note", json!({ "note": "n0499" }));
        assert!(text.contains("body text 499"), "{text}");
        assert_eq!(asked, Vec::<String>::new());
    }

    /// A search that could not read every note it had to says so, rather than
    /// answer that nothing matched.
    #[test]
    fn a_failed_read_ends_the_search_with_the_error() {
        // The session, the listing and two batches, then refused.
        let server = NoteServer::new(500, 4);
        let mut b = on(&server);
        let (text, is_error, asked) = run(&mut b, "search_notes", json!({ "query": "absent" }));
        assert!(is_error, "{text}");
        assert!(!text.contains("No shared note matches"), "{text}");
        assert_eq!(
            text,
            "Superstow's rate limit for this bridge was reached. Try again in 17 seconds."
        );
        // It stopped at the refusal rather than ask on.
        assert_eq!(asked.len(), 5, "{asked:?}");
    }

    /// A server from before the batch read answers it 405 (its per-note GET
    /// route matches the path): the agent is told to update the server.
    #[test]
    fn a_search_on_an_older_server_says_to_update_it() {
        let server = NoteServer::new(5, usize::MAX);
        server.drop_batch_route();
        let mut b = on(&server);
        let (text, is_error, _) = run(&mut b, "search_notes", json!({ "query": "absent" }));
        assert!(is_error, "{text}");
        assert!(text.contains("older than this bridge"), "{text}");
    }

    /// A note whose head will not open is passed over and counted, and the
    /// search goes on: no reopen, no second pass.
    #[test]
    fn notes_that_will_not_open_are_counted_not_fatal() {
        let server = NoteServer::new(250, usize::MAX);
        server.corrupt(7);
        server.head_key(9, 0);
        server.edit(200, "an absent friend");
        let mut b = on(&server);
        let (text, is_error, asked) = run(&mut b, "search_notes", json!({ "query": "absent" }));
        assert!(!is_error, "{text}");
        assert_eq!(
            text,
            "notes/n0200  (n0200)\n\n2 shared notes could not be read."
        );
        assert_eq!(
            tally(&asked),
            [("heads", 3), ("listing", 1), ("session", 1)].into()
        );

        // With nothing found, it does not claim nothing matched.
        let server = NoteServer::new(250, usize::MAX);
        server.corrupt(7);
        let mut b = on(&server);
        let (text, is_error, _) = run(&mut b, "search_notes", json!({ "query": "absent" }));
        assert!(!is_error, "{text}");
        assert_eq!(
            text,
            "No match in the notes that could be read; 1 could not be read."
        );
    }

    /// Reading a note that will not open says so, without reopening the vault.
    #[test]
    fn a_read_of_a_note_that_will_not_open_says_so() {
        let server = NoteServer::new(3, usize::MAX);
        server.corrupt(1);
        let mut b = on(&server);
        let (text, is_error, asked) = run(&mut b, "read_note", json!({ "note": "n0001" }));
        assert!(is_error, "{text}");
        assert!(text.contains("n0001 could not be opened"), "{text}");
        assert_eq!(tally(&asked)["session"], 1, "{asked:?}");
    }

    /// A note deleted while the search runs is passed over, not an error.
    #[test]
    fn a_note_deleted_mid_search_is_skipped() {
        let server = NoteServer::new(5, usize::MAX);
        server.delete(1);
        let mut b = on(&server);
        let (text, is_error, _) = run(&mut b, "search_notes", json!({ "query": "body text" }));
        assert!(!is_error, "{text}");
        assert_eq!(text.lines().count(), 4, "{text}");
        assert!(!text.contains("n0001"), "{text}");
    }

    /// Reading a note again, at the head the listing still names, asks the
    /// server for nothing.
    #[test]
    fn a_read_of_a_body_held_at_its_head_costs_no_request() {
        let server = NoteServer::new(10, usize::MAX);
        let mut b = on(&server);
        let (first, _, asked) = run(&mut b, "read_note", json!({ "note": "n0003" }));
        assert!(first.contains("body text 3"), "{first}");
        assert!(asked.contains(&"GET /api/v1/bridge/notes/n0003".to_string()));
        let (again, is_error, asked) = run(&mut b, "read_note", json!({ "note": "n0003" }));
        assert!(!is_error && again == first, "{again}");
        assert_eq!(asked, Vec::<String>::new());
    }

    /// A read inside the listing's few seconds can miss an edit made in the
    /// browser. What it returns is still one snapshot, text and id together,
    /// so an edit proposed from it names the old head as its base, and the
    /// server sends that to review instead of letting it overwrite the newer
    /// text (the server's own tests cover that check).
    #[test]
    fn a_read_that_missed_an_edit_proposes_against_the_head_it_read() {
        let server = NoteServer::new(3, usize::MAX);
        let mut b = on(&server);
        run(&mut b, "read_note", json!({ "note": "n0001" }));
        server.edit(1, "edited in the browser");
        let (text, _, _) = run(&mut b, "read_note", json!({ "note": "n0001" }));
        assert!(
            text.contains("snapshot_id: s0001\n") && text.contains("body text 1"),
            "{text}"
        );
        let (_, is_error, asked) = run(
            &mut b,
            "propose_edit",
            json!({ "note": "n0001", "base_snapshot_id": "s0001", "body": "agent text" }),
        );
        assert!(!is_error);
        assert_eq!(
            asked.last().map(String::as_str),
            Some("POST /api/v1/bridge/proposals")
        );
        let whole = server.last_request();
        assert!(whole.contains(r#""base_snapshot_id":"s0001""#), "{whole}");
    }

    #[test]
    fn it_speaks_the_handshake_and_lists_its_tools() {
        let mut b = NotConnected;
        let init = handle(
            &mut b,
            &json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize",
                     "params": { "protocolVersion": "2025-03-26" } }),
        )
        .unwrap();
        assert_eq!(init["result"]["protocolVersion"], "2025-03-26");
        assert!(handle(
            &mut b,
            &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })
        )
        .is_none());
        let list = handle(
            &mut b,
            &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }),
        )
        .unwrap();
        let names: Vec<&str> = list["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect();
        assert_eq!(
            names,
            [
                "list_notes",
                "read_note",
                "search_notes",
                "propose_note",
                "propose_edit"
            ]
        );
    }

    #[test]
    fn a_tool_call_before_approval_explains_rather_than_fails() {
        let mut b = NotConnected;
        let res = handle(
            &mut b,
            &json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/call",
                     "params": { "name": "list_notes", "arguments": {} } }),
        )
        .unwrap();
        assert_eq!(res["result"]["isError"], true);
        assert!(res["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("Approve"));
        let unknown = handle(
            &mut b,
            &json!({ "jsonrpc": "2.0", "id": 4, "method": "nope" }),
        )
        .unwrap();
        assert_eq!(unknown["error"]["code"], -32601);
    }
}
