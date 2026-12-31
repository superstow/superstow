//! The shared side of the vault, opened on this machine.
//!
//! The bridge holds one key: the shared key, unwrapped from the sealed copy
//! the browser made for it. With it, it opens the shared notes' metadata and
//! bodies, and seals what the agent proposes. Private notes never reach it,
//! and would not open if they did.

use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Map, Value};
use superstow_crypto::{
    ad_for_move_meta, ad_for_note_meta, ad_for_proposal, ad_for_proposal_meta, ad_for_snapshot,
    ad_for_vault_doc, bridge_wrap::open_shared_key, bridge_wrap::BridgeKeyPair,
    bridge_wrap::BridgeWrapError, decrypt_envelope, encrypt_envelope, new_note_id, new_proposal_id,
};
use zeroize::Zeroizing;

use crate::api::{ApiError, Client, SharedSnapshot, HEADS_PER_REQUEST};
use crate::frontmatter::{self, Change};

/// How long a listing is trusted before it is fetched again. An agent's tool
/// calls come in bursts; this keeps a burst to one listing without letting a
/// change made in the browser go unseen for long.
const LIST_TTL: Duration = Duration::from_secs(5);

#[derive(Debug, thiserror::Error)]
pub enum VaultError {
    #[error(transparent)]
    Api(#[from] ApiError),
    #[error("the shared key could not be opened; connect this bridge again")]
    KeyUnopenable,
    #[error(
        "this bridge cannot tell that the shared key the server sent came from your browser, \
         so it is not using it. Disconnect this bridge in superstow, under Settings, Bridges, then \
         try again and approve it when your browser asks."
    )]
    UnverifiedKey,
    #[error(
        "this bridge was approved for account {bound}, but the server now offers account \
         {offered}. Not connecting. To switch accounts, forget this bridge and connect again."
    )]
    OtherAccount { bound: String, offered: String },
    #[error(
        "this server sent an older shared key than this bridge has used. Not sending anything: \
         a bridge that was disconnected may still hold that key. If your server was restored \
         from a backup, forget this bridge and connect again."
    )]
    OlderKey,
    #[error("no shared note matches {0}")]
    NoSuchNote(String),
    /// One note's head will not open with the shared key this bridge holds.
    /// Not a rotation (that names a newer key): just this note, so nothing is
    /// reopened over it.
    #[error(
        "the shared note {0} could not be opened on this bridge; it may be changing in the \
         browser. Try again shortly."
    )]
    Unreadable(String),
    #[error("{0}")]
    Invalid(String),
}

/// What an agent reads for a new note proposed where it may not go: the same
/// for every such place, so it never tells a private folder it can see from a
/// place the person has not shared. One proposed into a private folder this
/// bridge cannot see queues, and the browser declines it.
pub const PROPOSAL_REFUSED: &str = "You can only propose new notes inside folders the user \
    shared with you. Ask them to share a folder, or to allow proposals at the root in \
    Settings > Agent access.";

/// What an agent reads for a move to where it may not send a note: the same for
/// every such place, as [`PROPOSAL_REFUSED`] is and for the same reason.
pub const MOVE_REFUSED: &str = "You can only move a note into a folder the user shared with you. \
    Pick one of the folders list_folders shows, or ask them to share that folder.";

/// The body of a proposal to move a note, which changes no text. Read only by an
/// app from before moves, if by anyone.
const MOVE_BODY: &str = "This proposal moves a note. Reload superstow to review it.";

/// What a batch of bodies came to.
pub struct Bodies {
    /// The bodies read, by note id.
    pub texts: HashMap<String, String>,
    /// The notes whose head would not open, so were not read.
    pub unreadable: HashSet<String>,
}

/// A wrap with no tag or a bad one. The log says what happened and which version
/// the server named; nothing of the wrap, the secret or the key goes in it.
fn refused(version: u32) -> VaultError {
    eprintln!(
        "superstow-bridge: refused the shared key the server sent for key version {version}: it \
         was not authenticated with this bridge's approval secret"
    );
    VaultError::UnverifiedKey
}

/// A shared note's metadata, opened.
#[derive(Debug, Clone)]
pub struct Note {
    pub note_id: String,
    pub path: Option<String>,
    pub frontmatter: Map<String, Value>,
    pub access: String,
    /// The version of the record listed, for a write that replaces it.
    pub meta_version: i64,
    /// The whole record as opened, fields this bridge does not read included,
    /// so a write that changes its frontmatter keeps the rest as it was.
    record: Map<String, Value>,
}

#[cfg(test)]
impl Note {
    /// A listed note with empty frontmatter, for tests outside this module.
    pub(crate) fn listed(note_id: &str, path: Option<&str>, access: &str) -> Self {
        Self {
            note_id: note_id.to_string(),
            path: path.map(str::to_string),
            frontmatter: Map::new(),
            access: access.to_string(),
            meta_version: 0,
            record: Map::new(),
        }
    }
}

/// As strict as the browser's `decodeMeta`: every field must be there, `null`
/// included, so a bridge never lists a note the person cannot see.
#[derive(Debug, Clone, Deserialize)]
struct MetaRecord {
    v: u32,
    #[serde(deserialize_with = "present")]
    path: Option<String>,
    frontmatter: Map<String, Value>,
    #[serde(deserialize_with = "present", rename = "structure")]
    _structure: Option<Map<String, Value>>,
}

/// An `Option` serde does not default when the field is missing.
fn present<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::deserialize(deserializer)
}

#[derive(Debug, Clone, Deserialize)]
struct Rule {
    folder_path: String,
    access: Access,
    kind: String,
}

impl Rule {
    fn is_private_note(&self) -> bool {
        self.kind == "file" && self.access == Access::Private
    }
}

/// An agent access level, ordered from most private to most open as the
/// browser orders them. Read from text, anything unknown counts as private,
/// the safe end.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize)]
#[serde(from = "String")]
pub enum Access {
    Private,
    Shared,
    Trusted,
}

impl Access {
    pub fn as_str(self) -> &'static str {
        match self {
            Access::Private => "private",
            Access::Shared => "shared",
            Access::Trusted => "trusted",
        }
    }

    /// Whether an agent may see what is at this level.
    pub fn is_open(self) -> bool {
        self >= Access::Shared
    }
}

impl From<&str> for Access {
    fn from(level: &str) -> Self {
        match level {
            "shared" => Access::Shared,
            "trusted" => Access::Trusted,
            _ => Access::Private,
        }
    }
}

impl From<String> for Access {
    fn from(level: String) -> Self {
        Access::from(level.as_str())
    }
}

impl std::fmt::Display for Access {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Whether `path` is `folder` or lies below it.
pub(crate) fn at_or_under(path: &str, folder: &str) -> bool {
    path.strip_prefix(folder)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

/// What a note's body and head are, as read.
pub struct Body {
    pub snapshot_id: String,
    pub text: String,
}

/// What a read showed the agent beside the text, with the head it read. An
/// edit's frontmatter is compared with this one's, to tell which keys the agent
/// changed; a move starts from this path, to tell whether the note has moved
/// since.
struct Read {
    head: String,
    path: Option<String>,
    frontmatter: Map<String, Value>,
}

/// What reads showed the agent on one account, taken from a vault that is to be
/// opened again. A new shared key seals the same notes again under new snapshot
/// ids, but does not change what the agent was shown, which is all these say: the
/// next proposal is still checked against the notes and rules listed afresh.
pub struct Reads {
    account_id: String,
    by_note: HashMap<String, Read>,
}

pub struct Vault {
    client: Client,
    account_id: String,
    bridge_id: String,
    version: u32,
    key: Zeroizing<[u8; 32]>,
    notes: Vec<Note>,
    listed_at: Option<Instant>,
    /// Each listed note's head as the listing named it, by note id: `None`
    /// for a note listed with no body yet. A note the listing said nothing
    /// about (an older server) is not here at all.
    heads: HashMap<String, Option<String>>,
    rules: Vec<Rule>,
    /// Whether the person blocks new notes where no rule covers the path, as
    /// the rules last read said. Missing means allowed.
    root_blocked: bool,
    /// Whether the rules last read can be gone on: not an older copy served
    /// again, which may leave out a folder the person has shared since.
    rules_known: bool,
    rules_at: Option<Instant>,
    /// The highest rules version opened, here or by an earlier run.
    rules_floor: u32,
    /// Bodies read, by note id: the snapshot each was read at, and its text.
    bodies: HashMap<String, (String, String)>,
    /// What each note's last read showed the agent, by note id.
    reads: HashMap<String, Read>,
    /// The newest bridge release, as the session named it.
    latest_bridge_version: Option<String>,
    /// What this bridge is called in superstow, as the session named it.
    label: Option<String>,
}

/// What a bridge knows of the account it serves, before it opens.
#[derive(Debug, Clone, Copy, Default)]
pub struct Bound<'a> {
    /// The account it is bound to; `None` before its first open.
    pub account: Option<&'a str>,
    /// That account has been deleted, so another may take its place.
    pub gone: bool,
    /// The highest shared key version it has opened there.
    pub highest_key: u32,
}

impl Vault {
    /// Fetch this bridge's session and open its wrapped shared key.
    pub fn open(
        client: Client,
        pair: &BridgeKeyPair,
        bound: Bound<'_>,
        approval_secret: Option<&str>,
    ) -> Result<Self, VaultError> {
        let session = client.session()?;
        // The first account to approve a bridge is the one it serves. A
        // stranger who learned the code and approved it first is shown to
        // the user on the first tool result, and can never replace the
        // account the bridge was bound to while that account exists.
        let other = bound.account.filter(|a| *a != session.account_id);
        if let (Some(account), false) = (other, bound.gone) {
            return Err(VaultError::OtherAccount {
                bound: account_hint(account),
                offered: account_hint(&session.account_id),
            });
        }
        // Shared key versions only go up. A lower one than this bridge has
        // opened is an old wrap served again: a bridge that was disconnected
        // since may hold that key. Another account's versions are its own.
        if other.is_none() && session.shared_key_version < bound.highest_key {
            return Err(VaultError::OlderKey);
        }
        // The server can seal anything to this bridge's public key. Only a holder
        // of the approval secret can make the tag, and that is the browser the
        // person approved this bridge from.
        let secret = approval_secret.ok_or_else(|| refused(session.shared_key_version))?;
        let key = open_shared_key(
            pair,
            &session.wrapped_shared_key,
            &session.account_id,
            session.shared_key_version,
            secret,
        )
        .map_err(|e| match e {
            BridgeWrapError::Unauthenticated => refused(session.shared_key_version),
            _ => VaultError::KeyUnopenable,
        })?;
        Ok(Self {
            client,
            account_id: session.account_id,
            bridge_id: session.bridge_id,
            version: session.shared_key_version,
            key,
            notes: Vec::new(),
            listed_at: None,
            heads: HashMap::new(),
            rules: Vec::new(),
            root_blocked: false,
            rules_known: true,
            rules_at: None,
            rules_floor: 0,
            bodies: HashMap::new(),
            reads: HashMap::new(),
            latest_bridge_version: session.latest_bridge_version,
            label: session.label,
        })
    }

    /// The newest bridge release the server named, if it named one.
    pub fn latest_bridge_version(&self) -> Option<&str> {
        self.latest_bridge_version.as_deref()
    }

    /// What this bridge is called in superstow, if the server said.
    pub fn label(&self) -> Option<&str> {
        self.label.as_deref()
    }

    /// Start from the highest rules version an earlier run opened.
    pub fn with_rules_floor(mut self, floor: u32) -> Self {
        self.rules_floor = floor;
        self
    }

    /// Go on from what an earlier opening's reads showed the agent, if it was of
    /// the same account.
    pub fn with_reads(mut self, reads: Option<Reads>) -> Self {
        if let Some(reads) = reads.filter(|r| r.account_id == self.account_id) {
            self.reads = reads.by_note;
        }
        self
    }

    /// What reads showed the agent, for the vault opened after this one.
    pub fn into_reads(self) -> Reads {
        Reads {
            account_id: self.account_id,
            by_note: self.reads,
        }
    }

    /// The highest rules version opened, to record.
    pub fn rules_version(&self) -> u32 {
        self.rules_floor
    }

    /// The account's last four characters, to say which one this bridge
    /// serves (an account number is a credential half; never print it whole).
    pub fn account_hint(&self) -> String {
        account_hint(&self.account_id)
    }

    /// The shared key version this vault opened, to record as the highest.
    pub fn key_version(&self) -> u32 {
        self.version
    }

    /// This bridge's id on that account.
    pub fn bridge_id(&self) -> &str {
        &self.bridge_id
    }

    /// The account this vault belongs to, to bind the bridge to.
    pub fn account_id(&self) -> &str {
        &self.account_id
    }

    /// The shared notes, refreshed when the last listing is older than a few
    /// seconds. A note still sealed under an older key (mid rotation) is left
    /// out rather than shown half-read. A note under a newer key means the key
    /// moved on since this session opened: that is an error, so the caller
    /// opens again with the new wrap, rather than an empty listing.
    pub fn notes(&mut self) -> Result<&[Note], VaultError> {
        let stale = self.listed_at.is_none_or(|t| t.elapsed() > LIST_TTL);
        if stale {
            let rows = self.client.notes()?;
            if rows.iter().any(|r| r.seal_key > self.version) {
                return Err(VaultError::OlderKey);
            }
            let mut notes = Vec::with_capacity(rows.len());
            let mut heads = HashMap::with_capacity(rows.len());
            for row in rows {
                if row.seal_key != self.version {
                    continue;
                }
                let Some(meta) = row.meta.as_deref() else {
                    continue;
                };
                let Ok(plain) = decrypt_envelope(meta, &self.key, &ad_for_note_meta(&row.note_id))
                else {
                    continue;
                };
                let Ok(Value::Object(whole)) = serde_json::from_slice::<Value>(&plain) else {
                    continue;
                };
                let Ok(record) = MetaRecord::deserialize(&Value::Object(whole.clone())) else {
                    continue;
                };
                if record.v != 1 {
                    continue;
                }
                if let Some(head) = row.head_snapshot_id {
                    heads.insert(row.note_id.clone(), head);
                }
                notes.push(Note {
                    note_id: row.note_id,
                    path: record.path,
                    frontmatter: record.frontmatter,
                    access: row.access,
                    meta_version: row.meta_version,
                    record: whole,
                });
            }
            // By path, then id: a total order, so a list or search cursor
            // (the last note a page returned) marks one place in it.
            notes.sort_by(|a, b| (&a.path, &a.note_id).cmp(&(&b.path, &b.note_id)));
            self.notes = notes;
            self.heads = heads;
            self.listed_at = Some(Instant::now());
        }
        Ok(&self.notes)
    }

    /// Refuse to seal anything while a listed note names a newer key than
    /// this session's: the key moved on, and the server is still handing
    /// this bridge the old one. The listing itself refuses that.
    fn check_key_current(&mut self) -> Result<(), VaultError> {
        self.notes().map(|_| ())
    }

    /// Find a note by id or by exact path.
    pub fn find(&mut self, id_or_path: &str) -> Result<Note, VaultError> {
        let wanted = id_or_path.trim();
        self.notes()?
            .iter()
            .find(|n| n.note_id == wanted || n.path.as_deref() == Some(wanted))
            .cloned()
            .ok_or_else(|| VaultError::NoSuchNote(wanted.to_string()))
    }

    /// What a fresh listing says of a note's head: `Some(Some(id))` its head,
    /// `Some(None)` no body yet. `None` when the listing is stale (it vouches
    /// for nothing: the head may have moved) or said nothing of it.
    fn listed_head(&self, note_id: &str) -> Option<&Option<String>> {
        let fresh = self.listed_at.is_some_and(|t| t.elapsed() <= LIST_TTL);
        self.heads.get(note_id).filter(|_| fresh)
    }

    /// The body held for a note, if it was read at the head a fresh listing
    /// names.
    ///
    /// Served from memory, it skips the server's access check. So for up to
    /// `LIST_TTL` after a listing, a note whose sharing was just revoked can
    /// still be read here. Accepted: the bridge already holds that text, read
    /// while it was shared, and the window is the listing's own, during which
    /// the note is listed (and searched) as shared anyway. The next listing
    /// drops it.
    fn held_at_head(&self, note_id: &str) -> Option<Body> {
        let head = self.listed_head(note_id)?.as_ref()?;
        let (id, text) = self.bodies.get(note_id).filter(|(id, _)| id == head)?;
        Some(Body {
            snapshot_id: id.clone(),
            text: text.clone(),
        })
    }

    /// Read a note for the agent: its metadata and current body. The
    /// path and frontmatter shown are kept with the head read, for what the agent
    /// proposes from them.
    pub fn read(&mut self, id_or_path: &str) -> Result<(Note, Body), VaultError> {
        let note = self.find(id_or_path)?;
        let body = self.body(&note.note_id)?;
        self.reads.insert(
            note.note_id.clone(),
            Read {
                head: body.snapshot_id.clone(),
                path: note.path.clone(),
                frontmatter: note.frontmatter.clone(),
            },
        );
        Ok((note, body))
    }

    /// What the agent's last read of a note showed it, if that read was at
    /// `snapshot_id`: a move and a frontmatter change are worked out from it.
    fn read_at(&self, note_id: &str, snapshot_id: &str) -> Result<&Read, VaultError> {
        self.reads
            .get(note_id)
            .filter(|read| read.head == snapshot_id)
            .ok_or_else(|| {
                VaultError::Invalid(
                    "a move or a frontmatter change is worked out from what read_note showed you, \
                     and this bridge holds no read of the note at that base_snapshot_id: it was not \
                     read, it was read again since, or the bridge has restarted or been connected \
                     again. Read it with read_note now and pass the snapshot_id that returns."
                        .into(),
                )
            })
    }

    /// A note's current body: held, when the listing names the head it was
    /// read at; otherwise fetched, and opened unless its head has not moved.
    pub fn body(&mut self, note_id: &str) -> Result<Body, VaultError> {
        if let Some(held) = self.held_at_head(note_id) {
            return Ok(held);
        }
        let snap = match self.client.snapshot(note_id) {
            Ok(s) => s,
            Err(ApiError::NotFound) => return Err(VaultError::NoSuchNote(note_id.to_string())),
            Err(e) => return Err(e.into()),
        };
        self.keep(note_id, snap)
    }

    /// The current bodies of `note_ids`: those held at the listed head from
    /// memory, the rest read [`HEADS_PER_REQUEST`] to a request.
    ///
    /// A note gone since the listing, or listed with no body, is left out, as
    /// the per-note read answers for it. A note whose head will not open is
    /// named in `unreadable` and passed over. A head under a newer key (the
    /// key moved on) and any failure of the request itself are returned, so a
    /// caller never mistakes notes it could not read for notes without a match.
    pub fn bodies(&mut self, note_ids: &[&str]) -> Result<Bodies, VaultError> {
        let mut out = Bodies {
            texts: HashMap::with_capacity(note_ids.len()),
            unreadable: HashSet::new(),
        };
        let mut wanted = Vec::new();
        for &id in note_ids {
            if let Some(held) = self.held_at_head(id) {
                out.texts.insert(id.to_string(), held.text);
            } else if self.listed_head(id) != Some(&None) {
                wanted.push(id);
            }
        }
        for chunk in wanted.chunks(HEADS_PER_REQUEST) {
            let mut pending: HashSet<&str> = chunk.iter().copied().collect();
            while !pending.is_empty() {
                let asked: Vec<&str> = chunk
                    .iter()
                    .copied()
                    .filter(|id| pending.contains(id))
                    .collect();
                let got = self.client.heads(&asked).map_err(|e| match e {
                    // No such route: a server older than this bridge. It answers
                    // 405, as its per-note GET route matches the path.
                    ApiError::NotFound | ApiError::Server { status: 405, .. } => {
                        VaultError::Invalid(
                            "this superstow server is older than this bridge and cannot search; \
                         update the server"
                                .into(),
                        )
                    }
                    e => e.into(),
                })?;
                for snap in got.heads {
                    // Only what was asked for. The id is bound into what the
                    // head was sealed with, so another note's head would not
                    // open under it anyway.
                    let Some(&id) = pending.get(snap.note_id.as_str()) else {
                        continue;
                    };
                    match self.keep(id, snap) {
                        Ok(body) => {
                            out.texts.insert(id.to_string(), body.text);
                        }
                        Err(VaultError::Unreadable(_)) => {
                            out.unreadable.insert(id.to_string());
                        }
                        Err(e) => return Err(e),
                    }
                }
                let rest: HashSet<&str> = got
                    .remaining
                    .iter()
                    .filter_map(|r| pending.get(r.as_str()).copied())
                    .collect();
                // Each answer must get further, or a server could keep this
                // bridge asking forever.
                if rest.len() >= pending.len() {
                    return Err(ApiError::BadResponse.into());
                }
                pending = rest;
            }
        }
        Ok(out)
    }

    /// Forget when the listing was fetched, so the next call fetches it.
    #[cfg(test)]
    pub(crate) fn expire_listing(&mut self) {
        self.listed_at = None;
    }

    /// Open a head the server sent for `note_id` and hold its body.
    fn keep(&mut self, note_id: &str, snap: SharedSnapshot) -> Result<Body, VaultError> {
        if let Some((id, text)) = self.bodies.get(note_id) {
            if *id == snap.snapshot_id {
                return Ok(Body {
                    snapshot_id: id.clone(),
                    text: text.clone(),
                });
            }
        }
        // A newer key means the key moved on since this session opened: the
        // caller reopens. An older one, or a head that will not open, is this
        // note alone, and reopening would change nothing.
        if snap.seal_key > self.version {
            return Err(VaultError::KeyUnopenable);
        }
        let unreadable = || VaultError::Unreadable(note_id.to_string());
        if snap.seal_key != self.version {
            return Err(unreadable());
        }
        let plain = decrypt_envelope(
            &snap.ciphertext,
            &self.key,
            &ad_for_snapshot(note_id, &snap.snapshot_id),
        )
        .map_err(|_| unreadable())?;
        let text = String::from_utf8_lossy(&plain).into_owned();
        self.bodies.insert(
            note_id.to_string(),
            (snap.snapshot_id.clone(), text.clone()),
        );
        Ok(Body {
            snapshot_id: snap.snapshot_id,
            text,
        })
    }

    /// The sealed copy of the browser's rules on shared folders, refreshed
    /// on the same schedule as the listing.
    fn rules(&mut self) -> Result<&[Rule], VaultError> {
        let stale = self.rules_at.is_none_or(|t| t.elapsed() > LIST_TTL);
        if stale {
            self.root_blocked = false;
            self.rules_known = true;
            self.rules = match self.client.shared_rules()? {
                None => Vec::new(),
                Some(doc) => {
                    // A version that fits no document opens nothing: it is bound in.
                    let version =
                        u32::try_from(doc.version).map_err(|_| VaultError::KeyUnopenable)?;
                    let plain = decrypt_envelope(
                        &doc.payload,
                        &self.key,
                        &ad_for_vault_doc("shared_rules", version),
                    )
                    .map_err(|_| VaultError::KeyUnopenable)?;
                    // An older copy served again: it could still trust a folder
                    // the person has since taken off trusted. Read as no rules,
                    // so everything waits for review.
                    if version < self.rules_floor {
                        eprintln!(
                            "superstow-bridge: the server sent older sharing rules (version \
                             {version}) than this bridge has read; sending everything for review"
                        );
                        self.rules_known = false;
                        Vec::new()
                    } else {
                        self.rules_floor = version;
                        let parsed: Value = serde_json::from_slice(&plain).unwrap_or(Value::Null);
                        self.root_blocked = parsed["root_proposals"] == "block";
                        let mut rules: Vec<Rule> =
                            serde_json::from_value(parsed["rules"].clone()).unwrap_or_default();
                        // No answer may turn on one: its path is as any free one,
                        // and the person alone is told of a clash.
                        rules.retain(|r| !r.is_private_note());
                        rules
                    }
                }
            };
            self.rules_at = Some(Instant::now());
        }
        Ok(&self.rules)
    }

    /// The rules' folder levels, for an overview of the shared folders. Read
    /// on the listing's schedule: it decides nothing about where a write lands.
    pub fn folder_levels(&mut self) -> Result<FolderLevels, VaultError> {
        Ok(FolderLevels(
            self.rules()?
                .iter()
                .filter(|r| r.kind != "file")
                .cloned()
                .collect(),
        ))
    }

    /// The level the browser's rules give `path`, read fresh as `placement`
    /// reads them: a cached copy could still trust a folder the person has
    /// just taken off trusted. With no covering rule, private.
    #[cfg(test)]
    pub fn level_at(&mut self, path: &str) -> Result<Access, VaultError> {
        self.rules_at = None;
        Ok(resolve(path, self.rules()?))
    }

    /// Where a new note at `path` would go, on the rules read fresh. A private
    /// rule this bridge can see refuses it, and so does a place no rule covers
    /// while the person blocks those. Private folders outside the shared ones
    /// are never in the rules a bridge holds: a note proposed into one queues,
    /// and the browser declines it.
    fn placement(&mut self, path: &str) -> Result<Placement, VaultError> {
        self.rules_at = None;
        self.rules()?;
        if !self.rules_known {
            return Ok(Placement::Review);
        }
        match covering(path, &self.rules) {
            None if self.root_blocked => Err(VaultError::Invalid(PROPOSAL_REFUSED.into())),
            None => Ok(Placement::Unshared),
            Some(rule) => match rule.access {
                Access::Trusted => Ok(Placement::Trusted),
                Access::Shared => Ok(Placement::Review),
                Access::Private => Err(VaultError::Invalid(PROPOSAL_REFUSED.into())),
            },
        }
    }

    /// Propose a new note. Lands at once (as a trusted note) when the rules put
    /// its path in a trusted folder; otherwise it waits for review, unless
    /// `placement` refuses the place.
    pub fn propose_note(
        &mut self,
        path: &str,
        body: &str,
        frontmatter: Map<String, Value>,
        summary: Option<&str>,
        provenance: &Provenance,
    ) -> Result<Value, VaultError> {
        check_path(path)?;
        check_name(path)?;
        self.check_key_current()?;
        if self.taken(path, None)? {
            return Err(VaultError::Invalid(format!(
                "A note named \"{}\" is already there. Pick another path, or read that note \
                 and propose an edit to it.",
                leaf_name(path)
            )));
        }
        let placement = self.placement(path)?;
        let proposal_id = new_proposal_id();
        let mut request = self.proposal(
            &proposal_id,
            None,
            None,
            body,
            path,
            &frontmatter,
            &[],
            summary,
            provenance,
        )?;
        if placement == Placement::Trusted {
            let note_id = new_note_id();
            let snapshot_id = uuid::Uuid::new_v4().to_string();
            request["apply"] = json!({
                "snapshot_id": snapshot_id,
                "payload": self.seal(body.as_bytes(), &ad_for_snapshot(&note_id, &snapshot_id))?,
                "note_id": note_id,
                "note_meta": self.seal(
                    &serde_json::to_vec(&json!({
                        "v": 1, "path": path, "frontmatter": frontmatter, "structure": null
                    }))
                    .expect("serialises"),
                    &ad_for_note_meta(&note_id),
                )?,
            });
        }
        self.listed_at = None;
        let mut res = self.client.propose(&request)?;
        if placement == Placement::Unshared {
            res["outside_shared"] = json!(true);
        }
        Ok(res)
    }

    /// Whether a note other than `except` is at `path`. Compared ignoring case, as
    /// links match a path. Only the notes this bridge can see: a clash with a
    /// private one is for the browser to show the person, and never said here.
    fn taken(&mut self, path: &str, except: Option<&str>) -> Result<bool, VaultError> {
        let wanted = path.to_lowercase();
        Ok(self.notes()?.iter().any(|n| {
            Some(n.note_id.as_str()) != except
                && n.path
                    .as_deref()
                    .is_some_and(|p| p.to_lowercase() == wanted)
        }))
    }

    /// Propose moving a shared note to `to`, its whole new path: a rename when
    /// the folder stays the same. It always waits for the person, whose browser
    /// moves the note when they accept it.
    pub fn propose_move(
        &mut self,
        note: &Note,
        base_snapshot_id: &str,
        to: &str,
        summary: Option<&str>,
        provenance: &Provenance,
    ) -> Result<Value, VaultError> {
        check_path(to)?;
        check_name(to)?;
        // The folders too: links to the note may have to name them.
        if holds_link_syntax(to) {
            return Err(VaultError::Invalid(
                "A folder in the path to move to can't contain [ ] # | or ^. They're used for \
                 links between notes. Pick another folder, or ask the user to move the note."
                    .into(),
            ));
        }
        // Listed afresh: the note may have moved, or another taken the path.
        self.listed_at = None;
        self.check_key_current()?;
        let from = self.read_at(&note.note_id, base_snapshot_id)?.path.clone();
        let now = self.find(&note.note_id)?;
        if now.path.as_deref() == Some(to) {
            return Err(VaultError::Invalid(format!(
                "The note is already at \"{to}\". Pass the whole new path, folder and title."
            )));
        }
        if self.taken(to, Some(&note.note_id))? {
            return Err(VaultError::Invalid(format!(
                "A note named \"{}\" is already there. Pick another path.",
                leaf_name(to)
            )));
        }
        self.check_move_allowed(to)?;
        let proposal_id = new_proposal_id();
        // The paths go sealed and nowhere else: the server knows that this is a
        // move, never from where or to where. The target and base are here too for
        // the reason `proposal` gives.
        let meta = json!({
            "v": 1, "from": from, "to": to, "summary": summary,
            "target": note.note_id, "base": base_snapshot_id,
        });
        let request = json!({
            "proposal_id": proposal_id,
            "target_note_id": note.note_id,
            "base_snapshot_id": base_snapshot_id,
            "body": self.seal(
                MOVE_BODY.as_bytes(),
                &ad_for_proposal(&proposal_id, &self.bridge_id),
            )?,
            "meta": self.seal(
                &serde_json::to_vec(&meta).expect("serialises"),
                &ad_for_move_meta(&proposal_id),
            )?,
            "seal_key": self.version,
            "model": provenance.model,
            "session_id": provenance.session_id,
            "move": true,
        });
        self.client.propose(&request).map_err(|e| match e {
            // A server from before moves refuses the field it does not know.
            ApiError::Server { status: 422, .. } => VaultError::Invalid(
                "this superstow server is older than this bridge and cannot take a move; update \
                 the server, or ask the user to move the note"
                    .into(),
            ),
            e => e.into(),
        })
    }

    /// Refuse a move to where agents may not read, on the rules read fresh: a
    /// folder that is private, or that no rule covers. Nothing is refused when the
    /// rules cannot be gone on: the browser checks it again.
    fn check_move_allowed(&mut self, to: &str) -> Result<(), VaultError> {
        self.rules_at = None;
        self.rules()?;
        if !self.rules_known {
            return Ok(());
        }
        let folder = to.rsplit_once('/').map(|(folder, _)| folder);
        let folders = self.folder_levels()?;
        if folder.is_some_and(|f| folders.level(f).is_open()) && resolve(to, &self.rules).is_open()
        {
            return Ok(());
        }
        Err(VaultError::Invalid(MOVE_REFUSED.into()))
    }

    /// Propose a replacement body for a shared note, naming the head the agent
    /// read, and with `frontmatter` the whole new map. Lands at once on a
    /// trusted note if that head is still current and no key the agent changed
    /// has changed since its read.
    ///
    /// Of `frontmatter`, only the keys that differ from the map the agent's
    /// read showed are a change: those are sealed for the browser, and applied
    /// onto the note's frontmatter as it is now. Leaving it out changes none.
    pub fn propose_edit(
        &mut self,
        note: &Note,
        base_snapshot_id: &str,
        body: &str,
        frontmatter: Option<&Map<String, Value>>,
        summary: Option<&str>,
        provenance: &Provenance,
    ) -> Result<Value, VaultError> {
        let changes = match frontmatter {
            None => Vec::new(),
            Some(next) => {
                frontmatter::check(next).map_err(VaultError::Invalid)?;
                let read = self.read_at(&note.note_id, base_snapshot_id)?;
                frontmatter::changes(&read.frontmatter, next)
            }
        };
        self.check_key_current()?;
        let proposal_id = new_proposal_id();
        let path = note.path.clone().unwrap_or_default();
        let mut request = self.proposal(
            &proposal_id,
            Some(&note.note_id),
            Some(base_snapshot_id),
            body,
            &path,
            &note.frontmatter,
            &changes,
            summary,
            provenance,
        )?;
        let rules = self.rules()?;
        let mut direct = lands_directly(&note.access, note.path.as_deref(), rules);
        let ruled = note
            .path
            .as_deref()
            .map_or(Access::Private, |p| resolve(p, rules));
        if (Access::from(note.access.as_str()) == Access::Trusted) != (ruled == Access::Trusted) {
            eprintln!(
                "superstow-bridge: the server lists {} as {} but the sealed rules say {}; sending the edit for review",
                note.note_id, note.access, ruled
            );
        }
        // The record to land with the body, when the frontmatter changes: the
        // note's as it is now, read fresh, with only the agent's keys changed.
        let mut record = None;
        let mut moved = Vec::new();
        if direct && !changes.is_empty() {
            self.listed_at = None;
            self.check_key_current()?;
            let now = self.find(&note.note_id)?;
            match frontmatter::apply(&now.frontmatter, &changes) {
                Ok(merged) => {
                    let mut whole = now.record.clone();
                    whole.insert("frontmatter".into(), Value::Object(merged));
                    record = Some((whole, now.meta_version));
                }
                Err(keys) => {
                    direct = false;
                    moved = keys;
                }
            }
        }
        if direct {
            let snapshot_id = uuid::Uuid::new_v4().to_string();
            request["apply"] = json!({
                "snapshot_id": snapshot_id,
                "payload": self.seal(body.as_bytes(), &ad_for_snapshot(&note.note_id, &snapshot_id))?,
            });
            if let Some((whole, version)) = record {
                request["apply"]["note_meta"] = json!(self.seal(
                    &serde_json::to_vec(&whole).expect("serialises"),
                    &ad_for_note_meta(&note.note_id),
                )?);
                request["apply"]["meta_version"] = json!(version);
            }
        }
        // A landed edit moves the head and may move the record, so the next
        // read lists afresh rather than pairing the new body with the old
        // frontmatter.
        self.bodies.remove(&note.note_id);
        self.listed_at = None;
        let mut res = self.client.propose(&request)?;
        if !moved.is_empty() {
            res["frontmatter_moved"] = json!(moved);
        }
        Ok(res)
    }

    #[allow(clippy::too_many_arguments)]
    fn proposal(
        &self,
        proposal_id: &str,
        target: Option<&str>,
        base: Option<&str>,
        body: &str,
        path: &str,
        frontmatter: &Map<String, Value>,
        changes: &[Change],
        summary: Option<&str>,
        provenance: &Provenance,
    ) -> Result<Value, VaultError> {
        // The target and base travel readable for the server's checks, and
        // sealed here too: the browser accepts only if the two agree, so the
        // server cannot point this body at another note.
        let mut meta = json!({
            "v": 1, "path": path, "frontmatter": frontmatter, "summary": summary,
            "target": target, "base": base,
        });
        // An edit's frontmatter change, key by key, for the browser to show and
        // apply. Left out when there is none, as an older bridge leaves it out:
        // the `frontmatter` above is the note's as listed, never a change.
        if !changes.is_empty() {
            meta["frontmatter_changes"] = json!(changes);
        }
        Ok(json!({
            "proposal_id": proposal_id,
            "target_note_id": target,
            "base_snapshot_id": base,
            "body": self.seal(body.as_bytes(), &ad_for_proposal(proposal_id, &self.bridge_id))?,
            "meta": self.seal(
                &serde_json::to_vec(&meta).expect("serialises"),
                &ad_for_proposal_meta(proposal_id),
            )?,
            "seal_key": self.version,
            "model": provenance.model,
            "session_id": provenance.session_id,
        }))
    }

    fn seal(&self, plaintext: &[u8], ad: &[u8]) -> Result<String, VaultError> {
        encrypt_envelope(plaintext, &self.key, ad)
            .map_err(|e| VaultError::Invalid(format!("could not seal: {e}")))
    }
}

/// An account's last four characters (an account number is a credential
/// half; never print it whole).
pub fn account_hint(account_id: &str) -> String {
    let tail: String = account_id.chars().rev().take(4).collect();
    format!("…{}", tail.chars().rev().collect::<String>())
}

/// Who is writing, as the agent reports it. Recorded with the proposal.
#[derive(Debug, Clone, Default)]
pub struct Provenance {
    pub model: Option<String>,
    pub session_id: Option<String>,
}

/// Where a new note would go, as the rules say.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Placement {
    /// A trusted folder: it lands at once.
    Trusted,
    /// It waits for review: a shared folder, or rules this bridge cannot go on.
    Review,
    /// No rule covers it, and the person allows that: it waits for review,
    /// and once accepted it takes their default level for new notes (private
    /// unless they chose another and have paid time).
    Unshared,
}

/// The nearest covering rule, as the browser finds it: a folder rule covers
/// its subtree, a note rule only its own path. When a folder rule and a note
/// rule share the nearest key, the more private wins, whatever order they
/// come in. None when no rule covers `path`.
fn covering<'a>(path: &str, rules: &'a [Rule]) -> Option<&'a Rule> {
    rules
        .iter()
        .filter(|r| {
            if r.kind == "file" {
                r.folder_path == path
            } else {
                at_or_under(path, &r.folder_path)
            }
        })
        .min_by_key(|r| (Reverse(r.folder_path.len()), r.access))
}

/// The nearest covering rule's level (see [`covering`]), or private with none.
fn resolve(path: &str, rules: &[Rule]) -> Access {
    covering(path, rules).map_or(Access::Private, |r| r.access)
}

/// The folder rules a bridge holds (note rules left out: they cover one note,
/// not a folder), which give each folder its level as the browser does.
pub struct FolderLevels(Vec<Rule>);

impl FolderLevels {
    /// The level the rules give the folder at `path`: the nearest covering
    /// folder rule's, or private with none.
    pub fn level(&self, path: &str) -> Access {
        resolve(path, &self.0)
    }

    /// The folders a rule shares or trusts. Private rules are left out: they
    /// name folders an agent is not to know of.
    pub fn open(&self) -> impl Iterator<Item = &str> {
        self.0
            .iter()
            .filter(|r| r.access.is_open())
            .map(|r| r.folder_path.as_str())
    }

    /// Folder rules from `(path, level)` pairs.
    #[cfg(test)]
    pub(crate) fn of(rules: &[(&str, &str)]) -> Self {
        Self(
            rules
                .iter()
                .map(|(path, access)| Rule {
                    folder_path: (*path).into(),
                    access: (*access).into(),
                    kind: "folder".into(),
                })
                .collect(),
        )
    }
}

/// Whether an agent's edit may land without review: only when the server's
/// listing and this bridge's own sealed rules both say trusted. The server's
/// level is plain text it could change; the rules are sealed. An unfiled
/// note has no path for a rule to cover, so it is never trusted.
fn lands_directly(server_access: &str, path: Option<&str>, rules: &[Rule]) -> bool {
    Access::from(server_access) == Access::Trusted
        && path.is_some_and(|p| resolve(p, rules) == Access::Trusted)
}

/// The longest path, in characters (Unicode scalar values), as the browser
/// counts it.
const PATH_MAX_CHARS: usize = 512;

/// A control character, as the browser refuses it: C0 (U+0000 to U+001F),
/// DEL (U+007F) and C1 (U+0080 to U+009F).
const fn is_path_control(c: char) -> bool {
    matches!(c, '\u{0}'..='\u{1f}' | '\u{7f}'..='\u{9f}')
}

/// The path rules the server used to enforce and the browser now does.
/// `fixtures/path-cases.json` pins both sides to the same answers.
pub fn check_path(path: &str) -> Result<(), VaultError> {
    let bad = |why: &str| Err(VaultError::Invalid(format!("path {why}")));
    if path.is_empty() || path.chars().nth(PATH_MAX_CHARS).is_some() {
        return bad(&format!("must be 1 to {PATH_MAX_CHARS} characters"));
    }
    if path.starts_with('/') || path.ends_with('/') {
        return bad("must not start or end with /");
    }
    if path.trim() != path || path.chars().any(is_path_control) {
        return bad("must not have surrounding spaces or control characters");
    }
    if path
        .split('/')
        .any(|s| s.is_empty() || s == "." || s == "..")
    {
        return bad("must not have empty, . or .. segments");
    }
    Ok(())
}

/// A path's last segment: the note's name.
fn leaf_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// Whether `text` holds a character links between notes use.
fn holds_link_syntax(text: &str) -> bool {
    text.contains(['[', ']', '#', '|', '^'])
}

/// Refuse a note name holding link syntax, as the browser does: a name with
/// one could never be linked to. Only the name is checked, not its folders.
pub fn check_name(path: &str) -> Result<(), VaultError> {
    if holds_link_syntax(leaf_name(path)) {
        return Err(VaultError::Invalid(
            "A name can't contain [ ] # | or ^. They're used for links between notes.".into(),
        ));
    }
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    fn rule(path: &str, access: &str, kind: &str) -> Rule {
        Rule {
            folder_path: path.into(),
            access: access.into(),
            kind: kind.into(),
        }
    }

    #[test]
    fn the_nearest_rule_decides_and_nothing_means_private() {
        let rules = [
            rule("capture", "trusted", "folder"),
            rule("capture/journal", "private", "folder"),
            rule("capture/journal/ok", "trusted", "file"),
        ];
        assert_eq!(resolve("capture/idea", &rules), Access::Trusted);
        assert_eq!(resolve("capture/journal/day", &rules), Access::Private);
        assert_eq!(resolve("capture/journal/ok", &rules), Access::Trusted);
        assert_eq!(resolve("captured/x", &rules), Access::Private);
        assert_eq!(resolve("elsewhere", &rules), Access::Private);
    }

    /// The web app's resolver reads the same cases, so the two cannot drift.
    #[test]
    fn resolution_matches_the_shared_cases() {
        #[derive(Deserialize)]
        struct CaseRule {
            key: String,
            kind: String,
            access: String,
        }
        #[derive(Deserialize)]
        struct Case {
            name: String,
            rules: Vec<CaseRule>,
            path: Option<String>,
            expect: String,
        }
        #[derive(Deserialize)]
        struct Cases {
            cases: Vec<Case>,
        }

        let raw = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../fixtures/access-resolution-cases.json"
        ));
        let cases: Cases = serde_json::from_str(raw).expect("fixture parses");
        assert!(!cases.cases.is_empty());
        for case in cases.cases {
            let rules: Vec<Rule> = case
                .rules
                .into_iter()
                .map(|r| rule(&r.key, &r.access, &r.kind))
                .collect();
            // An unfiled note has no path to resolve: it is private.
            let got = case
                .path
                .as_deref()
                .map_or(Access::Private, |p| resolve(p, &rules));
            assert_eq!(got.as_str(), case.expect, "{}", case.name);
        }
    }

    /// The server's plain-text level is not enough on its own: the sealed
    /// rules must agree before an edit lands without review.
    #[test]
    fn an_edit_lands_directly_only_when_server_and_rules_agree() {
        let shared_work = [rule("work", "shared", "folder")];
        let trusted_inbox = [rule("inbox", "trusted", "folder")];
        assert!(!lands_directly("trusted", Some("work/plan"), &shared_work));
        assert!(lands_directly("trusted", Some("inbox/x"), &trusted_inbox));
        assert!(!lands_directly("shared", Some("inbox/x"), &trusted_inbox));
        assert!(!lands_directly("trusted", None, &trusted_inbox));
    }

    /// A bridge bound to one account refuses a session for another, so a
    /// stranger who approved it first cannot keep it.
    #[test]
    fn a_session_for_another_account_is_refused() {
        let pair = BridgeKeyPair::generate();
        let wrap = wrap_for(&pair, "acct_theirs", 1);
        let server = crate::api::fake::serve(vec![(
            "GET",
            "/bridge/session".into(),
            crate::api::fake::session_json("acct_theirs", 1, &wrap).to_string(),
        )]);
        let open = |bound| open_as(&server, &pair, bound, 0, Some(APPROVED));
        assert!(
            open(None).is_ok(),
            "an unbound bridge binds on its first open"
        );
        assert!(open(Some("acct_theirs")).is_ok());
        assert!(matches!(
            open(Some("acct_mine")),
            Err(VaultError::OtherAccount { .. })
        ));
    }

    /// Whether a new note lands without review is decided on the rules as
    /// they are now, not as they were cached: a folder the person has just
    /// taken off trusted must not take one more note unreviewed.
    #[test]
    fn a_new_note_is_judged_on_fresh_rules() {
        let pair = BridgeKeyPair::generate();
        let wrap = wrap_for(&pair, "acct_mine", 1);
        let server = crate::api::fake::serve(vec![
            (
                "GET",
                "/bridge/session".into(),
                crate::api::fake::session_json("acct_mine", 1, &wrap).to_string(),
            ),
            ("GET", "/bridge/rules".into(), "null".into()),
        ]);
        let mut vault = open_vault(&server, &pair);
        // Cached a moment ago, before the person took inbox off trusted.
        vault.rules = vec![rule("inbox", "trusted", "folder")];
        vault.rules_at = Some(Instant::now());
        assert_eq!(vault.level_at("inbox/y").unwrap(), Access::Private);
    }

    /// The sealed rules for bridges, trusting `inbox`, as the browser seals them
    /// at `version`.
    pub(crate) fn trusted_inbox_rules(version: u32) -> String {
        let rules = json!({ "v": 1, "rules": [
            { "folder_path": "inbox", "kind": "folder", "access": "trusted" }
        ] })
        .to_string();
        // Under the key `wrap_for` hands over.
        superstow_crypto::encrypt_envelope(
            rules.as_bytes(),
            &[7; 32],
            &ad_for_vault_doc("shared_rules", version),
        )
        .expect("seals")
    }

    /// A vault at key 1 whose server serves `sealed` as rules version `version`.
    fn vault_with_rules(pair: &BridgeKeyPair, sealed: &str, version: i64) -> Vault {
        let server = serve_at(
            pair,
            1,
            vec![(
                "GET",
                "/bridge/rules".into(),
                json!({ "payload": sealed, "version": version }).to_string(),
            )],
        );
        open_vault(&server, pair)
    }

    /// The rules for bridges open only under the version they were sealed for: an
    /// old copy cannot be served under a newer number.
    #[test]
    fn shared_rules_open_only_at_the_version_they_were_sealed_for() {
        let pair = BridgeKeyPair::generate();
        let sealed = trusted_inbox_rules(3);
        for (version, opens) in [(3, true), (4, false), (i64::from(u32::MAX) + 3, false)] {
            let mut vault = vault_with_rules(&pair, &sealed, version);
            assert_eq!(
                vault.level_at("inbox/y").is_ok(),
                opens,
                "version {version}"
            );
        }
    }

    /// An old copy under its own number opens, so the bridge keeps the highest it
    /// has read: below it, a folder the copy trusts is read as private.
    #[test]
    fn shared_rules_below_the_highest_read_trust_nothing() {
        let pair = BridgeKeyPair::generate();
        let sealed = trusted_inbox_rules(3);
        let mut fresh = vault_with_rules(&pair, &sealed, 3);
        assert_eq!(fresh.level_at("inbox/y").unwrap(), Access::Trusted);
        assert_eq!(fresh.rules_version(), 3, "the mark moves to what opened");

        let mut same = vault_with_rules(&pair, &sealed, 3).with_rules_floor(3);
        assert_eq!(same.level_at("inbox/y").unwrap(), Access::Trusted);

        let mut behind = vault_with_rules(&pair, &sealed, 3).with_rules_floor(4);
        assert_eq!(behind.level_at("inbox/y").unwrap(), Access::Private);
        assert_eq!(behind.rules_version(), 4, "an older copy moves nothing");
    }

    /// What the test browser and the test bridge share.
    pub(crate) const APPROVED: &str = "TESTSECRET000000";

    /// A wrap as the browser makes one.
    pub(crate) fn wrap_for(pair: &BridgeKeyPair, account: &str, version: u32) -> String {
        superstow_crypto::bridge_wrap::seal_shared_key(
            &pair.public,
            &[7; 32],
            account,
            version,
            APPROVED,
        )
        .expect("seals")
    }

    /// A session handing `pair` the wrap `wrap` at `version`.
    fn serve_wrap(wrap: &str, version: u32) -> String {
        crate::api::fake::serve(vec![(
            "GET",
            "/bridge/session".into(),
            crate::api::fake::session_json("acct_mine", version, wrap).to_string(),
        )])
    }

    /// Open `pair`'s vault on `server` with the bridge's token, as a run bound
    /// to `bound` that has opened shared key `highest` before, checking the
    /// wrap with `secret`.
    pub(crate) fn open_as(
        server: &str,
        pair: &BridgeKeyPair,
        bound: Option<&str>,
        highest: u32,
        secret: Option<&str>,
    ) -> Result<Vault, VaultError> {
        Vault::open(
            Client::new(server, Some("pair_1.secret".into())).expect("loopback"),
            pair,
            Bound {
                account: bound,
                gone: false,
                highest_key: highest,
            },
            secret,
        )
    }

    /// A new bridge's vault on `server`, approved with `APPROVED`, opened.
    pub(crate) fn open_vault(server: &str, pair: &BridgeKeyPair) -> Vault {
        open_as(server, pair, None, 0, Some(APPROVED)).expect("opens")
    }

    /// The server can seal anything to the bridge's public key. A bare key is
    /// what it would send, and the refusal says what to do.
    #[test]
    fn a_wrap_the_server_made_is_refused() {
        let pair = BridgeKeyPair::generate();
        let forged = superstow_crypto::bridge_wrap::seal_to(
            &pair.public,
            &[7; 32],
            &superstow_crypto::ad_for_bridge_wrap("acct_mine", 1),
        )
        .expect("seals");
        let refused = open_as(&serve_wrap(&forged, 1), &pair, None, 0, Some(APPROVED))
            .err()
            .expect("refused");
        assert!(matches!(refused, VaultError::UnverifiedKey));
        assert!(refused.to_string().contains("approve it"), "{refused}");
    }

    /// A key and a tag of the server's own making.
    #[test]
    fn a_wrap_with_a_bad_tag_is_refused() {
        let pair = BridgeKeyPair::generate();
        let forged = superstow_crypto::bridge_wrap::seal_to(
            &pair.public,
            &[7; 64],
            &superstow_crypto::ad_for_bridge_wrap("acct_mine", 1),
        )
        .expect("seals");
        assert!(matches!(
            open_as(&serve_wrap(&forged, 1), &pair, None, 0, Some(APPROVED)),
            Err(VaultError::UnverifiedKey)
        ));
    }

    /// A browser's wrap for this bridge, under some other approval.
    #[test]
    fn a_wrap_under_another_secret_is_refused() {
        let pair = BridgeKeyPair::generate();
        let wrap = wrap_for(&pair, "acct_mine", 1);
        assert!(matches!(
            open_as(
                &serve_wrap(&wrap, 1),
                &pair,
                None,
                0,
                Some("ZZZZZZZZZZZZZZZZ")
            ),
            Err(VaultError::UnverifiedKey)
        ));
    }

    /// A bridge approved before there were secrets refuses every wrap, a real
    /// one included.
    #[test]
    fn a_bridge_with_no_secret_refuses_every_wrap() {
        let pair = BridgeKeyPair::generate();
        let wrap = wrap_for(&pair, "acct_mine", 1);
        assert!(matches!(
            open_as(&serve_wrap(&wrap, 1), &pair, None, 0, None),
            Err(VaultError::UnverifiedKey)
        ));
    }

    /// The tag is checked with the bridge's own public key and the version and
    /// account the session names, so a real wrap cannot be replayed at another.
    #[test]
    fn a_real_wrap_served_as_another_version_does_not_open() {
        let pair = BridgeKeyPair::generate();
        let wrap = wrap_for(&pair, "acct_mine", 1);
        assert!(matches!(
            open_as(&serve_wrap(&wrap, 2), &pair, None, 0, Some(APPROVED)),
            Err(VaultError::KeyUnopenable)
        ));
    }

    /// The vectors the browser's suite checks too. `ts_sealed` is a wrap the web
    /// client's own code made, so this is the bridge accepting a browser's wrap.
    #[test]
    fn the_shared_vectors_open_here() {
        let raw = include_str!("../../../fixtures/bridge-wrap-auth-vectors.json");
        let v: Value = serde_json::from_str(raw).expect("parses");
        let text = |k: &str| v[k].as_str().expect(k).to_string();
        let bytes32 = |k: &str| -> [u8; 32] {
            (0..32)
                .map(|i| u8::from_str_radix(&text(k)[i * 2..i * 2 + 2], 16).expect("hex"))
                .collect::<Vec<u8>>()
                .try_into()
                .expect("32 bytes")
        };
        let pair = BridgeKeyPair::from_secret(Zeroizing::new(bytes32("bridge_secret_key_hex")));
        assert_eq!(pair.public, bytes32("bridge_public_key_hex"));
        let (account, secret) = (text("account_id"), text("approval_secret"));
        let version = v["key_version"].as_u64().expect("a number") as u32;
        for sealed in [text("rust_sealed"), text("ts_sealed")] {
            let key = open_shared_key(&pair, &sealed, &account, version, &secret).expect("opens");
            assert_eq!(*key, bytes32("shared_key_hex"));
            assert!(matches!(
                open_shared_key(&pair, &sealed, &account, version, "ZZZZZZZZZZZZZZZZ"),
                Err(BridgeWrapError::Unauthenticated)
            ));
        }
    }

    /// Nothing in the refusal repeats what the server sent.
    #[test]
    fn the_refusal_carries_nothing_of_the_wrap() {
        let pair = BridgeKeyPair::generate();
        let forged = superstow_crypto::bridge_wrap::seal_to(
            &pair.public,
            &[7; 32],
            &superstow_crypto::ad_for_bridge_wrap("acct_mine", 1),
        )
        .expect("seals");
        let text = open_as(&serve_wrap(&forged, 1), &pair, None, 0, Some(APPROVED))
            .err()
            .expect("refused")
            .to_string();
        assert!(!text.contains(&forged));
        assert!(!text.contains(APPROVED));
    }

    /// A fake server whose session hands `pair` shared key `version`, with
    /// `routes` besides.
    pub(crate) fn serve_at(
        pair: &BridgeKeyPair,
        version: u32,
        routes: Vec<(&'static str, String, String)>,
    ) -> String {
        let wrap = wrap_for(pair, "acct_mine", version);
        let mut all = vec![(
            "GET",
            "/bridge/session".into(),
            crate::api::fake::session_json("acct_mine", version, &wrap).to_string(),
        )];
        all.extend(routes);
        crate::api::fake::serve(all)
    }

    /// One note on a [`NoteServer`].
    struct FakeNote {
        id: String,
        /// `None` for an unfiled note.
        path: Option<String>,
        snapshot_id: String,
        body: String,
        /// Listed, but its head answers as a deleted note's does.
        gone: bool,
        /// Listed with no head, as a placeholder with no body is; its head
        /// answers as a deleted note's does, as the server's read does.
        headless: bool,
        /// The key version its head names.
        head_key: u32,
        /// Its head will not open: sealed under some other key.
        corrupt: bool,
    }

    /// A server holding `n` shared notes at `notes/n0000`.., with bodies "body
    /// text i", sealed as the browser seals them under shared key 1. It counts
    /// what it is asked, and once `budget` requests have been made it answers
    /// every request as the per-bridge limiter does, waiting 17 seconds.
    pub(crate) struct NoteServer {
        pub(crate) url: String,
        seen: std::sync::Arc<std::sync::Mutex<Vec<String>>>,
        notes: std::sync::Arc<std::sync::Mutex<Vec<FakeNote>>>,
        /// Answer the batch read as a server from before it did: 405, since
        /// the per-note read's GET route matches the path.
        no_batch: std::sync::Arc<std::sync::atomic::AtomicBool>,
        /// The sealed rules it serves, if any.
        rules: std::sync::Arc<std::sync::Mutex<Value>>,
        pub(crate) pair: BridgeKeyPair,
    }

    impl NoteServer {
        pub(crate) fn new(n: usize, budget: usize) -> Self {
            Self::with(n, budget, usize::MAX)
        }

        /// As `new`, answering at most `per_response` heads to a batch, as a
        /// server whose response budget filled would.
        pub(crate) fn with(n: usize, budget: usize, per_response: usize) -> Self {
            let pair = BridgeKeyPair::generate();
            let notes: Vec<FakeNote> = (0..n)
                .map(|i| FakeNote {
                    id: format!("n{i:04}"),
                    path: Some(format!("notes/n{i:04}")),
                    snapshot_id: format!("s{i:04}"),
                    body: format!("body text {i}"),
                    gone: false,
                    headless: false,
                    head_key: 1,
                    corrupt: false,
                })
                .collect();
            let notes = std::sync::Arc::new(std::sync::Mutex::new(notes));
            let held = std::sync::Arc::clone(&notes);
            let no_batch = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let batch_gone = std::sync::Arc::clone(&no_batch);
            let rules = std::sync::Arc::new(std::sync::Mutex::new(Value::Null));
            let rules_served = std::sync::Arc::clone(&rules);
            let session =
                crate::api::fake::session_json("acct_mine", 1, &wrap_for(&pair, "acct_mine", 1))
                    .to_string();
            let asked = std::sync::atomic::AtomicUsize::new(0);
            let (url, seen) = crate::api::fake::serve_headed(move |method, path, whole| {
                if asked.fetch_add(1, std::sync::atomic::Ordering::SeqCst) >= budget {
                    return (
                        "429 Too Many Requests",
                        "Retry-After: 17\r\n".into(),
                        json!({ "code": "rate_limited",
                                "message": "too many requests from this bridge",
                                "details": { "retry_after_secs": 17 } })
                        .to_string(),
                    );
                }
                let notes = held.lock().expect("not poisoned");
                let head = |n: &FakeNote| {
                    let key = if n.corrupt { [8; 32] } else { [7; 32] };
                    json!({ "note_id": n.id, "snapshot_id": n.snapshot_id, "seal_key": n.head_key,
                            "ciphertext": encrypt_envelope(n.body.as_bytes(), &key,
                                &ad_for_snapshot(&n.id, &n.snapshot_id)).expect("seals") })
                };
                let readable = |n: &&FakeNote| !n.gone && !n.headless;
                let ok = |v: Value| ("200 OK", String::new(), v.to_string());
                match (method, path) {
                    ("GET", "/api/v1/bridge/session") => ("200 OK", String::new(), session.clone()),
                    ("GET", "/api/v1/bridge/rules") => {
                        ok(rules_served.lock().expect("not poisoned").clone())
                    }
                    ("GET", "/api/v1/bridge/notes") => ok(Value::Array(
                        notes
                            .iter()
                            .map(|n| {
                                let meta = json!({ "v": 1, "path": n.path, "frontmatter": {},
                                                   "structure": null });
                                json!({ "note_id": n.id, "access": "shared", "seal_key": 1,
                                        "head_snapshot_id":
                                            (!n.headless).then_some(&n.snapshot_id),
                                        "meta": encrypt_envelope(
                                            &serde_json::to_vec(&meta).expect("serialises"),
                                            &[7; 32], &ad_for_note_meta(&n.id)).expect("seals") })
                            })
                            .collect(),
                    )),
                    ("POST", "/api/v1/bridge/notes/heads")
                        if batch_gone.load(std::sync::atomic::Ordering::SeqCst) =>
                    {
                        ("405 Method Not Allowed", String::new(), String::new())
                    }
                    ("POST", "/api/v1/bridge/notes/heads") => {
                        let body: Value =
                            serde_json::from_str(&whole[whole.find('{').unwrap_or(0)..])
                                .unwrap_or(Value::Null);
                        let wanted: Vec<&str> = body["note_ids"]
                            .as_array()
                            .map(|a| a.iter().filter_map(Value::as_str).collect())
                            .unwrap_or_default();
                        if wanted.len() > 100 {
                            return ("400 Bad Request", String::new(), "{}".into());
                        }
                        let (now, rest) = wanted.split_at(wanted.len().min(per_response));
                        let heads: Vec<Value> = now
                            .iter()
                            .filter_map(|id| notes.iter().filter(readable).find(|n| n.id == *id))
                            .map(head)
                            .collect();
                        ok(json!({ "heads": heads, "remaining": rest }))
                    }
                    ("GET", p) => match p
                        .strip_prefix("/api/v1/bridge/notes/")
                        .and_then(|id| notes.iter().filter(readable).find(|n| n.id == id))
                    {
                        Some(n) => ok(head(n)),
                        None => ("404 Not Found", String::new(), "{}".into()),
                    },
                    ("POST", "/api/v1/bridge/proposals") => ok(json!({ "status": "pending" })),
                    _ => ("404 Not Found", String::new(), "{}".into()),
                }
            });
            Self {
                url,
                seen,
                notes,
                no_batch,
                rules,
                pair,
            }
        }

        /// Serve folder rules `(path, level)`, sealed as the browser seals them.
        pub(crate) fn share(&self, folders: &[(&str, &str)]) {
            let rules: Vec<Value> = folders
                .iter()
                .map(|(path, access)| {
                    json!({ "folder_path": path, "kind": "folder", "access": access })
                })
                .collect();
            self.serve_rules(&json!({ "v": 1, "rules": rules }), 1);
        }

        /// Serve `doc` as the rules for bridges at `version`, sealed as the
        /// browser seals them.
        pub(crate) fn serve_rules(&self, doc: &Value, version: u32) {
            let payload = encrypt_envelope(
                doc.to_string().as_bytes(),
                &[7; 32],
                &ad_for_vault_doc("shared_rules", version),
            )
            .expect("seals");
            *self.rules.lock().expect("not poisoned") =
                json!({ "payload": payload, "version": version });
        }

        /// From now on, answer as a server older than the batch read.
        pub(crate) fn drop_batch_route(&self) {
            self.no_batch
                .store(true, std::sync::atomic::Ordering::SeqCst);
        }

        /// A bridge's vault on this server, opened.
        pub(crate) fn open(&self) -> Vault {
            open_vault(&self.url, &self.pair)
        }

        /// How many requests it has been asked.
        pub(crate) fn asked(&self) -> usize {
            self.seen.lock().expect("not poisoned").len()
        }

        /// The request lines asked since `from` requests, method and path.
        pub(crate) fn lines_since(&self, from: usize) -> Vec<String> {
            self.seen.lock().expect("not poisoned")[from..]
                .iter()
                .map(|r| r.split_whitespace().take(2).collect::<Vec<_>>().join(" "))
                .collect()
        }

        /// The last request it was asked, whole.
        pub(crate) fn last_request(&self) -> String {
            self.seen
                .lock()
                .expect("not poisoned")
                .last()
                .cloned()
                .unwrap_or_default()
        }

        /// Note `i` gets a new head with `text`, as an edit in the browser makes.
        pub(crate) fn edit(&self, i: usize, text: &str) {
            let mut notes = self.notes.lock().expect("not poisoned");
            notes[i].snapshot_id = format!("{}x", notes[i].snapshot_id);
            notes[i].body = text.to_string();
        }

        /// A new note at `path` (`None` for unfiled), listed from now on.
        pub(crate) fn add(&self, id: &str, path: Option<&str>) {
            self.notes.lock().expect("not poisoned").push(FakeNote {
                id: id.to_string(),
                path: path.map(str::to_string),
                snapshot_id: format!("s-{id}"),
                body: format!("body text {id}"),
                gone: false,
                headless: false,
                head_key: 1,
                corrupt: false,
            });
        }

        /// Note `i` stays listed, but reads as a deleted note does.
        pub(crate) fn delete(&self, i: usize) {
            self.notes.lock().expect("not poisoned")[i].gone = true;
        }

        /// Note `i` is listed with no head, as a placeholder with no body is.
        pub(crate) fn empty(&self, i: usize) {
            self.notes.lock().expect("not poisoned")[i].headless = true;
        }

        /// Note `i`'s head will not open with the shared key.
        pub(crate) fn corrupt(&self, i: usize) {
            self.notes.lock().expect("not poisoned")[i].corrupt = true;
        }

        /// Note `i`'s head names key version `key`.
        pub(crate) fn head_key(&self, i: usize, key: u32) {
            self.notes.lock().expect("not poisoned")[i].head_key = key;
        }
    }

    /// A body read at the head the listing names is not asked for again while
    /// the listing is fresh.
    #[test]
    fn a_body_at_the_listed_head_is_not_fetched_again() {
        let server = NoteServer::new(3, usize::MAX);
        let mut vault = server.open();
        vault.notes().expect("lists");
        let from = server.asked();
        assert_eq!(vault.body("n0001").expect("reads").text, "body text 1");
        assert_eq!(server.lines_since(from), ["GET /api/v1/bridge/notes/n0001"]);
        let from = server.asked();
        let again = vault.body("n0001").expect("reads");
        assert_eq!(
            (again.snapshot_id.as_str(), again.text.as_str()),
            ("s0001", "body text 1")
        );
        assert!(server.lines_since(from).is_empty());
    }

    /// Once the listing names a newer head, the cached body is not used.
    #[test]
    fn a_body_whose_head_moved_is_fetched_again() {
        let server = NoteServer::new(3, usize::MAX);
        let mut vault = server.open();
        vault.notes().expect("lists");
        vault.body("n0001").expect("reads");
        server.edit(1, "edited in the browser");
        vault.listed_at = None;
        vault.notes().expect("lists");
        let body = vault.body("n0001").expect("reads");
        assert_eq!(
            (body.snapshot_id.as_str(), body.text.as_str()),
            ("s0001x", "edited in the browser")
        );
    }

    /// With the listing past its time, its head is not trusted: the body is
    /// asked for, as it was before the listing named heads.
    #[test]
    fn a_stale_listing_does_not_vouch_for_a_cached_body() {
        let server = NoteServer::new(3, usize::MAX);
        let mut vault = server.open();
        vault.notes().expect("lists");
        vault.body("n0001").expect("reads");
        vault.listed_at = Instant::now().checked_sub(LIST_TTL * 2);
        let from = server.asked();
        vault.body("n0001").expect("reads");
        assert_eq!(server.lines_since(from), ["GET /api/v1/bridge/notes/n0001"]);
    }

    /// Ids a full response did not get to are asked for again until every
    /// note is read.
    #[test]
    fn heads_a_response_did_not_reach_are_asked_for_again() {
        let server = NoteServer::with(100, usize::MAX, 30);
        let mut vault = server.open();
        vault.notes().expect("lists");
        let ids: Vec<String> = (0..100).map(|i| format!("n{i:04}")).collect();
        let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
        let from = server.asked();
        let bodies = vault.bodies(&ids).expect("reads");
        assert_eq!(bodies.texts.len(), 100);
        assert_eq!(bodies.texts["n0099"], "body text 99");
        assert_eq!(server.lines_since(from).len(), 4, "30, 30, 30 and 10");
    }

    /// A server that answers a batch with nothing and names every id as not
    /// reached is refused, not asked again forever.
    #[test]
    fn a_batch_that_makes_no_progress_is_refused() {
        let server = NoteServer::with(5, usize::MAX, 0);
        let mut vault = server.open();
        vault.notes().expect("lists");
        let refused = vault.bodies(&["n0001", "n0002"]);
        assert!(
            matches!(refused, Err(VaultError::Api(ApiError::BadResponse))),
            "{:?}",
            refused.err()
        );
    }

    /// A head under a newer key than this session's means the key moved on:
    /// that is still the reopen signal, not a note to pass over.
    #[test]
    fn a_head_under_a_newer_key_still_reads_as_a_rotation() {
        let server = NoteServer::new(3, usize::MAX);
        server.head_key(1, 2);
        let mut vault = server.open();
        vault.notes().expect("lists");
        assert!(matches!(
            vault.bodies(&["n0000", "n0001"]),
            Err(VaultError::KeyUnopenable)
        ));
    }

    /// A note listed with no head has no body to read, as the per-note read
    /// answers: it is not asked for.
    #[test]
    fn a_note_listed_without_a_head_is_not_asked_for() {
        let server = NoteServer::new(3, usize::MAX);
        server.empty(1);
        let mut vault = server.open();
        vault.notes().expect("lists");
        let read = vault.bodies(&["n0000", "n0001", "n0002"]).expect("reads");
        assert!(!server.last_request().contains("n0001"));
        let mut got: Vec<&str> = read.texts.keys().map(String::as_str).collect();
        got.sort_unstable();
        assert_eq!((got, read.unreadable.len()), (vec!["n0000", "n0002"], 0));
        // The per-note read of it answers as for a deleted note.
        assert!(matches!(
            vault.body("n0001"),
            Err(VaultError::NoSuchNote(_))
        ));
    }

    /// A note gone since the listing is left out; the rest are read.
    #[test]
    fn a_note_gone_since_the_listing_is_left_out_of_a_batch() {
        let server = NoteServer::new(3, usize::MAX);
        server.delete(1);
        let mut vault = server.open();
        vault.notes().expect("lists");
        let bodies = vault.bodies(&["n0000", "n0001", "n0002"]).expect("reads");
        let mut got: Vec<&str> = bodies.texts.keys().map(String::as_str).collect();
        got.sort_unstable();
        assert_eq!(got, ["n0000", "n0002"]);
    }

    /// A rotation the server hides from this bridge: it holds version 1, and the
    /// server goes on showing it version 1 and its real wrap. The bridge cannot tell,
    /// so it opens, and it goes on sealing where a disconnected bridge can read. The
    /// browser refuses what it then files, which is where this is caught.
    #[test]
    fn a_rotation_the_bridge_was_not_told_of_goes_unnoticed_here() {
        let pair = BridgeKeyPair::generate();
        let server = serve_at(&pair, 1, vec![]);
        let vault =
            open_as(&server, &pair, None, 1, Some(APPROVED)).expect("the same version opens");
        assert_eq!(vault.key_version(), 1);
    }

    /// After a rotation the server can keep handing out the old wrap. A
    /// bridge that has opened a newer key refuses it, rather than seal new
    /// proposals where a disconnected bridge could read them.
    #[test]
    fn a_session_below_the_highest_key_used_is_refused() {
        let pair = BridgeKeyPair::generate();
        let server = serve_at(&pair, 1, vec![]);
        let open = |highest| open_as(&server, &pair, None, highest, Some(APPROVED));
        assert!(matches!(open(2), Err(VaultError::OlderKey)));
        assert_eq!(open(1).expect("the same key opens").key_version(), 1);
        assert!(open(0).is_ok(), "a bridge that has opened nothing yet");
    }

    /// A listed note sealed under a newer key than this session's means the
    /// key moved on: nothing is proposed under the old one.
    #[test]
    fn a_proposal_is_refused_while_a_row_names_a_newer_key() {
        let pair = BridgeKeyPair::generate();
        let server = serve_at(
            &pair,
            1,
            vec![
                (
                    "GET",
                    "/bridge/notes".into(),
                    json!([{ "note_id": "n_1", "meta": null, "access": "shared",
                             "seal_key": 2 }])
                    .to_string(),
                ),
                ("GET", "/bridge/rules".into(), "null".into()),
                ("POST", "/bridge/proposals".into(), "{}".into()),
            ],
        );
        let mut vault = open_vault(&server, &pair);
        let sent = vault.propose_note(
            "inbox/x",
            "agent text",
            Map::new(),
            None,
            &Provenance::default(),
        );
        assert!(matches!(sent, Err(VaultError::OlderKey)), "{sent:?}");
    }

    /// The browser's `decodeMeta` reads the same records, so an agent is never
    /// listed a note the person cannot see.
    #[test]
    fn a_note_the_browser_would_not_read_is_not_listed() {
        let pair = BridgeKeyPair::generate();
        let row = |id: &str, meta: Value| {
            let sealed = encrypt_envelope(
                &serde_json::to_vec(&meta).expect("serialises"),
                &[7; 32],
                &ad_for_note_meta(id),
            )
            .expect("seals");
            json!({ "note_id": id, "meta": sealed, "access": "shared", "seal_key": 1 })
        };
        let rows = json!([
            row(
                "n_ok",
                json!({ "v": 1, "path": "a", "frontmatter": {}, "structure": null })
            ),
            row(
                "n_shape",
                json!({ "v": 1, "path": null, "frontmatter": { "t": 1 },
                                   "structure": { "headings": [] } })
            ),
            // An outline of the note's sections, as earlier browser versions
            // sealed on every save: read past, never required to be null.
            row(
                "n_outline",
                json!({ "v": 1, "path": "h", "frontmatter": {},
                        "structure": { "sections": [{ "id": "s1", "heading": "Plan",
                            "paragraphs": [{ "id": "p1", "content_hash": "text" }] }] } })
            ),
            // The browser marks an imported note inside its sealed metadata; an
            // extra field is read past, not refused.
            row(
                "n_imported",
                json!({ "v": 1, "path": "g", "frontmatter": {}, "structure": null,
                        "imported": true })
            ),
            row(
                "n_no_frontmatter",
                json!({ "v": 1, "path": "b", "structure": null })
            ),
            row(
                "n_no_structure",
                json!({ "v": 1, "path": "c", "frontmatter": {} })
            ),
            row(
                "n_no_path",
                json!({ "v": 1, "frontmatter": {}, "structure": null })
            ),
            row(
                "n_bad_frontmatter",
                json!({ "v": 1, "path": "d", "frontmatter": [],
                                              "structure": null })
            ),
            row(
                "n_bad_structure",
                json!({ "v": 1, "path": "e", "frontmatter": {},
                                            "structure": "x" })
            ),
            row(
                "n_old",
                json!({ "v": 2, "path": "f", "frontmatter": {}, "structure": null })
            ),
        ]);
        let server = serve_at(
            &pair,
            1,
            vec![("GET", "/bridge/notes".into(), rows.to_string())],
        );
        let mut vault = open_vault(&server, &pair);
        let mut listed: Vec<String> = vault
            .notes()
            .expect("lists")
            .iter()
            .map(|n| n.note_id.clone())
            .collect();
        listed.sort();
        assert_eq!(listed, ["n_imported", "n_ok", "n_outline", "n_shape"]);
    }

    /// A name with link syntax could never be linked to: refused before
    /// anything is listed or sent, with the reason the browser gives.
    #[test]
    fn a_proposed_name_with_link_syntax_is_refused() {
        let pair = BridgeKeyPair::generate();
        let server = serve_at(&pair, 1, vec![]);
        let mut vault = open_vault(&server, &pair);
        for bad in ["inbox/a#b", "inbox/[x]", "a|b", "a^b"] {
            let sent = vault.propose_note(bad, "text", Map::new(), None, &Provenance::default());
            match sent {
                Err(VaultError::Invalid(why)) => assert_eq!(
                    why, "A name can't contain [ ] # | or ^. They're used for links between notes.",
                    "{bad}"
                ),
                other => panic!("{bad}: {other:?}"),
            }
        }
        // Only the name: a folder holding one is the browser's to judge.
        assert!(check_name("a#b/c").is_ok());
    }

    /// A path a shared note already has, compared ignoring case as links
    /// match it, is refused: two notes there would make a link to it reach
    /// only one. Only the notes this bridge can see are checked; the browser
    /// mends a clash with a private one when the vault next opens.
    #[test]
    fn a_proposed_path_a_shared_note_has_is_refused_whatever_its_case() {
        let pair = BridgeKeyPair::generate();
        let sealed = encrypt_envelope(
            &serde_json::to_vec(
                &json!({ "v": 1, "path": "inbox/Idea", "frontmatter": {}, "structure": null }),
            )
            .expect("serialises"),
            &[7; 32],
            &ad_for_note_meta("n_1"),
        )
        .expect("seals");
        let rows = json!([{ "note_id": "n_1", "meta": sealed, "access": "shared", "seal_key": 1 }]);
        let server = serve_at(
            &pair,
            1,
            vec![("GET", "/bridge/notes".into(), rows.to_string())],
        );
        let mut vault = open_vault(&server, &pair);
        let sent = vault.propose_note(
            "inbox/idea",
            "agent text",
            Map::new(),
            None,
            &Provenance::default(),
        );
        match sent {
            Err(VaultError::Invalid(why)) => assert!(
                why.starts_with("A note named \"idea\" is already there."),
                "{why}"
            ),
            other => panic!("{other:?}"),
        }
    }

    /// The web app's path check reads the same cases, so the two cannot drift.
    #[test]
    fn paths_match_the_shared_cases() {
        #[derive(Deserialize)]
        struct Case {
            name: String,
            path: String,
            times: Option<usize>,
            ok: bool,
        }
        #[derive(Deserialize)]
        struct Cases {
            cases: Vec<Case>,
        }

        let raw = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../fixtures/path-cases.json"
        ));
        let cases: Cases = serde_json::from_str(raw).expect("fixture parses");
        assert!(!cases.cases.is_empty());
        for case in cases.cases {
            let path = case.path.repeat(case.times.unwrap_or(1));
            assert_eq!(check_path(&path).is_ok(), case.ok, "{}", case.name);
        }
    }

    /// The rules for bridges: folder rules `(path, level)`, and the root
    /// proposals setting when given.
    fn rules_doc(folders: &[(&str, &str)], root: Option<&str>) -> Value {
        let rules: Vec<Value> = folders
            .iter()
            .map(
                |(path, access)| json!({ "folder_path": path, "kind": "folder", "access": access }),
            )
            .collect();
        let mut doc = json!({ "v": 1, "rules": rules });
        if let Some(root) = root {
            doc["root_proposals"] = json!(root);
        }
        doc
    }

    /// Whether `sent` is the one refusal every refused place gets.
    fn is_refused(sent: &Result<Value, VaultError>) -> bool {
        matches!(sent, Err(VaultError::Invalid(why)) if why == PROPOSAL_REFUSED)
    }

    fn proposals_sent(server: &NoteServer, from: usize) -> usize {
        server
            .lines_since(from)
            .iter()
            .filter(|l| *l == "POST /api/v1/bridge/proposals")
            .count()
    }

    /// A private folder inside a shared one is a rule this bridge can see: a
    /// new note there is refused at once, with the one refusal, and nothing
    /// is sent.
    #[test]
    fn a_proposal_under_a_private_rule_it_can_see_is_refused() {
        let server = NoteServer::new(0, usize::MAX);
        server.serve_rules(
            &rules_doc(&[("work", "shared"), ("work/hr", "private")], None),
            1,
        );
        let mut vault = server.open();
        let from = server.asked();
        let sent = vault.propose_note("work/hr/x", "t", Map::new(), None, &Provenance::default());
        assert!(is_refused(&sent), "{sent:?}");
        assert_eq!(proposals_sent(&server, from), 0);
        assert!(!PROPOSAL_REFUSED.contains("private"));
    }

    /// Under Block, a place no rule covers is refused: the root and a folder
    /// with no level alike. A shared folder still takes proposals.
    #[test]
    fn under_block_a_place_with_no_covering_rule_is_refused() {
        let server = NoteServer::new(0, usize::MAX);
        server.serve_rules(&rules_doc(&[("work", "shared")], Some("block")), 1);
        let mut vault = server.open();
        let from = server.asked();
        for place in ["idea", "elsewhere/idea"] {
            let sent = vault.propose_note(place, "t", Map::new(), None, &Provenance::default());
            assert!(is_refused(&sent), "{place}: {sent:?}");
        }
        assert_eq!(proposals_sent(&server, from), 0);
        let sent = vault.propose_note("work/idea", "t", Map::new(), None, &Provenance::default());
        let res = sent.expect("queued");
        assert_eq!(res["outside_shared"], Value::Null, "{res}");
        assert_eq!(proposals_sent(&server, from), 1);
    }

    /// Under Allow, the default when the setting is missing, a place no rule
    /// covers queues, and the answer says so for the agent to be told.
    #[test]
    fn under_allow_a_place_with_no_covering_rule_queues_and_says_so() {
        for root in [None, Some("allow")] {
            let server = NoteServer::new(0, usize::MAX);
            server.serve_rules(&rules_doc(&[("work", "shared")], root), 1);
            let mut vault = server.open();
            let res = vault
                .propose_note("idea", "t", Map::new(), None, &Provenance::default())
                .expect("queued");
            assert_eq!(res["outside_shared"], true, "{root:?}: {res}");
            let res = vault
                .propose_note("work/idea", "t", Map::new(), None, &Provenance::default())
                .expect("queued");
            assert_eq!(res["outside_shared"], Value::Null, "{root:?}: {res}");
        }
    }

    /// An older copy of the rules served again says nothing this bridge can
    /// go on: everything waits for review, and nothing is refused or called
    /// private, since a shared folder may be among what it left out.
    #[test]
    fn rules_below_the_floor_refuse_nothing() {
        let server = NoteServer::new(0, usize::MAX);
        server.serve_rules(&rules_doc(&[("work", "shared")], Some("block")), 1);
        let mut vault = server.open().with_rules_floor(2);
        let res = vault
            .propose_note("work/idea", "t", Map::new(), None, &Provenance::default())
            .expect("queued");
        assert_eq!(res["outside_shared"], Value::Null, "{res}");
        let res = vault
            .propose_note("idea", "t", Map::new(), None, &Provenance::default())
            .expect("queued");
        assert_eq!(res["outside_shared"], Value::Null, "{res}");
    }

    /// The setting is read fresh for each new note, as the level is: a
    /// cached Allow does not outlive the person choosing Block.
    #[test]
    fn root_proposals_are_read_fresh() {
        let server = NoteServer::new(0, usize::MAX);
        server.serve_rules(&rules_doc(&[("work", "shared")], None), 1);
        let mut vault = server.open();
        vault
            .propose_note("idea", "t", Map::new(), None, &Provenance::default())
            .expect("queued");
        server.serve_rules(&rules_doc(&[("work", "shared")], Some("block")), 2);
        let sent = vault.propose_note("idea2", "t", Map::new(), None, &Provenance::default());
        assert!(is_refused(&sent), "{sent:?}");
    }
}
