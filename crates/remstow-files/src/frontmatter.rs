//! YAML frontmatter that survives a round trip unchanged.
//!
//! This is deliberately not a YAML library. A serde-backed parser reads a
//! document into a map and writes it back out normalised: key order lost,
//! quoting restyled, comments gone, block lists turned into flow lists. For a
//! vault of files the user owns and opens in other editors, that is not a
//! detail -- it is remstow rewriting notes it was only asked to read.
//!
//! So the model is line-oriented. Every line of the original block is kept
//! verbatim, and only the lines belonging to a key that actually changed are
//! re-rendered. A note remstow never edits comes back byte-identical, and a
//! note where one field changed differs only in that field's lines.
//!
//! What is understood: `key: scalar` and `key:` followed by an indented `- `
//! list, which is the shape frontmatter is written in. Anything else -- nested
//! maps, multi-line scalars, comments, blank lines -- is preserved exactly but
//! is not offered to the index. Preserving something is a stronger promise than
//! understanding it, and the two are separable.

use serde_json::{Map, Number, Value};

/// One frontmatter key, or a run of lines that isn't one.
#[derive(Debug, Clone, PartialEq)]
enum Entry {
    /// `key: value` on a single line.
    Scalar {
        key: String,
        value: Value,
        lines: Vec<String>,
    },
    /// A list, written either as `key:` plus indented `- item` lines or as a
    /// single-line flow sequence `key: [a, b]`. `flow` records which, so a key
    /// that is rewritten comes back in the style the file already used.
    List {
        key: String,
        values: Vec<Value>,
        flow: bool,
        lines: Vec<String>,
    },
    /// Comments, blank lines, nested maps, block scalars. Kept, not parsed.
    /// A `key` is recorded where one is visible so that setting the same key
    /// replaces the block rather than appending a duplicate.
    Raw {
        key: Option<String>,
        lines: Vec<String>,
    },
}

impl Entry {
    fn key(&self) -> Option<&str> {
        match self {
            Entry::Scalar { key, .. } | Entry::List { key, .. } => Some(key),
            Entry::Raw { key, .. } => key.as_deref(),
        }
    }

    fn lines(&self) -> &[String] {
        match self {
            Entry::Scalar { lines, .. } | Entry::List { lines, .. } | Entry::Raw { lines, .. } => {
                lines
            }
        }
    }
}

/// An ordered, loss-preserving frontmatter block.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Frontmatter {
    entries: Vec<Entry>,
    /// True when the source had a `---` block at all, even an empty one. A file
    /// with no frontmatter must not grow one just by being read and written.
    present: bool,
}

impl Frontmatter {
    /// The frontmatter a brand new note starts with: its `type`, then whatever
    /// the creator supplied.
    ///
    /// One definition for every door a note comes in by -- the app's own
    /// create, a reviewed agent proposal, and an auto-accepted one. They used
    /// to disagree: auto-accept wrote no frontmatter at all, so an agent's
    /// `date` or `status` vanished in exactly the folders the user had marked
    /// "don't make me review this", and the file carried no `type:` for the
    /// next rescan to read back.
    ///
    /// `type` comes from the argument, never from `supplied`. The caller has
    /// already resolved it, and letting a stray key override it is how the
    /// file's `type:` and the indexed type drift apart.
    pub fn for_new_note(note_type: &str, supplied: Option<&Value>) -> Self {
        let mut fm = Self::default();
        fm.set("type", Value::String(note_type.to_string()));
        if let Some(Value::Object(map)) = supplied {
            for (key, value) in map {
                if key == "type" {
                    continue;
                }
                fm.set(key, value.clone());
            }
        }
        fm
    }

    /// Parse the lines between the opening and closing `---` markers.
    fn parse_lines(lines: &[&str]) -> Vec<Entry> {
        let mut entries: Vec<Entry> = Vec::new();
        let mut i = 0;
        while i < lines.len() {
            let line = lines[i];
            if let Some((key, rest)) = split_key(line) {
                if !rest.trim().is_empty() {
                    // `key: [a, b]` is a list, not a string that happens to
                    // start with a bracket. Imported vaults write tags this
                    // way, and reading it as a scalar kept the brackets inside
                    // the value -- which failed "tags must be a list", and split
                    // on commas into `["[a", "b]"]` once the rail round-tripped
                    // it through a text input.
                    if let Some(values) = parse_flow_sequence(rest) {
                        entries.push(Entry::List {
                            key,
                            values,
                            flow: true,
                            lines: vec![line.to_string()],
                        });
                        i += 1;
                        continue;
                    }
                    entries.push(Entry::Scalar {
                        key,
                        value: parse_scalar(rest),
                        lines: vec![line.to_string()],
                    });
                    i += 1;
                    continue;
                }
                // A bare `key:`. What follows decides whether it is a list, a
                // nested block, or an empty value.
                let mut block: Vec<String> = vec![line.to_string()];
                let mut j = i + 1;
                let mut items: Vec<Value> = Vec::new();
                let mut all_list_items = false;
                while j < lines.len() && is_indented(lines[j]) {
                    let trimmed = lines[j].trim_start();
                    if let Some(item) = trimmed.strip_prefix("- ") {
                        all_list_items = true;
                        items.push(parse_scalar(item));
                    } else if !trimmed.is_empty() {
                        // An indented line that is not a list item: a nested
                        // map or a block scalar. Keep the whole run verbatim.
                        all_list_items = false;
                        block.push(lines[j].to_string());
                        j += 1;
                        while j < lines.len() && is_indented(lines[j]) {
                            block.push(lines[j].to_string());
                            j += 1;
                        }
                        break;
                    }
                    block.push(lines[j].to_string());
                    j += 1;
                }
                if all_list_items {
                    entries.push(Entry::List {
                        key,
                        values: items,
                        flow: false,
                        lines: block,
                    });
                } else if block.len() == 1 {
                    entries.push(Entry::Scalar {
                        key,
                        value: Value::Null,
                        lines: block,
                    });
                } else {
                    entries.push(Entry::Raw {
                        key: Some(key),
                        lines: block,
                    });
                }
                i = j;
                continue;
            }
            entries.push(Entry::Raw {
                key: None,
                lines: vec![line.to_string()],
            });
            i += 1;
        }
        entries
    }

    /// The keys this block understands, as JSON. Preserved-but-unparsed blocks
    /// are absent: they are on disk, they are simply not modelled.
    pub fn to_json(&self) -> Map<String, Value> {
        let mut out = Map::new();
        for entry in &self.entries {
            match entry {
                Entry::Scalar { key, value, .. } => {
                    out.insert(key.clone(), value.clone());
                }
                Entry::List { key, values, .. } => {
                    out.insert(key.clone(), Value::Array(values.clone()));
                }
                Entry::Raw { .. } => {}
            }
        }
        out
    }

    pub fn get(&self, key: &str) -> Option<Value> {
        self.entries
            .iter()
            .find(|e| e.key() == Some(key))
            .and_then(|e| match e {
                Entry::Scalar { value, .. } => Some(value.clone()),
                Entry::List { values, .. } => Some(Value::Array(values.clone())),
                Entry::Raw { .. } => None,
            })
    }

    /// Set a key, in place when it already exists so ordering is untouched.
    ///
    /// A list that was written as a flow sequence is rewritten as one. Changing
    /// one tag must not also restyle the line.
    pub fn set(&mut self, key: &str, value: Value) {
        let at = self.entries.iter().position(|e| e.key() == Some(key));
        let flow = at.is_some_and(|i| matches!(self.entries[i], Entry::List { flow: true, .. }));
        let entry = render_entry_styled(key, &value, flow);
        match at {
            Some(i) => self.entries[i] = entry,
            None => self.entries.push(entry),
        }
        self.present = true;
    }

    pub fn remove(&mut self, key: &str) {
        self.entries.retain(|e| e.key() != Some(key));
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Replace the modelled keys with `next`, leaving everything the model does
    /// not understand exactly where it was. Keys absent from `next` are
    /// removed; keys present are set; unparsed blocks are never touched.
    pub fn apply_json(&mut self, next: &Map<String, Value>) {
        let current: Vec<String> = self
            .entries
            .iter()
            .filter_map(|e| match e {
                Entry::Scalar { key, .. } | Entry::List { key, .. } => Some(key.clone()),
                Entry::Raw { .. } => None,
            })
            .collect();
        for key in current {
            if !next.contains_key(&key) {
                self.remove(&key);
            }
        }
        for (key, value) in next {
            if self.get(key).as_ref() != Some(value) {
                self.set(key, value.clone());
            }
        }
    }

    /// Render the block, `---` markers included. Empty and never-present blocks
    /// render as nothing at all.
    pub fn render(&self) -> String {
        if self.entries.is_empty() && !self.present {
            return String::new();
        }
        let mut out = String::from("---\n");
        for entry in &self.entries {
            for line in entry.lines() {
                out.push_str(line);
                out.push('\n');
            }
        }
        out.push_str("---\n");
        out
    }
}

/// Split `key: rest`, rejecting indented lines and anything without a colon.
fn split_key(line: &str) -> Option<(String, &str)> {
    if line.starts_with(' ') || line.starts_with('\t') || line.starts_with('#') {
        return None;
    }
    let colon = line.find(':')?;
    let key = &line[..colon];
    if key.is_empty()
        || !key
            .chars()
            .all(|c| c.is_alphanumeric() || "_-. ".contains(c))
    {
        return None;
    }
    Some((key.to_string(), &line[colon + 1..]))
}

fn is_indented(line: &str) -> bool {
    line.starts_with(' ') || line.starts_with('\t') || line.trim().is_empty()
}

/// Parse a YAML flow sequence -- `[a, b, c]` -- into its items.
///
/// Returns `None` for anything that is not unambiguously a flat flow sequence,
/// which is the important half. A wikilink is written `[[Some Note]]`: it opens
/// and closes with a bracket, so a naive check would read one as a one-item
/// list and destroy it. Any nested `[` or `{` bails out, leaving the value a
/// string exactly as before.
///
/// Quoted items are respected, so `["a, b", c]` is two items and not three.
fn parse_flow_sequence(raw: &str) -> Option<Vec<Value>> {
    let text = raw.trim();
    if !(text.starts_with('[') && text.ends_with(']')) || text.len() < 2 {
        return None;
    }
    let inner = &text[1..text.len() - 1];
    if inner.trim().is_empty() {
        return Some(Vec::new());
    }

    let mut items: Vec<Value> = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut chars = inner.chars().peekable();

    while let Some(c) = chars.next() {
        match quote {
            Some(q) => {
                current.push(c);
                if c == '\\' && q == '"' {
                    // Keep the escaped character with its backslash; strip_quotes
                    // unescapes when the item is parsed.
                    if let Some(next) = chars.next() {
                        current.push(next);
                    }
                } else if c == q {
                    quote = None;
                }
            }
            None => match c {
                '"' | '\'' => {
                    quote = Some(c);
                    current.push(c);
                }
                // Nested structure: not a flat sequence, so refuse the whole
                // thing rather than guess. This is what protects wikilinks.
                '[' | '{' => return None,
                ']' | '}' => return None,
                ',' => {
                    items.push(parse_scalar(&current));
                    current.clear();
                }
                _ => current.push(c),
            },
        }
    }
    // An unterminated quote means the line is not a sequence we understand.
    if quote.is_some() {
        return None;
    }
    // `[a, b,]` is legal and has two items, so a trailing empty segment is
    // dropped rather than becoming a null.
    if !current.trim().is_empty() {
        items.push(parse_scalar(&current));
    }
    Some(items)
}

/// Read a scalar the way frontmatter is actually written. Anything ambiguous
/// stays a string: guessing wrong turns a user's text into a number.
fn parse_scalar(raw: &str) -> Value {
    let text = raw.trim();
    if text.is_empty() {
        return Value::Null;
    }
    if let Some(inner) = strip_quotes(text) {
        return Value::String(inner);
    }
    match text {
        "true" => return Value::Bool(true),
        "false" => return Value::Bool(false),
        "null" | "~" => return Value::Null,
        _ => {}
    }
    if let Ok(n) = text.parse::<i64>() {
        return Value::Number(n.into());
    }
    if let Ok(f) = text.parse::<f64>() {
        if let Some(n) = Number::from_f64(f) {
            return Value::Number(n);
        }
    }
    Value::String(text.to_string())
}

fn strip_quotes(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    if bytes.len() >= 2 && bytes[0] == b'"' && bytes[bytes.len() - 1] == b'"' {
        return Some(
            text[1..text.len() - 1]
                .replace("\\\"", "\"")
                .replace("\\\\", "\\"),
        );
    }
    if bytes.len() >= 2 && bytes[0] == b'\'' && bytes[bytes.len() - 1] == b'\'' {
        return Some(text[1..text.len() - 1].replace("''", "'"));
    }
    None
}

/// Quote only when leaving it bare would change what it means on the way back
/// in. Over-quoting is safe but noisy, and noise in someone's file is the thing
/// this module exists to avoid.
fn render_scalar(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => {
            if needs_quotes(s) {
                format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
            } else {
                s.clone()
            }
        }
        other => other.to_string(),
    }
}

fn needs_quotes(s: &str) -> bool {
    if s.is_empty() {
        return true;
    }
    if s.trim() != s {
        return true;
    }
    // A backslash or a quote in a bare scalar is literal — bare YAML does not
    // process escapes — so a value holding either must come back quoted or it
    // silently means something else the next time it is read.
    if s.contains('\\') || s.contains('"') || s.contains('\'') {
        return true;
    }
    // A wikilink opens with `[`, which YAML reads as a flow sequence.
    if s.starts_with([
        '[', ']', '{', '}', '#', '&', '*', '!', '|', '>', '\'', '"', '%', '@', '`',
    ]) || s.starts_with("- ")
    {
        return true;
    }
    if s.contains(": ") || s.contains(" #") || s.contains('\n') || s.contains('\r') {
        return true;
    }
    // Would come back as something other than a string.
    matches!(s, "true" | "false" | "null" | "~")
        || s.parse::<i64>().is_ok()
        || s.parse::<f64>().is_ok()
}

/// Build the lines for a key, in `flow` style when the file already used it.
///
/// Style is carried rather than chosen. Rewriting `tags: [a, b]` as an indented
/// block list changes a line the user did not ask to have changed, in a file
/// they also open elsewhere -- the exact reformatting this module exists to
/// avoid. A key that was flow stays flow; a key that was a block stays a block;
/// a brand new key gets a block, which is what the rest of the app writes.
fn render_entry_styled(key: &str, value: &Value, flow: bool) -> Entry {
    match value {
        Value::Array(items) => {
            let lines = if flow {
                let rendered: Vec<String> = items.iter().map(render_scalar).collect();
                vec![format!("{key}: [{}]", rendered.join(", "))]
            } else {
                let mut lines = vec![format!("{key}:")];
                for item in items {
                    lines.push(format!("  - {}", render_scalar(item)));
                }
                lines
            };
            Entry::List {
                key: key.to_string(),
                values: items.clone(),
                flow,
                lines,
            }
        }
        Value::Null => Entry::Scalar {
            key: key.to_string(),
            value: Value::Null,
            lines: vec![format!("{key}:")],
        },
        other => Entry::Scalar {
            key: key.to_string(),
            value: other.clone(),
            lines: vec![format!("{key}: {}", render_scalar(other))],
        },
    }
}

/// Split a document into its frontmatter block and the body after it.
pub fn split_document(text: &str) -> (Frontmatter, String) {
    let without_bom = text.strip_prefix('\u{feff}').unwrap_or(text);
    let normalised = without_bom.replace("\r\n", "\n");
    let mut lines = normalised.split('\n');
    if lines.next().map(str::trim_end) != Some("---") {
        return (Frontmatter::default(), without_bom.to_string());
    }
    let rest: Vec<&str> = lines.collect();
    let close = rest.iter().position(|l| {
        let t = l.trim_end();
        t == "---" || t == "..."
    });
    let Some(close) = close else {
        // An opening marker with no close is not frontmatter, it is content.
        return (Frontmatter::default(), without_bom.to_string());
    };
    let entries = Frontmatter::parse_lines(&rest[..close]);
    let body = rest[close + 1..].join("\n");
    (
        Frontmatter {
            entries,
            present: true,
        },
        body,
    )
}

/// Join a block and a body back into a document.
pub fn join_document(frontmatter: &Frontmatter, body: &str) -> String {
    let head = frontmatter.render();
    if head.is_empty() {
        return body.to_string();
    }
    format!("{head}{body}")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every door a note comes in by builds its frontmatter here, so the rule
    /// is pinned once: the resolved type leads, and a supplied `type` key can
    /// never override it.
    #[test]
    fn a_new_note_leads_with_its_type_and_keeps_what_was_supplied() {
        let supplied = serde_json::json!({
            "type": "capture",
            "status": "accepted",
            "date": "2026-01-01"
        });
        let fm = Frontmatter::for_new_note("decision", Some(&supplied));

        assert_eq!(fm.get("type"), Some(Value::String("decision".into())));
        assert_eq!(fm.get("status"), Some(Value::String("accepted".into())));
        assert_eq!(fm.get("date"), Some(Value::String("2026-01-01".into())));
        let rendered = fm.render();
        let first_entry = rendered.lines().find(|l| *l != "---");
        assert_eq!(
            first_entry,
            Some("type: decision"),
            "type is the first entry, as a person would write it:\n{rendered}"
        );
    }

    #[test]
    fn a_new_note_with_nothing_supplied_still_records_its_type() {
        let fm = Frontmatter::for_new_note("capture", None);
        assert_eq!(fm.get("type"), Some(Value::String("capture".into())));
        let ignored = serde_json::json!("not an object");
        let fm = Frontmatter::for_new_note("capture", Some(&ignored));
        assert_eq!(
            fm.to_json().len(),
            1,
            "a non-object is ignored, not coerced"
        );
    }

    /// Round-trip pin for the nastiest case in the block: a value whose data
    /// contains a backslash immediately followed by a quote. The escape
    /// direction is backslash first (so the quote's escape is not itself
    /// doubled) and the unescape direction is quote first — the exact inverse.
    /// Both orders are pinned here so nobody refactors either into corruption.
    #[test]
    fn a_backslash_immediately_before_a_quote_round_trips() {
        // The value is: a, backslash, quote — which encodes as "a\\\"".
        let raw = r#""a\\\"""#;
        let (fm, _) = split_document(&format!("---\nkey: {raw}\n---\nbody\n"));
        let value = fm.get("key").unwrap();
        assert_eq!(value, Value::String("a\\\"".to_string()));

        // Writing it back keeps the encoded form byte-identical.
        let mut out_fm = Frontmatter::default();
        out_fm.set("key", value.clone());
        let rendered = out_fm.render();
        assert!(rendered.contains(raw), "re-rendered as {rendered:?}");
    }
    use serde_json::json;

    fn round_trip(text: &str) -> String {
        let (fm, body) = split_document(text);
        join_document(&fm, &body)
    }

    /// The property the whole module exists for. A note remstow reads and
    /// writes without being asked to change anything must come back identical:
    /// anything less and opening a vault in remstow would rewrite it.
    #[test]
    fn an_untouched_document_round_trips_byte_for_byte() {
        let cases = [
            "no frontmatter at all, just a body\n",
            "---\ntype: capture\n---\nBody here.\n",
            "---\ntype: decision\nstatus: accepted\ntags:\n  - one\n  - two\n---\n# Heading\n\nText.\n",
            // Comments and blank lines inside the block.
            "---\n# a comment\n\ntype: capture\n\n# another\nstatus: open\n---\nBody\n",
            // A nested map: understood by nobody here, preserved by everybody.
            "---\ntype: reference\nplugin:\n  a: 1\n  b: [x, y]\n---\nBody\n",
            // Quoting styles we must not restyle.
            "---\ntitle: 'single quoted'\nother: \"double quoted\"\nbare: plain\n---\n",
            "---\n---\nEmpty block, kept empty.\n",
        ];
        for case in cases {
            assert_eq!(round_trip(case), case, "round trip changed:\n{case}");
        }
    }

    /// A `---` that never closes is a horizontal rule in someone's note, not a
    /// malformed frontmatter block, and must not be eaten.
    #[test]
    fn an_unclosed_marker_is_body_not_frontmatter() {
        let text = "---\nthis never closes\n";
        let (fm, body) = split_document(text);
        assert!(fm.is_empty());
        assert_eq!(body, text);
    }

    #[test]
    fn a_body_only_document_does_not_grow_a_frontmatter_block() {
        let (fm, body) = split_document("just text\n");
        assert_eq!(join_document(&fm, &body), "just text\n");
    }

    #[test]
    fn scalars_parse_to_the_types_the_index_expects() {
        let (fm, _) = split_document(
            "---\ns: hello\nq: \"quoted\"\nn: 42\nf: 1.5\nb: true\ne:\nw: \"[[Alpha]]\"\n---\n",
        );
        let json = fm.to_json();
        assert_eq!(json["s"], json!("hello"));
        assert_eq!(json["q"], json!("quoted"));
        assert_eq!(json["n"], json!(42));
        assert_eq!(json["f"], json!(1.5));
        assert_eq!(json["b"], json!(true));
        assert_eq!(json["e"], json!(null));
        assert_eq!(json["w"], json!("[[Alpha]]"));
    }

    #[test]
    fn a_list_parses_to_an_array() {
        let (fm, _) = split_document("---\ntags:\n  - idea\n  - draft\n---\n");
        assert_eq!(fm.to_json()["tags"], json!(["idea", "draft"]));
    }

    /// Editing one field must leave every other line exactly as it was,
    /// including the ones this module cannot parse.
    #[test]
    fn setting_one_key_rewrites_only_that_key() {
        let text = "---\n# keep me\ntype: capture\nstatus: open\nplugin:\n  nested: 1\n---\nBody\n";
        let (mut fm, body) = split_document(text);
        fm.set("status", json!("done"));
        assert_eq!(
            join_document(&fm, &body),
            "---\n# keep me\ntype: capture\nstatus: done\nplugin:\n  nested: 1\n---\nBody\n"
        );
    }

    #[test]
    fn a_new_key_is_appended_and_existing_order_is_kept() {
        let (mut fm, body) = split_document("---\nb: 2\na: 1\n---\n");
        fm.set("c", json!(3));
        assert_eq!(join_document(&fm, &body), "---\nb: 2\na: 1\nc: 3\n---\n");
    }

    /// A wikilink starts with `[`, which YAML reads as a flow sequence. Writing
    /// one bare would come back as something else entirely.
    #[test]
    fn values_that_would_not_survive_bare_are_quoted() {
        let mut fm = Frontmatter::default();
        fm.set("project", json!("[\u{5b}Alpha]]"));
        fm.set("number_like", json!("42"));
        fm.set("bool_like", json!("true"));
        fm.set("colonish", json!("a: b"));
        fm.set("plain", json!("nothing special"));
        let rendered = fm.render();
        assert!(
            rendered.contains("project: \"[\u{5b}Alpha]]\""),
            "{rendered}"
        );
        assert!(rendered.contains("number_like: \"42\""), "{rendered}");
        assert!(rendered.contains("bool_like: \"true\""), "{rendered}");
        assert!(rendered.contains("colonish: \"a: b\""), "{rendered}");
        assert!(rendered.contains("plain: nothing special"), "{rendered}");
    }

    /// Quoted-because-ambiguous values must read back as the strings they were.
    #[test]
    fn quoted_ambiguous_values_survive_a_second_pass() {
        let mut fm = Frontmatter::default();
        for (key, value) in [
            ("a", json!("42")),
            ("b", json!("true")),
            ("c", json!("[\u{5b}X]]")),
        ] {
            fm.set(key, value);
        }
        let (again, _) = split_document(&format!("{}\n", fm.render()));
        assert_eq!(again.to_json()["a"], json!("42"));
        assert_eq!(again.to_json()["b"], json!("true"));
        assert_eq!(again.to_json()["c"], json!("[\u{5b}X]]"));
    }

    #[test]
    fn apply_json_drops_keys_that_are_gone_and_keeps_what_it_cannot_parse() {
        let text = "---\ntype: capture\nstatus: open\nplugin:\n  nested: 1\n---\nBody\n";
        let (mut fm, body) = split_document(text);
        let mut next = serde_json::Map::new();
        next.insert("type".into(), json!("capture"));
        fm.apply_json(&next);
        let out = join_document(&fm, &body);
        assert!(!out.contains("status"), "{out}");
        assert!(out.contains("plugin:\n  nested: 1"), "{out}");
    }

    #[test]
    fn removing_the_last_key_leaves_an_empty_block_not_a_broken_one() {
        let (mut fm, body) = split_document("---\ntype: capture\n---\nBody\n");
        fm.remove("type");
        assert_eq!(join_document(&fm, &body), "---\n---\nBody\n");
    }

    // ── flow sequences ───────────────────────────────────────────────────────
    //
    // Vaults imported from other tools write tags inline. Reading that as a
    // scalar kept the brackets inside the value, so validation said "tags must
    // be a list" and the rail, round-tripping the string through a text input,
    // split it on commas into `["[decision", "architecture", "mcp]"]`.

    #[test]
    fn a_flow_sequence_is_a_list_not_a_bracketed_string() {
        let (fm, _) = split_document("---\ntags: [decision, architecture, mcp]\n---\nBody\n");
        assert_eq!(
            fm.get("tags"),
            Some(json!(["decision", "architecture", "mcp"]))
        );
    }

    #[test]
    fn an_untouched_flow_sequence_is_returned_byte_for_byte() {
        let source = "---\ntags: [a, b]\n---\nBody\n";
        let (fm, body) = split_document(source);
        assert_eq!(join_document(&fm, &body), source);
    }

    #[test]
    fn rewriting_a_flow_list_keeps_it_inline() {
        // Restyling someone's line into a block list is the reformatting this
        // module exists to prevent.
        let (mut fm, body) = split_document("---\ntags: [a, b]\n---\nBody\n");
        fm.set("tags", json!(["a", "b", "c"]));
        assert_eq!(
            join_document(&fm, &body),
            "---\ntags: [a, b, c]\n---\nBody\n"
        );
    }

    #[test]
    fn rewriting_a_block_list_keeps_it_blocked() {
        let (mut fm, body) = split_document("---\ntags:\n  - a\n  - b\n---\nBody\n");
        fm.set("tags", json!(["a", "b", "c"]));
        assert_eq!(
            join_document(&fm, &body),
            "---\ntags:\n  - a\n  - b\n  - c\n---\nBody\n"
        );
    }

    #[test]
    fn an_empty_flow_sequence_is_an_empty_list() {
        let (fm, _) = split_document("---\ntags: []\n---\nBody\n");
        assert_eq!(fm.get("tags"), Some(json!([])));
    }

    #[test]
    fn a_quoted_item_may_contain_a_comma() {
        let (fm, _) = split_document("---\ntags: [\"a, b\", c]\n---\nBody\n");
        assert_eq!(fm.get("tags"), Some(json!(["a, b", "c"])));
    }

    #[test]
    fn a_trailing_comma_does_not_add_an_empty_item() {
        let (fm, _) = split_document("---\ntags: [a, b,]\n---\nBody\n");
        assert_eq!(fm.get("tags"), Some(json!(["a", "b"])));
    }

    /// The hazard the nested-bracket bail exists for. A wikilink opens and
    /// closes with a bracket, so reading one as a flow sequence would turn a
    /// reference into a one-item list and destroy the link.
    #[test]
    fn an_unquoted_wikilink_is_not_a_list() {
        let (fm, body) = split_document("---\nup: [[Some Note]]\n---\nBody\n");
        assert_eq!(fm.get("up"), Some(json!("[[Some Note]]")));
        assert_eq!(
            join_document(&fm, &body),
            "---\nup: [[Some Note]]\n---\nBody\n"
        );
    }

    #[test]
    fn a_nested_sequence_stays_a_string() {
        let (fm, _) = split_document("---\nmatrix: [[1, 2], [3, 4]]\n---\nBody\n");
        assert_eq!(fm.get("matrix"), Some(json!("[[1, 2], [3, 4]]")));
    }

    #[test]
    fn a_bracket_that_never_closes_stays_a_string() {
        let (fm, _) = split_document("---\nnote: [unclosed\n---\nBody\n");
        assert_eq!(fm.get("note"), Some(json!("[unclosed")));
    }

    /// A bare scalar is still a scalar. Coercing `tags: one` to a list belongs
    /// to the schema layer, which knows the field is a list; the parser only
    /// reports what the YAML says.
    #[test]
    fn a_bare_scalar_is_not_promoted_to_a_list() {
        let (fm, _) = split_document("---\ntags: one\n---\nBody\n");
        assert_eq!(fm.get("tags"), Some(json!("one")));
    }
}
