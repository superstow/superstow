//! An agent's edit with frontmatter, through the tool as an agent calls it,
//! against a server holding one note.

use std::sync::{Arc, Mutex};

use serde_json::{json, Map, Value};
use superstow_crypto::{
    ad_for_note_meta, ad_for_proposal_meta, ad_for_snapshot, bridge_wrap::BridgeKeyPair,
    decrypt_envelope, encrypt_envelope,
};

use crate::api::fake::session_json;
use crate::mcp::{handle, Backend};
use crate::vault::tests::{open_vault, trusted_inbox_rules, wrap_for};
use crate::vault::Vault;

/// What the test browser seals under: the shared key `wrap_for` hands over.
pub(crate) const KEY: [u8; 32] = [7; 32];

/// The one note, as the server holds it.
pub(crate) struct Held {
    access: &'static str,
    pub path: &'static str,
    /// As JSON text, so a test can hold keys in an order of its own.
    frontmatter: String,
    meta_version: i64,
    head: String,
    /// The head's body, sealed.
    body: String,
    /// The rules document: its payload and version.
    pub rules: (String, u32),
    /// Another shared note's path, if there is one.
    pub other: Option<&'static str>,
    /// A server from before moves: it refuses the field it does not know.
    pub before_moves: bool,
    /// The shared key version the notes are sealed under.
    pub seal_key: u32,
    /// The version the session hands out: behind `seal_key` while the bridge's
    /// new wrap has not reached it.
    pub session_key: u32,
    /// A disconnected bridge still holds the shared key: proposals are refused.
    pub rotation_owed: bool,
    pub proposals: Vec<Value>,
}

pub(crate) struct EditServer {
    pub url: String,
    pair: BridgeKeyPair,
    pub held: Arc<Mutex<Held>>,
}

impl EditServer {
    /// A note at `path` (in the trusted `inbox` folder, or not) with
    /// `frontmatter`, listed at `access`.
    pub fn new(access: &'static str, path: &'static str, frontmatter: Value) -> Self {
        Self::for_pair(BridgeKeyPair::generate(), access, path, frontmatter)
    }

    /// As `new`, for a bridge that has its key pair already.
    pub fn for_pair(
        pair: BridgeKeyPair,
        access: &'static str,
        path: &'static str,
        frontmatter: Value,
    ) -> Self {
        let sessions = [1, 2].map(|version| {
            session_json("acct_mine", version, &wrap_for(&pair, "acct_mine", version)).to_string()
        });
        let held = Arc::new(Mutex::new(Held {
            access,
            path,
            frontmatter: frontmatter.to_string(),
            meta_version: 4,
            head: "s1".into(),
            body: encrypt_envelope(b"the body", &KEY, &ad_for_snapshot("n_1", "s1")).unwrap(),
            rules: (trusted_inbox_rules(1), 1),
            other: None,
            before_moves: false,
            seal_key: 1,
            session_key: 1,
            rotation_owed: false,
            proposals: Vec::new(),
        }));
        let state = Arc::clone(&held);
        let (url, _) = crate::api::fake::serve_with(move |method, path, whole| {
            let mut held = state.lock().expect("not poisoned");
            let ok = |v: Value| ("200 OK", v.to_string());
            match (method, path) {
                ("GET", "/api/v1/bridge/session") => {
                    ("200 OK", sessions[held.session_key as usize - 1].clone())
                }
                ("GET", "/api/v1/bridge/rules") => {
                    ok(json!({ "payload": held.rules.0, "version": held.rules.1 }))
                }
                ("GET", "/api/v1/bridge/notes") => {
                    // A field the bridge does not read rides along: a rewrite
                    // of the record must keep it.
                    let meta = format!(
                        r#"{{"v":1,"path":"{}","frontmatter":{},"structure":null,"imported":true}}"#,
                        held.path, held.frontmatter
                    );
                    let row = |id: &str, meta: &str| {
                        json!({ "note_id": id, "access": held.access, "seal_key": held.seal_key,
                        "head_snapshot_id": held.head, "meta_version": held.meta_version,
                        "meta": encrypt_envelope(meta.as_bytes(), &KEY,
                            &ad_for_note_meta(id)).unwrap() })
                    };
                    let mut rows = vec![row("n_1", &meta)];
                    if let Some(path) = held.other {
                        let meta =
                            json!({ "v": 1, "path": path, "frontmatter": {}, "structure": null })
                                .to_string();
                        rows.push(row("n_2", &meta));
                    }
                    ok(json!(rows))
                }
                ("GET", "/api/v1/bridge/notes/n_1") => ok(json!({
                    "note_id": "n_1", "snapshot_id": held.head, "seal_key": held.seal_key,
                    "ciphertext": held.body })),
                ("POST", "/api/v1/bridge/proposals") => {
                    let body: Value =
                        serde_json::from_str(&whole[whole.find('{').unwrap_or(0)..]).unwrap();
                    if held.before_moves && body.get("move").is_some() {
                        // As the server says it: words, not JSON.
                        return ("422 Unprocessable Entity", "unknown field `move`".into());
                    }
                    let refused = if body["seal_key"] != json!(held.seal_key) {
                        Some(json!({ "shared_key_version": held.seal_key }))
                    } else {
                        held.rotation_owed.then(|| json!({ "rotation_owed": true }))
                    };
                    if let Some(details) = refused {
                        let body =
                            json!({ "code": "conflict", "message": "no", "details": details });
                        return ("409 Conflict", body.to_string());
                    }
                    let fresh = body["base_snapshot_id"] == json!(held.head);
                    let apply = body.get("apply").filter(|_| fresh).cloned();
                    held.proposals.push(body);
                    // A direct edit lands as the server lands it: the body
                    // becomes the head, and a record sent with it replaces the
                    // note's, over the version it names.
                    if let Some(apply) = &apply {
                        if let Some(sealed) = apply["note_meta"].as_str() {
                            assert_eq!(apply["meta_version"], json!(held.meta_version));
                            let plain =
                                decrypt_envelope(sealed, &KEY, &ad_for_note_meta("n_1")).unwrap();
                            let record: Value = serde_json::from_slice(&plain).unwrap();
                            held.frontmatter = record["frontmatter"].to_string();
                            held.meta_version += 1;
                        }
                        held.head = apply["snapshot_id"].as_str().unwrap().to_string();
                        held.body = apply["payload"].as_str().unwrap().to_string();
                    }
                    ok(json!({ "status": if apply.is_some() { "applied" } else { "pending" } }))
                }
                _ => ("404 Not Found", "{}".into()),
            }
        });
        Self { url, pair, held }
    }

    fn trusted(frontmatter: Value) -> Self {
        Self::new("trusted", "inbox/plan", frontmatter)
    }

    /// The browser moves the note to shared key 2: the same text, sealed again
    /// as a new head.
    pub fn rotate(&self) {
        let mut held = self.held.lock().expect("not poisoned");
        held.seal_key = 2;
        held.rotation_owed = false;
        held.head = "s2".into();
        held.body = encrypt_envelope(b"the body", &KEY, &ad_for_snapshot("n_1", "s2")).unwrap();
    }

    /// The person changes the note's frontmatter in the browser.
    pub fn set_frontmatter(&self, frontmatter: Value) {
        let mut held = self.held.lock().expect("not poisoned");
        held.frontmatter = frontmatter.to_string();
        held.meta_version += 1;
    }

    /// The last proposal the bridge sent.
    pub fn last_proposal(&self) -> Value {
        self.held
            .lock()
            .expect("not poisoned")
            .proposals
            .last()
            .cloned()
            .expect("a proposal was sent")
    }
}

/// What the bridge sealed into the proposal for the browser.
pub(crate) fn sealed_meta(proposal: &Value) -> Value {
    let id = proposal["proposal_id"].as_str().unwrap();
    let plain = decrypt_envelope(
        proposal["meta"].as_str().unwrap(),
        &KEY,
        &ad_for_proposal_meta(id),
    )
    .expect("opens");
    serde_json::from_slice(&plain).unwrap()
}

/// The note's record as the bridge sealed it to land with the edit.
fn sealed_note_meta(proposal: &Value) -> Value {
    serde_json::from_str(&sealed_note_meta_text(proposal)).unwrap()
}

/// The same record as the text the bridge sealed, key order and all.
fn sealed_note_meta_text(proposal: &Value) -> String {
    let plain = decrypt_envelope(
        proposal["apply"]["note_meta"]
            .as_str()
            .expect("note_meta sent"),
        &KEY,
        &ad_for_note_meta("n_1"),
    )
    .expect("opens");
    String::from_utf8(plain).unwrap()
}

pub(crate) struct Bridge<'a> {
    server: &'a EditServer,
    vault: Option<Vault>,
}

impl Backend for Bridge<'_> {
    fn vault(&mut self) -> Result<&mut Vault, String> {
        Ok(self
            .vault
            .get_or_insert_with(|| open_vault(&self.server.url, &self.server.pair)))
    }
}

impl Bridge<'_> {
    /// Call a tool; its text and whether it is an error.
    pub fn call(&mut self, tool: &str, args: Value) -> (String, bool) {
        let res = handle(
            self,
            &json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                     "params": { "name": tool, "arguments": args } }),
        )
        .expect("a response");
        let result = &res["result"];
        (
            result["content"][0]["text"]
                .as_str()
                .unwrap_or("")
                .to_string(),
            result["isError"] == true,
        )
    }

    pub fn read(&mut self) {
        let (text, is_error) = self.call("read_note", json!({ "note": "n_1" }));
        assert!(!is_error && text.contains("snapshot_id: s1"), "{text}");
    }

    fn edit(&mut self, frontmatter: Option<Value>) -> (String, bool) {
        self.edit_at("s1", frontmatter)
    }

    fn edit_at(&mut self, base: &str, frontmatter: Option<Value>) -> (String, bool) {
        let mut args = json!({ "note": "n_1", "base_snapshot_id": base, "body": "new body" });
        if let Some(fm) = frontmatter {
            args["frontmatter"] = fm;
        }
        self.call("propose_edit", args)
    }
}

pub(crate) fn on(server: &EditServer) -> Bridge<'_> {
    Bridge {
        server,
        vault: None,
    }
}

/// An edit that leaves frontmatter out writes none: not on the note, and
/// nothing for the browser to apply either.
#[test]
fn an_edit_without_frontmatter_never_writes_frontmatter() {
    let server = EditServer::trusted(json!({ "status": "draft" }));
    let mut b = on(&server);
    b.read();
    let (text, is_error) = b.edit(None);
    assert!(!is_error, "{text}");
    let sent = server.last_proposal();
    assert!(sent["apply"].is_object(), "a trusted edit still lands");
    assert!(sent["apply"].get("note_meta").is_none(), "{sent}");
    assert!(sent["apply"].get("meta_version").is_none(), "{sent}");
    assert!(sealed_meta(&sent).get("frontmatter_changes").is_none());
}

/// The issue's case: the status and a line of the body change together, and
/// on a trusted note both land in one write.
#[test]
fn a_frontmatter_change_on_a_trusted_note_lands_with_the_body() {
    let server = EditServer::trusted(json!({ "status": "draft", "updated": "2026-11-23" }));
    let mut b = on(&server);
    b.read();
    let (text, is_error) = b.edit(Some(
        json!({ "status": "done", "updated": "2026-11-25", "owner": "agent" }),
    ));
    assert!(!is_error && text.contains("landed at once"), "{text}");
    let sent = server.last_proposal();
    assert_eq!(sent["apply"]["meta_version"], json!(4), "{sent}");
    assert_eq!(
        sealed_note_meta(&sent),
        json!({ "v": 1, "path": "inbox/plan", "structure": null, "imported": true,
                "frontmatter": { "status": "done", "updated": "2026-11-25", "owner": "agent" } })
    );
    assert_eq!(
        sealed_meta(&sent)["frontmatter_changes"],
        json!([
            { "key": "owner", "to": "agent" },
            { "key": "status", "from": "draft", "to": "done" },
            { "key": "updated", "from": "2026-11-23", "to": "2026-11-25" },
        ])
    );
}

/// The person's keys keep the order they put them in: a change rewrites a
/// value in its place, a new key goes at the end, and a removed key closes
/// up without moving the rest.
#[test]
fn a_trusted_frontmatter_change_keeps_the_keys_in_their_order() {
    let server = EditServer::trusted(json!({}));
    server.held.lock().unwrap().frontmatter =
        r#"{"title":"Plan","status":"draft","area":"work","due":"2026-12-01"}"#.into();
    let mut b = on(&server);
    b.read();
    let (text, is_error) = b.edit(Some(
        json!({ "status": "done", "area": "work", "due": "2026-12-01", "owner": "agent" }),
    ));
    assert!(!is_error && text.contains("landed at once"), "{text}");
    let record = sealed_note_meta_text(&server.last_proposal());
    assert!(
        record.contains(
            r#""frontmatter":{"status":"done","area":"work","due":"2026-12-01","owner":"agent"}"#
        ),
        "{record}"
    );
}

/// After an edit lands, reading the note again shows the agent the note as it
/// now is, frontmatter and body together, so its next change starts from
/// there and is not mistaken for one the person made.
#[test]
fn a_read_after_a_landed_edit_shows_its_frontmatter() {
    let server = EditServer::trusted(json!({ "status": "draft", "owner": "me" }));
    let mut b = on(&server);
    b.read();
    let (text, is_error) = b.edit(Some(json!({ "status": "done", "owner": "me" })));
    assert!(!is_error && text.contains("landed at once"), "{text}");
    let head = server.held.lock().unwrap().head.clone();
    let (text, is_error) = b.call("read_note", json!({ "note": "n_1" }));
    assert!(!is_error, "{text}");
    assert!(
        text.contains(&format!("snapshot_id: {head}")) && text.contains(r#""status":"done""#),
        "{text}"
    );
    let (text, is_error) = b.edit_at(&head, Some(json!({ "status": "done", "owner": "agent" })));
    assert!(!is_error && text.contains("landed at once"), "{text}");
}

/// The agent's whole map stands for the keys it changed. A key the person
/// added after the read, which the agent never saw, stays.
#[test]
fn a_key_the_person_set_after_the_read_is_kept() {
    let server = EditServer::trusted(json!({ "status": "draft" }));
    let mut b = on(&server);
    b.read();
    server.set_frontmatter(json!({ "status": "draft", "next": "ship it" }));
    let (text, is_error) = b.edit(Some(json!({ "status": "done" })));
    assert!(!is_error && text.contains("landed at once"), "{text}");
    let sent = server.last_proposal();
    assert_eq!(sent["apply"]["meta_version"], json!(5));
    assert_eq!(
        sealed_note_meta(&sent)["frontmatter"],
        json!({ "status": "done", "next": "ship it" })
    );
}

/// The safety rule: a key the agent changes that the person also changed
/// since the read is not written over. The edit waits for review instead,
/// and the agent is told why.
#[test]
fn a_key_the_person_changed_since_the_read_sends_the_edit_to_review() {
    let server = EditServer::trusted(json!({ "status": "draft" }));
    let mut b = on(&server);
    b.read();
    server.set_frontmatter(json!({ "status": "blocked" }));
    let (text, is_error) = b.edit(Some(json!({ "status": "done" })));
    assert!(!is_error, "{text}");
    assert!(
        text.contains("review") && text.contains("status"),
        "says why: {text}"
    );
    let sent = server.last_proposal();
    assert!(sent.get("apply").is_none(), "nothing lands: {sent}");
    assert_eq!(
        sealed_meta(&sent)["frontmatter_changes"],
        json!([{ "key": "status", "from": "draft", "to": "done" }])
    );
}

/// On a note that is shared, not trusted, the change waits for review with the
/// body, sealed for the browser to show.
#[test]
fn on_a_shared_note_the_change_waits_for_review() {
    let server = EditServer::new("shared", "work/plan", json!({ "status": "draft" }));
    let mut b = on(&server);
    b.read();
    let (text, is_error) = b.edit(Some(json!({})));
    assert!(!is_error && text.contains("review"), "{text}");
    let sent = server.last_proposal();
    assert!(sent.get("apply").is_none());
    assert_eq!(
        sealed_meta(&sent)["frontmatter_changes"],
        json!([{ "key": "status", "from": "draft" }])
    );
}

/// Frontmatter the same as the read changes nothing, so writes nothing.
#[test]
fn frontmatter_as_it_was_read_changes_nothing() {
    let server = EditServer::trusted(json!({ "status": "draft" }));
    let mut b = on(&server);
    b.read();
    let (text, is_error) = b.edit(Some(json!({ "status": "draft" })));
    assert!(!is_error, "{text}");
    let sent = server.last_proposal();
    assert!(sent["apply"].get("note_meta").is_none(), "{sent}");
    assert!(sealed_meta(&sent).get("frontmatter_changes").is_none());
}

/// Without the read it came from, which keys the agent changed cannot be
/// told, so the change is refused and the agent told to read first.
#[test]
fn a_frontmatter_change_without_a_read_is_refused() {
    let server = EditServer::trusted(json!({ "status": "draft" }));
    let mut b = on(&server);
    let (text, is_error) = b.edit(Some(json!({ "status": "done" })));
    assert!(is_error && text.contains("read_note"), "{text}");
    assert!(server.held.lock().unwrap().proposals.is_empty());
    // A read at another head is not the read this edit names.
    b.read();
    let (text, is_error) = b.call(
        "propose_edit",
        json!({ "note": "n_1", "base_snapshot_id": "s0", "body": "x",
                "frontmatter": { "status": "done" } }),
    );
    assert!(is_error && text.contains("read_note"), "{text}");
}

/// What the web app would refuse is refused here, before anything is sealed.
#[test]
fn frontmatter_the_web_app_would_refuse_is_refused() {
    let server = EditServer::trusted(json!({}));
    let mut b = on(&server);
    b.read();
    for bad in [
        json!({ "nested": { "a": 1 } }),
        json!({ "1st": "x" }),
        json!("status: done"),
    ] {
        let (text, is_error) = b.edit(Some(bad.clone()));
        assert!(is_error, "{bad}: {text}");
    }
    assert!(server.held.lock().unwrap().proposals.is_empty());
}

#[test]
fn the_tool_takes_frontmatter() {
    let server = EditServer::trusted(json!({}));
    let mut b = on(&server);
    let listed = handle(
        &mut b,
        &json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }),
    )
    .expect("a response");
    let tools = listed["result"]["tools"].as_array().unwrap();
    let edit = tools.iter().find(|t| t["name"] == "propose_edit").unwrap();
    let property: &Map<String, Value> = edit["inputSchema"]["properties"]["frontmatter"]
        .as_object()
        .expect("a frontmatter property");
    assert_eq!(property["type"], json!("object"));
}
