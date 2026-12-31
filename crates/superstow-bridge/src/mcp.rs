//! MCP over stdio: newline-delimited JSON-RPC 2.0 on stdin and stdout.
//!
//! Only stdout carries protocol messages; everything a person should read
//! (the approval code, errors) goes to stderr or into a tool result.

use std::io::{BufRead, Write};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::de::DeserializeOwned;
use serde_json::{json, Map, Value};

use crate::api::HEADS_PER_REQUEST;
use crate::folders;
use crate::vault::{at_or_under, Note, Provenance, Vault, VaultError};

const PROTOCOL_VERSION: &str = "2025-06-18";
/// How many results a list or search returns unless asked for fewer.
const DEFAULT_LIMIT: usize = 50;
const MAX_LIMIT: usize = 500;

/// What the tools run against: an opened vault, or the reason there is none
/// yet (not approved), which every tool call reports instead of failing.
pub trait Backend {
    fn vault(&mut self) -> Result<&mut Vault, String>;
    /// Forget the opened vault, so the next call opens it again (after the
    /// shared key rotated, say). What reads showed the agent is worth keeping
    /// for the next one: see [`crate::vault::Reads`].
    fn reset(&mut self) {}
    /// A line to show once, ahead of the next successful tool result (which
    /// account a newly approved bridge joined).
    fn take_notice(&mut self) -> Option<String> {
        None
    }
    /// Keep what a call learned for the next run (the highest rules version read).
    fn record(&mut self) {}
    /// What the agent reads for a tool's error, with any command it names in
    /// the form this bridge's install runs.
    fn describe(&self, e: &VaultError) -> String {
        e.to_string()
    }
}

const INSTRUCTIONS: &str =
    "superstow is the user's notes. You can read only the notes they shared \
with agents, and what you write is a proposal: on a note or folder they marked trusted it can land \
at once, depending on their plan, otherwise it waits for them to review it. Read a note before \
proposing an edit to it or a move, and pass the snapshot_id you read as base_snapshot_id.";

fn tools() -> Value {
    json!([
        {
            "name": "list_folders",
            "description": "List the folders shared with you, one level at a time, for an overview before listing notes: each folder's path, its level: trusted (your edits can land at once) or shared (they are reviewed), how many shared notes it holds at any depth, and how many shared folders sit directly below it. Leave folder out for the top level; pass a listed path as folder for the level below it. Returns a page of at most limit folders. When there are more, the reply says the list was cut off and ends with a next_cursor line: call again with that cursor and the same folder for the next page, until a reply says it is the end of the list.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "folder": { "type": "string", "description": "List the folders below this folder path. Leave out for the top level." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": MAX_LIMIT, "description": format!("Most folders to return, from 1 to {MAX_LIMIT}: {DEFAULT_LIMIT} unless set.") },
                    "cursor": { "type": "string", "description": "The next_cursor from the previous page. Leave out for the first page." }
                }
            }
        },
        {
            "name": "list_notes",
            "description": format!("List the notes shared with you: path, id, and level: trusted (your edits can land at once) or shared (they are reviewed). Returns a page of at most limit notes (1 to {MAX_LIMIT}, {DEFAULT_LIMIT} unless set). When there are more, the reply says the list was cut off and ends with a next_cursor line: call again with that cursor and the same folder for the next page, until a reply says it is the end of the list."),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "folder": { "type": "string", "description": "Only notes at or under this folder path." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": MAX_LIMIT, "description": format!("Most notes to return, from 1 to {MAX_LIMIT}: {DEFAULT_LIMIT} unless set.") },
                    "cursor": { "type": "string", "description": "The next_cursor from the previous page. Leave out for the first page." }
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
            "description": format!("Search the shared notes' titles, frontmatter and text. Every word must appear. Returns at most limit matches (1 to {MAX_LIMIT}, {DEFAULT_LIMIT} unless set). When it stops at the limit before searching every note, the reply says more may match and ends with a next_cursor line: call again with that cursor and the same query to search on from there. A reply with no next_cursor searched every note."),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": MAX_LIMIT, "description": format!("Most matches to return, from 1 to {MAX_LIMIT}: {DEFAULT_LIMIT} unless set.") },
                    "cursor": { "type": "string", "description": "The next_cursor from the previous search. Leave out to search from the start." }
                },
                "required": ["query"]
            }
        },
        {
            "name": "propose_note",
            "description": "Propose a new note. In a trusted folder it can be created at once, depending on the user's plan; otherwise it waits for review. Outside the folders shared with you it may be refused, or be private once accepted.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Folder path and title, e.g. research/llm-evals. A path a note already has is refused, and a title can't contain [ ] # | or ^." },
                    "body": { "type": "string", "description": "Markdown." },
                    "frontmatter": { "type": "object", "description": "Optional flat key/value metadata. A value written as \"[[Note name]]\" links to that note." },
                    "summary": { "type": "string", "description": "One line on why, shown to the reviewer." },
                    "model": { "type": "string" }
                },
                "required": ["path", "body"]
            }
        },
        {
            "name": "propose_edit",
            "description": "Propose a replacement body for a shared note, and optionally new frontmatter. On a trusted note it can land at once, depending on the user's plan, if nobody changed it since you read it; otherwise it waits for review.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "note": { "type": "string", "description": "A note id or exact path." },
                    "base_snapshot_id": { "type": "string", "description": "The snapshot_id read_note returned." },
                    "body": { "type": "string", "description": "The whole new body, markdown." },
                    "frontmatter": { "type": "object", "description": "Optional. The whole new frontmatter, flat key/value metadata: send every key read_note showed you, with your changes made, not only the keys you change. A key you leave out is removed. Only the keys that differ from your read are applied. Leave it out to keep the frontmatter as it is. A value written as \"[[Note name]]\" links to that note." },
                    "summary": { "type": "string" },
                    "model": { "type": "string" }
                },
                "required": ["note", "base_snapshot_id", "body"]
            }
        },
        {
            "name": "propose_move",
            "description": "Propose moving a shared note to another folder shared with you, or renaming it: a rename is a move that keeps the folder. Links to the note in the user's other notes follow it. Every move waits for the user to review it.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "note": { "type": "string", "description": "A note id or exact path." },
                    "base_snapshot_id": { "type": "string", "description": "The snapshot_id read_note returned." },
                    "to": { "type": "string", "description": "The whole new path, folder and title, e.g. research/llm-evals. It must be in a folder shared with you. A path another note has is refused, and so is one holding [ ] # | or ^." },
                    "summary": { "type": "string", "description": "One line on why, shown to the reviewer." },
                    "model": { "type": "string" }
                },
                "required": ["note", "base_snapshot_id", "to"]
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

/// A string argument the tool cannot go without.
fn required<'a>(args: &'a Map<String, Value>, key: &str) -> Result<&'a str, VaultError> {
    arg_str(args, key).ok_or_else(|| VaultError::Invalid(format!("{key} is required")))
}

/// The limit the agent asked for: the default when left out (or null), else a
/// whole number from 1 to [`MAX_LIMIT`]. Anything else is refused with the
/// range, rather than quietly read as the nearest allowed value, so an agent
/// that asked for 0 or 1000 learns it did not get what it asked for. A whole
/// number written as 2.0 is that number.
fn limit(args: &Map<String, Value>) -> Result<usize, VaultError> {
    let given = match args.get("limit") {
        None | Some(Value::Null) => return Ok(DEFAULT_LIMIT),
        Some(given) => given,
    };
    given
        .as_u64()
        .or_else(|| {
            given
                .as_f64()
                .filter(|f| f.fract() == 0.0 && *f >= 0.0 && *f <= MAX_LIMIT as f64)
                .map(|f| f as u64)
        })
        .and_then(|n| usize::try_from(n).ok())
        .filter(|n| (1..=MAX_LIMIT).contains(n))
        .ok_or_else(|| {
            VaultError::Invalid(format!(
                "limit must be a whole number from 1 to {MAX_LIMIT}. Leave it out for \
                 {DEFAULT_LIMIT}."
            ))
        })
}

/// Where a page of a list or search ended: the path and id of the last note
/// it returned, in the order the vault keeps its notes (by path, then id).
/// The next page starts after that note, so a note added or removed between
/// pages neither repeats one nor skips one, as a count of notes shown would.
type Cursor = (Option<String>, String);

fn cursor_for(note: &Note) -> String {
    URL_SAFE_NO_PAD.encode(json!([note.path, note.note_id]).to_string())
}

/// A cursor an agent passed back, if any (null or empty is none), decoded as
/// the tool that gave it encoded it: base64url JSON. One that does not decode
/// as a `T` is refused with `refused`, rather than read as the first page.
pub(crate) fn decode_cursor<T: DeserializeOwned>(
    given: Option<&Value>,
    refused: &str,
) -> Result<Option<T>, VaultError> {
    let given = match given {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::String(c)) if c.trim().is_empty() => return Ok(None),
        Some(given) => given,
    };
    given
        .as_str()
        .and_then(|c| URL_SAFE_NO_PAD.decode(c.trim()).ok())
        .and_then(|bytes| serde_json::from_slice::<T>(&bytes).ok())
        .map(Some)
        .ok_or_else(|| VaultError::Invalid(refused.into()))
}

/// The note cursor the agent passed back, if any. One the bridge did not give
/// is refused.
fn cursor(args: &Map<String, Value>) -> Result<Option<Cursor>, VaultError> {
    decode_cursor(
        args.get("cursor"),
        "That cursor is not one this bridge gave. Leave cursor out to start from the first \
         page.",
    )
}

/// How many of `notes` (in the vault's order) come at or before `cursor`.
fn skipped<N: std::borrow::Borrow<Note>>(notes: &[N], cursor: Option<&Cursor>) -> usize {
    cursor.map_or(0, |(path, id)| {
        notes.partition_point(|n| (&n.borrow().path, &n.borrow().note_id) <= (path, id))
    })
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
            Err(e) => return text_result(backend.describe(&e), true),
        }
    }
    text_result("The bridge could not reopen the vault.".into(), true)
}

/// Whether opening the vault again may help. Not while a rotation is only owed
/// (`ApiError::RotationOwed`): the key has not changed yet.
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
    match name {
        "list_folders" => list_folders(vault, args),
        "list_notes" => list_notes(vault, args),
        "read_note" => read_note(vault, args),
        "search_notes" => search_notes(vault, args),
        "propose_note" => propose_note(vault, args),
        "propose_edit" => propose_edit(vault, args),
        "propose_move" => propose_move(vault, args),
        other => Err(VaultError::Invalid(format!("unknown tool {other}"))),
    }
}

/// Who is writing, as the agent says. Only the model name travels readable.
/// The summary is the agent's words about the note, so it goes sealed with
/// the proposal, never here.
fn provenance(args: &Map<String, Value>) -> Provenance {
    Provenance {
        model: arg_str(args, "model").map(|m| m.chars().take(100).collect()),
        session_id: None,
    }
}

/// `list_folders`: one level of the shared folders (see [`folders::list`]).
fn list_folders(vault: &mut Vault, args: &Map<String, Value>) -> Result<String, VaultError> {
    let n = limit(args)?;
    let folder = arg_str(args, "folder")
        .map(|f| f.trim_matches('/'))
        .filter(|f| !f.is_empty())
        .map(str::to_string);
    let after = folders::cursor(args.get("cursor"))?;
    let levels = vault.folder_levels()?;
    Ok(folders::list(
        vault.notes()?,
        &levels,
        folder.as_deref(),
        after.as_deref(),
        n,
    ))
}

/// `list_notes`: a page of the shared notes, at or under a folder if one is named.
fn list_notes(vault: &mut Vault, args: &Map<String, Value>) -> Result<String, VaultError> {
    let folder = arg_str(args, "folder").map(|f| f.trim_matches('/').to_string());
    let n = limit(args)?;
    let after = cursor(args)?;
    let notes = vault.notes()?;
    let inside: Vec<&Note> = notes
        .iter()
        .filter(|note| match (&folder, &note.path) {
            (None, _) => true,
            (Some(f), Some(p)) => at_or_under(p, f),
            (Some(_), None) => false,
        })
        .collect();
    let total = inside.len();
    let start = skipped(&inside, after.as_ref());
    let page = &inside[start..total.min(start + n)];
    let lines: Vec<String> = page
        .iter()
        .map(|note| {
            format!(
                "{}  ({}, {})",
                note.path.as_deref().unwrap_or("(unfiled)"),
                note.note_id,
                note.access
            )
        })
        .collect();
    let (first, last) = (start + 1, start + page.len());
    Ok(match page.last() {
        None if total == 0 => "No shared notes here. The user shares notes and folders \
             from the superstow web app."
            .into(),
        None => format!("Nothing after that cursor: the list ended at {total} notes."),
        Some(end) if last < total => format!(
            "{}\n\nCut off: notes {first}-{last} of {total} shown. For the next page, \
             call list_notes again with the same folder and cursor set to next_cursor.\n\
             next_cursor: {}",
            lines.join("\n"),
            cursor_for(end)
        ),
        Some(_) => format!(
            "{}\n\nEnd of the list: notes {first}-{last} of {total}.",
            lines.join("\n")
        ),
    })
}

/// `read_note`: one shared note's body and frontmatter.
fn read_note(vault: &mut Vault, args: &Map<String, Value>) -> Result<String, VaultError> {
    let wanted = required(args, "note")?;
    let (note, body) = vault.read(wanted)?;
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

/// `search_notes`: the shared notes whose path, frontmatter or text hold
/// every word of the query, a page of matches at a time.
fn search_notes(vault: &mut Vault, args: &Map<String, Value>) -> Result<String, VaultError> {
    let query = arg_str(args, "query").unwrap_or("").to_lowercase();
    let terms: Vec<&str> = query.split_whitespace().take(16).collect();
    if terms.is_empty() {
        return Err(VaultError::Invalid("query is required".into()));
    }
    let n = limit(args)?;
    let after = cursor(args)?;
    let notes = vault.notes()?.to_vec();
    let start = skipped(&notes, after.as_ref());
    let rest = &notes[start..];
    let mut hits = Vec::new();
    let mut unreadable = 0;
    // Set when the search stops at its limit with notes still unread.
    let mut next = None;
    // A batch read's worth at a time, so a search that has its hits
    // early reads no further.
    'notes: for chunk in rest.chunks(HEADS_PER_REQUEST) {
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
        // will not open is counted and said, once it is searched past:
        // a later page that resumes before it counts it instead. A
        // failed request ends the search: answering that nothing
        // matched when notes went unread would be a wrong answer.
        let bodies = vault.bodies(&unmatched)?;
        for (note, head) in chunk.iter().zip(&heads) {
            if bodies.unreadable.contains(&note.note_id) {
                unreadable += 1;
                continue;
            }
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
                    if rest.last().is_some_and(|l| l.note_id != note.note_id) {
                        next = Some(cursor_for(note));
                    }
                    break 'notes;
                }
            }
        }
    }
    let found = match (hits.is_empty(), unreadable) {
        // Earlier pages may have matched: say only that none is left.
        (true, 0) if after.is_some() => "No more matches after that cursor: every \
             shared note has now been searched."
            .into(),
        (true, 0) => "No shared note matches.".into(),
        (true, n) => {
            format!("No match in the notes that could be read; {n} could not be read.")
        }
        (false, 0) => hits.join("\n"),
        (false, 1) => format!("{}\n\n1 shared note could not be read.", hits.join("\n")),
        (false, n) => format!("{}\n\n{n} shared notes could not be read.", hits.join("\n")),
    };
    Ok(match next {
        None => found,
        Some(c) => format!(
            "{found}\n\nStopped at the limit of {n} matches before searching every \
             note, so more may match. To search on, call search_notes again with the \
             same query and cursor set to next_cursor.\nnext_cursor: {c}"
        ),
    })
}

/// `propose_note`: propose a new note.
fn propose_note(vault: &mut Vault, args: &Map<String, Value>) -> Result<String, VaultError> {
    let path = required(args, "path")?;
    let body = required(args, "body")?;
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
        &provenance(args),
    )?;
    Ok(describe(&res, path, Wrote::NewNote))
}

/// `propose_edit`: propose a new body, and perhaps frontmatter, for a shared note.
fn propose_edit(vault: &mut Vault, args: &Map<String, Value>) -> Result<String, VaultError> {
    let wanted = required(args, "note")?;
    let base = arg_str(args, "base_snapshot_id").ok_or_else(|| {
        VaultError::Invalid("base_snapshot_id is required; read the note first".into())
    })?;
    let body = required(args, "body")?;
    let frontmatter = match args.get("frontmatter") {
        None => None,
        Some(Value::Object(map)) => Some(map),
        Some(_) => {
            return Err(VaultError::Invalid(
                "frontmatter must be an object of keys and values".into(),
            ))
        }
    };
    let note = vault.find(wanted)?;
    let res = vault.propose_edit(
        &note,
        base,
        body,
        frontmatter,
        arg_str(args, "summary"),
        &provenance(args),
    )?;
    Ok(describe(
        &res,
        note.path.as_deref().unwrap_or(&note.note_id),
        Wrote::Edit,
    ))
}

/// `propose_move`: propose a new path for a shared note.
fn propose_move(vault: &mut Vault, args: &Map<String, Value>) -> Result<String, VaultError> {
    let wanted = required(args, "note")?;
    let base = required(args, "base_snapshot_id")?;
    let to = required(args, "to")?;
    let note = vault.find(wanted)?;
    vault.propose_move(&note, base, to, arg_str(args, "summary"), &provenance(args))?;
    let from = note.path.as_deref().unwrap_or(&note.note_id);
    // The agent is told which path to go on using.
    Ok(format!(
        "Proposed moving {from} to {to}. It waits in the user's review queue; until they \
         accept it, the note is still at {from}."
    ))
}

/// What a proposal writes, for how the user can take it back once it landed.
#[derive(Clone, Copy)]
enum Wrote {
    /// Undone from History.
    Edit,
    /// Has no Undo: it is a note like any other, so it is deleted.
    NewNote,
}

fn describe(res: &Value, path: &str, wrote: Wrote) -> String {
    if res["status"] == "applied" {
        let take_back = match wrote {
            Wrote::Edit => "the user can undo it",
            Wrote::NewNote => "the user can delete it if they do not want it",
        };
        return format!(
            "Saved to {path}. It is in a trusted place, so it landed at once; {take_back}."
        );
    }
    // Outside the shared folders the browser may decline it (a private folder
    // this bridge cannot see), so the agent is not told it waits, which it would
    // pass on; every such place is told the same, so the answer names no
    // private folder.
    let queued = if res["outside_shared"] == true {
        format!(
            "Sent to the user for {path}. It is outside the folders shared with you, and the \
             user's folder settings may decline it, so do not tell the user it is waiting for \
             them: they can see what happened to it in superstow. If they accept it, it takes \
             their default level for new notes, so it may be private to you."
        )
    } else {
        format!("Proposed for {path}. It waits in the user's review queue.")
    };
    match res["frontmatter_moved"].as_array() {
        Some(keys) if !keys.is_empty() => {
            let keys: Vec<&str> = keys.iter().filter_map(Value::as_str).collect();
            format!(
                "{queued} The user changed {} since you read the note, so it did not land at \
                 once; their values for those keys are kept.",
                keys.join(", ")
            )
        }
        _ => queued,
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

    /// A new note queued where no rule shares it: the agent is told it may
    /// not be able to read it back once accepted, since that turns on the
    /// user's default level for new notes and their plan, which it cannot see.
    /// Nor is it told it waits in the queue, which the agent passes on: the
    /// browser declines one in a private folder this bridge cannot see, and
    /// every such place is told the same, so the answer names no private folder.
    #[test]
    fn a_proposal_outside_shared_folders_says_it_may_be_private() {
        let told = describe(
            &json!({ "status": "pending", "outside_shared": true }),
            "idea",
            Wrote::NewNote,
        );
        assert_eq!(
            told,
            "Sent to the user for idea. It is outside the folders shared with you, and the \
             user's folder settings may decline it, so do not tell the user it is waiting for \
             them: they can see what happened to it in superstow. If they accept it, it takes \
             their default level for new notes, so it may be private to you."
        );
        let told = describe(&json!({ "status": "pending" }), "work/idea", Wrote::NewNote);
        assert_eq!(
            told,
            "Proposed for work/idea. It waits in the user's review queue."
        );
    }

    /// What the user can do about a write that landed: an edit has an Undo, a new
    /// note has none and is deleted instead.
    #[test]
    fn a_write_that_landed_says_how_the_user_can_take_it_back() {
        let landed = json!({ "status": "applied" });
        let edited = describe(&landed, "inbox/idea", Wrote::Edit);
        assert!(edited.contains("can undo it"), "{edited}");
        let created = describe(&landed, "inbox/idea", Wrote::NewNote);
        assert!(
            created.contains("can delete it") && !created.contains("undo"),
            "{created}"
        );
    }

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
                let v = crate::vault::tests::open_as(
                    server,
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

    /// A server at shared key `version` whose one note, `inbox/n` holding
    /// "agent text", is sealed under `row_key`, and which takes proposals.
    fn at(
        pair: &superstow_crypto::bridge_wrap::BridgeKeyPair,
        version: u32,
        row_key: u32,
    ) -> String {
        use superstow_crypto::{ad_for_note_meta, ad_for_snapshot, encrypt_envelope};
        let meta = json!({ "v": 1, "path": "inbox/n", "frontmatter": {}, "structure": null });
        let meta = encrypt_envelope(
            &serde_json::to_vec(&meta).unwrap(),
            &[7; 32],
            &ad_for_note_meta("n_1"),
        )
        .unwrap();
        let head = json!({ "note_id": "n_1", "snapshot_id": "s_1", "seal_key": row_key,
            "ciphertext": encrypt_envelope(b"agent text", &[7; 32],
                &ad_for_snapshot("n_1", "s_1")).unwrap() });
        crate::vault::tests::serve_at(
            pair,
            version,
            vec![
                (
                    "GET",
                    "/bridge/notes".into(),
                    json!([{ "note_id": "n_1", "meta": meta, "access": "shared",
                             "seal_key": row_key, "head_snapshot_id": "s_1" }])
                    .to_string(),
                ),
                ("GET", "/bridge/notes/n_1".into(), head.to_string()),
                (
                    "POST",
                    "/bridge/notes/heads".into(),
                    json!({ "heads": [head], "remaining": [] }).to_string(),
                ),
                ("GET", "/bridge/rules".into(), "null".into()),
                ("POST", "/bridge/proposals".into(), "{}".into()),
            ],
        )
    }

    /// Every tool, reads included, with the arguments that reach the note.
    const EVERY_TOOL: [(&str, &str); 4] = [
        ("list_notes", "{}"),
        ("search_notes", r#"{ "query": "agent" }"#),
        ("read_note", r#"{ "note": "inbox/n" }"#),
        (
            "propose_note",
            r#"{ "path": "inbox/x", "body": "agent text" }"#,
        ),
    ];

    /// Call `tool` with `args` on `servers` in turn, returning its text, whether
    /// it is an error, and how many times the vault was opened.
    fn call_on(
        servers: Vec<String>,
        pair: superstow_crypto::bridge_wrap::BridgeKeyPair,
        tool: &str,
        args: &str,
    ) -> (String, bool, usize) {
        let mut b = reopens(pair, servers);
        let args: Value = serde_json::from_str(args).unwrap();
        let res = call_tool(&mut b, tool, args.as_object().unwrap());
        (
            res["content"][0]["text"].as_str().unwrap_or("").to_string(),
            res["isError"] == true,
            b.opened,
        )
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
    /// name the new one: whatever the tool, the bridge opens again once, with
    /// the new wrap, and answers from the note rather than an empty list.
    #[test]
    fn any_tool_after_a_rotation_reopens_with_the_new_key() {
        for (tool, args) in EVERY_TOOL {
            let pair = superstow_crypto::bridge_wrap::BridgeKeyPair::generate();
            let servers = vec![at(&pair, 1, 2), at(&pair, 2, 2)];
            let (text, error, opened) = call_on(servers, pair, tool, args);
            assert!(!error, "{tool}: {text}");
            assert_eq!(opened, 2, "{tool}");
            if tool != "propose_note" {
                assert!(
                    text.contains("inbox/n") || text.contains("agent text"),
                    "{tool}: {text}"
                );
            }
        }
    }

    /// A server that keeps handing out the old wrap is refused after the one
    /// reopen, not retried until it gives in, and not answered as if no note
    /// were shared.
    #[test]
    fn a_server_still_on_the_old_key_is_refused_after_one_reopen() {
        for (tool, args) in EVERY_TOOL {
            let pair = superstow_crypto::bridge_wrap::BridgeKeyPair::generate();
            let servers = vec![at(&pair, 1, 2), at(&pair, 1, 2), at(&pair, 2, 2)];
            let (text, error, opened) = call_on(servers, pair, tool, args);
            assert!(error, "{tool}: {text}");
            assert!(text.contains("older shared key"), "{tool}: {text}");
            assert_eq!(opened, 2, "{tool}");
        }
    }

    /// The reopen cannot go below the key already opened.
    #[test]
    fn the_reopen_refuses_an_older_key_than_the_one_it_replaced() {
        let pair = superstow_crypto::bridge_wrap::BridgeKeyPair::generate();
        let servers = vec![at(&pair, 2, 3), at(&pair, 1, 1)];
        let (text, error, opened) = call_on(servers, pair, "propose_note", EVERY_TOOL[3].1);
        assert!(error, "{text}");
        assert!(text.contains("older shared key"), "{text}");
        assert_eq!(opened, 2);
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
        assert_eq!(listed(&text).len(), 5, "{text}");
        assert_eq!(tally(&asked)["heads"], 1);
    }

    /// The ids a list or search reply names, in order.
    fn listed(text: &str) -> Vec<String> {
        text.lines()
            .filter_map(|line| line.split_once("  (")?.1.split([',', ')']).next())
            .map(str::to_string)
            .collect()
    }

    /// The cursor a reply ends with, if it was cut off.
    fn next_cursor(text: &str) -> Option<String> {
        text.lines()
            .find_map(|line| line.strip_prefix("next_cursor: "))
            .map(str::to_string)
    }

    /// Follow `tool`'s cursor from the first page to the last, returning
    /// every reply.
    fn every_page(b: &mut OnServer<'_>, tool: &str, args: Value) -> Vec<String> {
        let mut pages = Vec::new();
        let mut cursor = None;
        loop {
            let mut page = args.clone();
            if let Some(c) = cursor.take() {
                page["cursor"] = Value::String(c);
            }
            let (text, is_error, _) = run(b, tool, page);
            assert!(!is_error, "{text}");
            cursor = next_cursor(&text);
            pages.push(text);
            if cursor.is_none() || pages.len() > 50 {
                return pages;
            }
        }
    }

    /// A list longer than its limit says it was cut off and gives a cursor;
    /// following it reaches every note once, and the last page says the
    /// list ended.
    #[test]
    fn a_list_cut_off_at_its_limit_says_so_and_pages_on() {
        let server = NoteServer::new(5, usize::MAX);
        let mut b = on(&server);
        let pages = every_page(&mut b, "list_notes", json!({ "limit": 2 }));
        assert_eq!(pages.len(), 3, "{pages:#?}");
        assert!(
            pages[0].contains("Cut off: notes 1-2 of 5 shown."),
            "{}",
            pages[0]
        );
        assert!(
            pages[2].ends_with("End of the list: notes 5-5 of 5."),
            "{}",
            pages[2]
        );
        let all: Vec<String> = pages.iter().flat_map(|p| listed(p)).collect();
        assert_eq!(all, ["n0000", "n0001", "n0002", "n0003", "n0004"]);
    }

    /// A limit outside 1 to 500, or not a whole number, is refused with the
    /// range rather than quietly read as 1, 500 or the default; a whole
    /// number sent as 2.0 is that number, and null is the default.
    #[test]
    fn a_limit_outside_its_range_is_refused_with_the_range() {
        let server = NoteServer::new(3, usize::MAX);
        for tool in ["list_notes", "search_notes", "list_folders"] {
            for bad in [
                json!(0),
                json!(-1),
                json!(501),
                json!(2.5),
                json!("10"),
                json!(true),
            ] {
                // A fresh connection each time, so no cached listing hides
                // a listing request made before the limit was checked.
                let mut b = on(&server);
                let (text, is_error, asked) =
                    run(&mut b, tool, json!({ "query": "body", "limit": bad }));
                assert!(is_error, "{tool} {bad}: {text}");
                assert_eq!(
                    text, "limit must be a whole number from 1 to 500. Leave it out for 50.",
                    "{tool} {bad}"
                );
                assert!(
                    !tally(&asked).contains_key("listing"),
                    "{tool} {bad}: {asked:?}"
                );
            }
            if tool == "list_folders" {
                continue;
            }
            let mut b = on(&server);
            for (good, shown) in [(json!(500), 3), (json!(2.0), 2), (Value::Null, 3)] {
                let (text, is_error, _) =
                    run(&mut b, tool, json!({ "query": "body", "limit": good }));
                assert!(!is_error, "{tool} {good}: {text}");
                assert_eq!(listed(&text).len(), shown, "{tool} {good}: {text}");
            }
        }
    }

    /// The limit's range is in the schema and in words, for a client that
    /// does not check the schema.
    #[test]
    fn the_paged_tools_state_their_limit_range() {
        for tool in tools().as_array().expect("a list") {
            let name = tool["name"].as_str().expect("named");
            if ["list_notes", "search_notes", "list_folders"].contains(&name) {
                let limit = &tool["inputSchema"]["properties"]["limit"];
                assert_eq!(
                    (&limit["minimum"], &limit["maximum"]),
                    (&json!(1), &json!(500))
                );
                assert!(
                    limit["description"]
                        .as_str()
                        .is_some_and(|d| d.contains("1 to 500")),
                    "{tool}"
                );
            }
        }
    }

    /// A list that fits says it is the whole list, with no cursor.
    #[test]
    fn a_complete_list_says_so() {
        let server = NoteServer::new(3, usize::MAX);
        let mut b = on(&server);
        let (text, is_error, _) = run(&mut b, "list_notes", json!({}));
        assert!(!is_error, "{text}");
        assert_eq!(listed(&text).len(), 3, "{text}");
        assert!(
            text.ends_with("\n\nEnd of the list: notes 1-3 of 3."),
            "{text}"
        );
        assert_eq!(next_cursor(&text), None, "{text}");
    }

    /// The cursor marks where the last page ended, not how many it showed: a
    /// note added ahead of it between pages neither repeats nor skips one.
    #[test]
    fn a_note_added_between_pages_neither_repeats_nor_skips_one() {
        let server = NoteServer::new(4, usize::MAX);
        let mut b = on(&server);
        let (first, _, _) = run(&mut b, "list_notes", json!({ "limit": 2 }));
        assert_eq!(listed(&first), ["n0000", "n0001"]);
        server.add("n_new", Some("notes/a-new"));
        b.vault.as_mut().expect("opened").expire_listing();
        let cursor = next_cursor(&first).expect("cut off");
        let (second, _, _) = run(
            &mut b,
            "list_notes",
            json!({ "limit": 2, "cursor": cursor }),
        );
        assert_eq!(listed(&second), ["n0002", "n0003"], "{second}");
        assert!(
            second.ends_with("End of the list: notes 4-5 of 5."),
            "{second}"
        );
    }

    /// Unfiled notes share one (empty) path; paging through them still
    /// reaches each once.
    #[test]
    fn unfiled_notes_page_through_once_each() {
        let server = NoteServer::new(0, usize::MAX);
        for id in ["u3", "u1", "u2", "u0"] {
            server.add(id, None);
        }
        let mut b = on(&server);
        let pages = every_page(&mut b, "list_notes", json!({ "limit": 1 }));
        let all: Vec<String> = pages.iter().flat_map(|p| listed(p)).collect();
        assert_eq!(all, ["u0", "u1", "u2", "u3"], "{pages:#?}");
    }

    /// A cursor pages within the folder it was asked with.
    #[test]
    fn a_cursor_pages_within_a_folder() {
        let server = NoteServer::new(3, usize::MAX);
        server.add("o1", Some("other/one"));
        server.add("o2", Some("other/two"));
        let mut b = on(&server);
        let pages = every_page(
            &mut b,
            "list_notes",
            json!({ "folder": "notes", "limit": 2 }),
        );
        let all: Vec<String> = pages.iter().flat_map(|p| listed(p)).collect();
        assert_eq!(all, ["n0000", "n0001", "n0002"], "{pages:#?}");
        assert!(pages[0].contains("of 3 shown"), "{}", pages[0]);
    }

    /// A cursor the bridge did not give is refused, not read as the start.
    #[test]
    fn a_cursor_the_bridge_did_not_give_is_refused() {
        let server = NoteServer::new(3, usize::MAX);
        let mut b = on(&server);
        for tool in ["list_notes", "search_notes"] {
            let (text, is_error, _) = run(
                &mut b,
                tool,
                json!({ "query": "body", "cursor": "not a cursor" }),
            );
            assert!(is_error, "{tool}: {text}");
            assert!(text.contains("cursor"), "{tool}: {text}");
        }
        // Null or empty, as some clients send an optional argument, is the
        // first page.
        for empty in [Value::Null, json!("")] {
            let (text, is_error, _) = run(&mut b, "list_notes", json!({ "cursor": empty }));
            assert!(!is_error && listed(&text).len() == 3, "{text}");
        }
    }

    /// A search that stops at its limit says more may match and gives a
    /// cursor to search on from; following it finds the rest.
    #[test]
    fn a_search_stopped_at_its_limit_says_so_and_pages_on() {
        let server = NoteServer::new(12, usize::MAX);
        let mut b = on(&server);
        let pages = every_page(
            &mut b,
            "search_notes",
            json!({ "query": "body text", "limit": 5 }),
        );
        assert_eq!(pages.len(), 3, "{pages:#?}");
        assert!(
            pages[0].contains("Stopped at the limit of 5 matches"),
            "{}",
            pages[0]
        );
        let all: Vec<String> = pages.iter().flat_map(|p| listed(p)).collect();
        let want: Vec<String> = (0..12).map(|i| format!("n{i:04}")).collect();
        assert_eq!(all, want);
        assert!(!pages[2].contains("Stopped"), "{}", pages[2]);
    }

    /// A note that will not open is counted on the page that searched past
    /// it, not on an earlier page that stopped short of it as well.
    #[test]
    fn a_note_that_will_not_open_is_counted_on_one_page() {
        let server = NoteServer::new(12, usize::MAX);
        server.corrupt(8);
        let mut b = on(&server);
        let pages = every_page(
            &mut b,
            "search_notes",
            json!({ "query": "body text", "limit": 5 }),
        );
        let said: Vec<bool> = pages
            .iter()
            .map(|p| p.contains("1 shared note could not be read."))
            .collect();
        assert_eq!(said, [false, true, false], "{pages:#?}");
        let all: Vec<String> = pages.iter().flat_map(|p| listed(p)).collect();
        let want: Vec<String> = (0..12)
            .filter(|&i| i != 8)
            .map(|i| format!("n{i:04}"))
            .collect();
        assert_eq!(all, want);
    }

    /// A search that follows a cursor and finds nothing more says so, not
    /// that no note matches: earlier pages did find matches.
    #[test]
    fn a_search_past_its_last_match_says_there_are_no_more() {
        // Only n0000..n0009 match, so the second page stops at its limit
        // with n0010 and n0011 still to search.
        let server = NoteServer::new(12, usize::MAX);
        let mut b = on(&server);
        let pages = every_page(
            &mut b,
            "search_notes",
            json!({ "query": "n000", "limit": 5 }),
        );
        assert_eq!(pages.len(), 3, "{pages:#?}");
        assert_eq!(
            pages[2],
            "No more matches after that cursor: every shared note has now been searched."
        );
    }

    /// A search whose last match is the last note searched every note: it
    /// is not cut off.
    #[test]
    fn a_search_that_reached_the_last_note_is_not_cut_off() {
        let server = NoteServer::new(5, usize::MAX);
        let mut b = on(&server);
        let (text, is_error, _) = run(
            &mut b,
            "search_notes",
            json!({ "query": "body text", "limit": 5 }),
        );
        assert!(!is_error, "{text}");
        assert_eq!(listed(&text).len(), 5, "{text}");
        assert_eq!(next_cursor(&text), None, "{text}");
        assert!(!text.contains("Stopped"), "{text}");
    }

    /// The tool descriptions tell an agent to follow the cursor.
    #[test]
    fn the_paged_tools_describe_their_cursor() {
        for tool in tools().as_array().expect("a list") {
            let name = tool["name"].as_str().expect("named");
            if ["list_folders", "list_notes", "search_notes"].contains(&name) {
                assert!(
                    tool["description"]
                        .as_str()
                        .is_some_and(|d| d.contains("next_cursor")),
                    "{tool}"
                );
                assert_eq!(
                    tool["inputSchema"]["properties"]["cursor"]["type"],
                    "string"
                );
            }
        }
    }

    /// The folders tool lists what the sealed rules share, counting the
    /// shared notes, and names no private folder.
    #[test]
    fn list_folders_gives_an_overview_from_the_sealed_rules() {
        let server = NoteServer::new(2, usize::MAX);
        server.add("t1", Some("trading/plan"));
        server.add("t2", Some("trading/private-bit/day"));
        server.share(&[
            ("trading", "trusted"),
            ("trading/private-bit", "private"),
            ("notes", "shared"),
        ]);
        let mut b = on(&server);
        let (text, is_error, asked) = run(&mut b, "list_folders", json!({}));
        assert!(!is_error, "{text}");
        assert_eq!(
            text,
            "notes  (shared, 2 notes)\ntrading  (trusted, 2 notes)\n\n\
             End of the list: folders 1-2 of 2."
        );
        assert_eq!(
            tally(&asked),
            [("listing", 1), ("other", 1), ("session", 1)].into()
        );
        let (text, is_error, _) = run(
            &mut b,
            "list_folders",
            json!({ "folder": "trading/", "cursor": "not a cursor" }),
        );
        assert!(is_error && text.contains("cursor"), "{text}");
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
                "list_folders",
                "list_notes",
                "read_note",
                "search_notes",
                "propose_note",
                "propose_edit",
                "propose_move"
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
