//! Server-side schema validator — the authoritative twin of the frontend
//! `validateNote` (apps/shell/src/lib/notes/frontmatter-validate.ts). It classifies
//! a note's proposed `type` + frontmatter into hard/soft issues so `propose_note`
//! can return them (agent self-correction) and the trusted-folder auto-accept gate
//! can refuse hard violations.
//!
//! The two implementations are kept in lock-step by the shared fixture corpus
//! (fixtures/schema-validation-cases.json), exercised by both test suites. Any
//! classification change must be made in the corpus first and pass both.

use std::collections::{HashMap, HashSet};

use remstow_engine::agent::AgentView;
use serde::Serialize;
use serde_json::Value;

/// Reserved frontmatter key holding fields retained across a type change. Never
/// validated or flagged as unknown. Mirrors `LEGACY_KEY` in schemas.ts.
const LEGACY_KEY: &str = "_legacy";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FieldKind {
    Text,
    Integer,
    Boolean,
    Date,
    Datetime,
    Enum,
    Tags,
    /// A reference to a note of a constrained type (its value is a note id).
    Ref,
}

#[derive(Debug, Clone)]
pub struct Field {
    pub key: String,
    pub label: String,
    pub kind: FieldKind,
    pub required: bool,
    /// Allowed values for `Enum` fields; empty otherwise.
    pub options: Vec<String>,
    /// The target note type for a `Ref` field (e.g. "project", or "*" for any
    /// note); None otherwise.
    pub ref_type: Option<String>,
    /// A `Ref` field whose value is a *list* of note ids (e.g. `related`).
    pub multi: bool,
}

/// The `ref_type` sentinel for a ref targeting any note. Mirrors `ANY_REF` in
/// schemas.ts.
const ANY_REF: &str = "*";

#[derive(Debug, Clone)]
pub struct Schema {
    pub fields: Vec<Field>,
}

/// Resolves a note type id to its schema. Built-ins plus any user-defined types.
pub type Registry = HashMap<String, Schema>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SchemaStatus {
    Clean,
    Soft,
    Hard,
}

impl SchemaStatus {
    /// Wire string form, matching the serde representation and the DB column.
    pub fn as_str(self) -> &'static str {
        match self {
            SchemaStatus::Clean => "clean",
            SchemaStatus::Soft => "soft",
            SchemaStatus::Hard => "hard",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum IssueKind {
    UnknownType,
    MissingRequired,
    WrongType,
    OutOfEnum,
    UnknownRef,
    UnknownField,
    EmptyOptional,
    ParseError,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    Hard,
    Soft,
}

/// An unambiguous auto-fix descriptor. Serialises as `{ "action": ..., "key": ... }`
/// to match the frontend `NormaliseAction`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum Normalise {
    ShelveLegacy {
        key: String,
    },
    Clear {
        key: String,
    },
    /// Turn a scalar into the list its field expects. A vault written
    /// elsewhere may carry `tags: one` or `tags: one, two`, which YAML reads
    /// as a plain string -- correctly, since neither is a sequence.
    ToList {
        key: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Issue {
    pub key: String,
    pub kind: IssueKind,
    pub severity: Severity,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub normalise: Option<Normalise>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Validation {
    pub schema_status: SchemaStatus,
    pub issues: Vec<Issue>,
}

/// `true` for null / empty array / empty (or whitespace-free zero-length) string,
/// matching the frontend `isEmpty`. Numbers and booleans are never empty.
fn is_empty(v: &Value) -> bool {
    match v {
        Value::Null => true,
        Value::Array(a) => a.is_empty(),
        Value::String(s) => s.is_empty(),
        _ => false,
    }
}

/// Stringify a scalar the way JS `String(value)` would, for shape checks.
fn value_to_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::Array(a) => a.iter().map(value_to_string).collect::<Vec<_>>().join(","),
        // Objects are out-of-contract for frontmatter values (the wire shape
        // forbids nesting); "" makes any shape check fail, same as JS would.
        Value::Null | Value::Object(_) => String::new(),
    }
}

/// `^-?\d+$`
fn is_integer_str(s: &str) -> bool {
    let digits = s.strip_prefix('-').unwrap_or(s);
    !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())
}

/// `^\d{4}-\d{2}-\d{2}$`
fn is_iso_date(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 10
        && b[0..4].iter().all(u8::is_ascii_digit)
        && b[4] == b'-'
        && b[5..7].iter().all(u8::is_ascii_digit)
        && b[7] == b'-'
        && b[8..10].iter().all(u8::is_ascii_digit)
}

/// `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:\d{2})?$`
fn is_iso_datetime(s: &str) -> bool {
    // `s.get(0..10)` (not `&s[0..10]`) so a multibyte char straddling byte 10
    // returns None instead of panicking — this validates untrusted input.
    let bytes = s.as_bytes();
    if bytes.len() < 16 || !s.get(0..10).is_some_and(is_iso_date) || bytes[10] != b'T' {
        return false;
    }
    let t = &bytes[11..];
    // HH:MM (required)
    if t.len() < 5
        || !(t[0].is_ascii_digit()
            && t[1].is_ascii_digit()
            && t[2] == b':'
            && t[3].is_ascii_digit()
            && t[4].is_ascii_digit())
    {
        return false;
    }
    let mut i = 5;
    // optional :SS
    if t.len() >= i + 3 && t[i] == b':' && t[i + 1].is_ascii_digit() && t[i + 2].is_ascii_digit() {
        i += 3;
    }
    // optional .<digits>
    if i < t.len() && t[i] == b'.' {
        let mut j = i + 1;
        if j >= t.len() || !t[j].is_ascii_digit() {
            return false;
        }
        while j < t.len() && t[j].is_ascii_digit() {
            j += 1;
        }
        i = j;
    }
    // optional timezone: Z or [+-]HH:MM
    if i == t.len() {
        return true;
    }
    if t[i] == b'Z' {
        return i + 1 == t.len();
    }
    (t[i] == b'+' || t[i] == b'-')
        && t.len() == i + 6
        && t[i + 1].is_ascii_digit()
        && t[i + 2].is_ascii_digit()
        && t[i + 3] == b':'
        && t[i + 4].is_ascii_digit()
        && t[i + 5].is_ascii_digit()
}

/// Type/enum check for a non-empty value. Returns the issue parts, or None.
/// Mirrors the frontend `checkFieldType`.
fn check_field_type(field: &Field, v: &Value) -> Option<(IssueKind, String, Option<Normalise>)> {
    match field.kind {
        FieldKind::Integer => {
            if v.is_number() || is_integer_str(&value_to_string(v)) {
                None
            } else {
                Some((
                    IssueKind::WrongType,
                    format!("{} must be a whole number", field.label),
                    None,
                ))
            }
        }
        FieldKind::Date => {
            if is_iso_date(&value_to_string(v)) {
                None
            } else {
                Some((
                    IssueKind::WrongType,
                    format!("{} must be a date (YYYY-MM-DD)", field.label),
                    None,
                ))
            }
        }
        FieldKind::Datetime => {
            if is_iso_datetime(&value_to_string(v)) {
                None
            } else {
                Some((
                    IssueKind::WrongType,
                    format!("{} must be a datetime", field.label),
                    None,
                ))
            }
        }
        FieldKind::Boolean => {
            let s = value_to_string(v);
            if v.is_boolean() || s == "true" || s == "false" {
                None
            } else {
                Some((
                    IssueKind::WrongType,
                    format!("{} must be true or false", field.label),
                    None,
                ))
            }
        }
        FieldKind::Tags => {
            if v.is_array() {
                None
            } else {
                // Only a string can be turned into a list sensibly; a number or
                // boolean in a tags field is a mistake worth showing rather
                // than papering over. Mirrors the frontend validator, which the
                // shared fixture corpus holds this one byte-compatible with.
                let fixable = v.as_str().is_some_and(|t| !t.trim().is_empty());
                Some((
                    IssueKind::WrongType,
                    format!("{} must be a list", field.label),
                    fixable.then(|| Normalise::ToList {
                        key: field.key.clone(),
                    }),
                ))
            }
        }
        FieldKind::Enum => {
            if field.options.is_empty() || field.options.contains(&value_to_string(v)) {
                None
            } else {
                Some((
                    IssueKind::OutOfEnum,
                    format!(
                        "{} must be one of: {}",
                        field.label,
                        field.options.join(", ")
                    ),
                    Some(Normalise::Clear {
                        key: field.key.clone(),
                    }),
                ))
            }
        }
        // Text has no structural constraint; Ref is instance-checked in
        // validate_note (it needs the ref-targets set), not here.
        FieldKind::Text | FieldKind::Ref => None,
    }
}

/// Validate a note's `type` + frontmatter against the registry, plus the set of
/// valid ref targets per type (`refType -> note ids`) for `Ref` field instance
/// checks. Pure.
pub fn validate_note(
    note_type: &str,
    frontmatter: &Value,
    registry: &Registry,
    ref_targets: &HashMap<String, HashSet<String>>,
) -> Validation {
    let Some(schema) = registry.get(note_type) else {
        return Validation {
            schema_status: SchemaStatus::Hard,
            issues: vec![Issue {
                key: "type".to_string(),
                kind: IssueKind::UnknownType,
                severity: Severity::Hard,
                message: format!("Unknown note type \"{note_type}\""),
                normalise: None,
            }],
        };
    };

    let Some(map) = frontmatter.as_object() else {
        return Validation {
            schema_status: SchemaStatus::Hard,
            issues: vec![Issue {
                key: "frontmatter".to_string(),
                kind: IssueKind::ParseError,
                severity: Severity::Hard,
                message: "Frontmatter must be a mapping".to_string(),
                normalise: None,
            }],
        };
    };

    let mut issues: Vec<Issue> = Vec::new();

    for field in &schema.fields {
        match map.get(&field.key) {
            None => {
                if field.required {
                    issues.push(Issue {
                        key: field.key.clone(),
                        kind: IssueKind::MissingRequired,
                        severity: Severity::Hard,
                        message: format!("{} needs a value", field.label),
                        normalise: None,
                    });
                }
            }
            Some(v) if is_empty(v) => {
                if field.required {
                    issues.push(Issue {
                        key: field.key.clone(),
                        kind: IssueKind::MissingRequired,
                        severity: Severity::Hard,
                        message: format!("{} needs a value", field.label),
                        normalise: None,
                    });
                } else {
                    issues.push(Issue {
                        key: field.key.clone(),
                        kind: IssueKind::EmptyOptional,
                        severity: Severity::Soft,
                        message: format!("{} is empty", field.label),
                        normalise: Some(Normalise::Clear {
                            key: field.key.clone(),
                        }),
                    });
                }
            }
            Some(v) => {
                if let Some((kind, message, normalise)) = check_field_type(field, v) {
                    issues.push(Issue {
                        key: field.key.clone(),
                        kind,
                        severity: Severity::Hard,
                        message,
                        normalise,
                    });
                } else if field.kind == FieldKind::Ref {
                    // Instance check: each ref value must be an existing note of
                    // the target type. A `multi` ref holds a list of ids.
                    if let Some(ref_type) = &field.ref_type {
                        let targets = ref_targets.get(ref_type);
                        let target_label = if ref_type == ANY_REF {
                            "note"
                        } else {
                            ref_type
                        };
                        let is_known = |id: &str| targets.is_some_and(|ids| ids.contains(id));
                        let unknown_ref = || Issue {
                            key: field.key.clone(),
                            kind: IssueKind::UnknownRef,
                            severity: Severity::Hard,
                            message: format!(
                                "{} must reference an existing {target_label}",
                                field.label
                            ),
                            normalise: Some(Normalise::Clear {
                                key: field.key.clone(),
                            }),
                        };
                        if field.multi {
                            match v.as_array() {
                                None => issues.push(Issue {
                                    key: field.key.clone(),
                                    kind: IssueKind::WrongType,
                                    severity: Severity::Hard,
                                    message: format!("{} must be a list", field.label),
                                    normalise: None,
                                }),
                                Some(members) => {
                                    let has_unknown = members.iter().any(|m| {
                                        let s = value_to_string(m);
                                        !s.is_empty() && !is_known(&s)
                                    });
                                    if has_unknown {
                                        issues.push(unknown_ref());
                                    }
                                }
                            }
                        } else if !is_known(&value_to_string(v)) {
                            issues.push(unknown_ref());
                        }
                    }
                }
            }
        }
    }

    // Unknown extra fields — soft; shelve under `_legacy` rather than drop.
    let known: std::collections::HashSet<&str> =
        schema.fields.iter().map(|f| f.key.as_str()).collect();
    for key in map.keys() {
        if key == LEGACY_KEY || key == "type" || known.contains(key.as_str()) {
            continue;
        }
        issues.push(Issue {
            key: key.clone(),
            kind: IssueKind::UnknownField,
            severity: Severity::Soft,
            message: format!("Unknown field \"{key}\""),
            normalise: Some(Normalise::ShelveLegacy { key: key.clone() }),
        });
    }

    let schema_status = if issues.iter().any(|i| i.severity == Severity::Hard) {
        SchemaStatus::Hard
    } else if issues.is_empty() {
        SchemaStatus::Clean
    } else {
        SchemaStatus::Soft
    };
    Validation {
        schema_status,
        issues,
    }
}

/// Convenience constructor for a field.
fn field(key: &str, kind: FieldKind, required: bool, options: &[&str]) -> Field {
    Field {
        key: key.to_string(),
        // Labels are the lowercase field names (matching schemas.ts); messages use them.
        label: key.to_string(),
        kind,
        required,
        options: options.iter().map(|s| s.to_string()).collect(),
        ref_type: None,
        multi: false,
    }
}

/// A single-value `Ref` field pointing at notes of `ref_type`.
fn ref_field(key: &str, ref_type: &str) -> Field {
    Field {
        key: key.to_string(),
        label: key.to_string(),
        kind: FieldKind::Ref,
        required: false,
        options: Vec::new(),
        ref_type: Some(ref_type.to_string()),
        multi: false,
    }
}

/// A multi-value `Ref` field holding a list of note ids of `ref_type`.
fn multi_ref_field(key: &str, ref_type: &str) -> Field {
    Field {
        key: key.to_string(),
        label: key.to_string(),
        kind: FieldKind::Ref,
        required: false,
        options: Vec::new(),
        ref_type: Some(ref_type.to_string()),
        multi: true,
    }
}

/// The built-in schemas, ported verbatim from `SCHEMAS` in schemas.ts.
/// Keep in sync with the frontend; the shared corpus guards classification.
///
/// `project` was one of them. The project concept was deferred, so the type
/// described a scope nothing could attach to, and the `project` ref field on
/// the others pointed at a type that would never have an instance -- an
/// unsatisfiable field, permanently hard-invalid once the type went.
pub fn builtin_registry() -> Registry {
    use FieldKind::{Date, Enum, Tags, Text};
    let mut r = Registry::new();
    r.insert(
        "capture".to_string(),
        Schema {
            fields: vec![
                field("date", Date, true, &[]),
                multi_ref_field("related", ANY_REF),
                field("tags", Tags, false, &[]),
                field("source", Text, false, &[]),
            ],
        },
    );
    r.insert(
        "decision".to_string(),
        Schema {
            fields: vec![
                field(
                    "status",
                    Enum,
                    true,
                    &["proposed", "accepted", "superseded", "withdrawn"],
                ),
                field("date", Date, true, &[]),
                ref_field("supersedes", "decision"),
                multi_ref_field("related", ANY_REF),
                field("tags", Tags, false, &[]),
            ],
        },
    );
    // A system type, and proposable. It needs a schema so its frontmatter can
    // be VALIDATED: without one, `type: composer` is an unknown type and a
    // hard violation, which is why an agent could not propose a reusable
    // prompt as what it actually is. Every field is optional because the
    // composer surface falls back to the user's profile defaults.
    //
    // `note-type` stays absent. An agent authoring type definitions is a
    // different and riskier question than an agent drafting a prompt.
    r.insert(
        "composer".to_string(),
        Schema {
            fields: vec![
                field("target_model", Text, false, &[]),
                field(
                    "wrapper_format",
                    Enum,
                    false,
                    &["xml", "markdown", "json", "plain"],
                ),
                field("context_window", FieldKind::Integer, false, &[]),
                field("token_budget_warn_at", FieldKind::Integer, false, &[]),
                field("tags", Tags, false, &[]),
            ],
        },
    );
    r.insert(
        "reference".to_string(),
        Schema {
            fields: vec![
                multi_ref_field("related", ANY_REF),
                field("tags", Tags, false, &[]),
                field("source", Text, false, &[]),
            ],
        },
    );
    r
}

/* ─────────────────────── User-defined types ───────────────────────
 * Mirrors registry.ts: a `note-type` note's plaintext frontmatter carries a
 * `type_id` and a `fields` JSON array. We load those into the registry so the
 * server validates custom types the same way the client does.
 */

/// Built-in + system type ids a custom type may not shadow (built-in wins).
///
/// `project` is deliberately absent: it is no longer built in, so the name is
/// the user's to take if they want that shape back.
fn is_reserved_type(id: &str) -> bool {
    matches!(
        id,
        "capture" | "decision" | "reference" | "composer" | "note-type"
    )
}

fn is_scalar_field_type(token: &str) -> bool {
    matches!(
        token,
        "string" | "integer" | "boolean" | "date" | "datetime" | "enum" | "link"
    )
}

fn scalar_kind(token: &str) -> Option<FieldKind> {
    Some(match token {
        "string" | "link" => FieldKind::Text,
        "integer" => FieldKind::Integer,
        "boolean" => FieldKind::Boolean,
        "date" => FieldKind::Date,
        "datetime" => FieldKind::Datetime,
        "enum" => FieldKind::Enum,
        _ => return None,
    })
}

/// Parse one `fields[]` entry. Returns None on any problem (caller skips the
/// whole type, matching parseField/parseTypeNote's skip-on-error contract).
fn parse_field(raw: &Value) -> Option<Field> {
    let rec = raw.as_object()?;
    let name = rec
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let type_token = rec
        .get("type")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let required = match rec.get("required") {
        None => false,
        Some(Value::Bool(b)) => *b,
        Some(_) => return None, // non-boolean `required`
    };
    // A non-scalar `default` is rejected (matches parseDefault); scalars ignored
    // here (defaults are a prefill concern, not a validation one).
    if matches!(
        rec.get("default"),
        Some(Value::Object(_)) | Some(Value::Array(_))
    ) {
        return None;
    }

    // `list[T]` → tags control (any scalar element T except enum).
    if let Some(inner) = type_token
        .strip_prefix("list[")
        .and_then(|s| s.strip_suffix(']'))
    {
        let elem = inner.trim();
        if !is_scalar_field_type(elem) || elem == "enum" {
            return None;
        }
        return Some(Field {
            key: name.to_string(),
            label: name.to_string(),
            kind: FieldKind::Tags,
            required,
            options: Vec::new(),
            ref_type: None,
            multi: false,
        });
    }

    let kind = scalar_kind(type_token)?;
    let mut options = Vec::new();
    if kind == FieldKind::Enum {
        let values = rec.get("values").and_then(Value::as_array)?;
        if values.is_empty() {
            return None;
        }
        for v in values {
            options.push(v.as_str()?.to_string());
        }
    }
    Some(Field {
        key: name.to_string(),
        label: name.to_string(),
        kind,
        required,
        options,
        ref_type: None,
        multi: false,
    })
}

/// Parse a `note-type` note's (already-decoded) frontmatter into (type_id, Schema).
/// Returns None if the definition is invalid (the type is then skipped).
pub fn parse_type_note(frontmatter: &Value) -> Option<(String, Schema)> {
    let obj = frontmatter.as_object()?;
    let type_id = obj
        .get("type_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_string();

    // `fields` is a JSON-string-encoded array on the wire, or a real array.
    let fields_value: Value = match obj.get("fields")? {
        Value::String(s) => serde_json::from_str(s).ok()?,
        other => other.clone(),
    };
    let arr = fields_value.as_array()?;
    let mut fields = Vec::with_capacity(arr.len());
    for raw in arr {
        fields.push(parse_field(raw)?); // any bad field skips the whole type
    }
    Some((type_id, Schema { fields }))
}

/// Build the validation registry for an account: built-ins plus valid
/// user-defined `note-type` notes (most-recently-edited wins on a duplicate id;
/// built-in/system collisions are ignored). Falls back to built-ins on a DB error.
///
/// Scoped to what the agent may read. A custom type defined in a folder the
/// agent was not given is therefore absent from its catalogue and cannot be
/// proposed against, which is the opt-in model applied consistently: if you want
/// agents using your type definitions, share the folder holding them.
pub async fn load_registry(agent: &AgentView<'_>) -> Registry {
    let mut registry = builtin_registry();
    let Ok(scoped) = agent.list_notes(false).await else {
        return registry;
    };
    let notes = scoped.rows;
    // RFC3339 UTC timestamps sort lexicographically == chronologically.
    let mut owner_mtime: HashMap<String, String> = HashMap::new();
    for note in &notes {
        if note.note_type.0 != "note-type" {
            continue;
        }
        let Ok(fm) = serde_json::from_str::<Value>(&note.frontmatter) else {
            continue;
        };
        let Some((id, schema)) = parse_type_note(&fm) else {
            continue;
        };
        if is_reserved_type(&id) {
            continue; // a custom type may not shadow a built-in/system type
        }
        match owner_mtime.get(&id) {
            // Keep the most-recent; a tie keeps the first-seen (deterministic).
            Some(existing) if note.updated_at <= *existing => {}
            _ => {
                owner_mtime.insert(id.clone(), note.updated_at.clone());
                registry.insert(id, schema);
            }
        }
    }
    registry
}

/// True for the system note types that are never valid `ANY_REF` targets
/// (matching `isSystemNoteType` / the picker's exclusion in buildRefOptions).
fn is_system_type(id: &str) -> bool {
    matches!(id, "composer" | "note-type")
}

/// Valid ref targets for an account: `note type -> set of live note ids`, plus
/// an `ANY_REF` ("*") entry holding the union of all content note ids (system
/// notes excluded) for `related`-style any-note refs. A `Ref` field's value must
/// be a member of the set for its target type. Empty (no instance constraint) on
/// a DB error.
///
/// Scoped to the shared set, and that is a security property rather than a
/// nicety. Unscoped, this is an existence oracle: an agent could propose a ref
/// to a guessed note id and learn from the validation verdict whether a note it
/// may not read exists. Scoped, an agent can only reference notes it can see.
pub async fn load_ref_targets(agent: &AgentView<'_>) -> HashMap<String, HashSet<String>> {
    let mut map: HashMap<String, HashSet<String>> = HashMap::new();
    let Ok(scoped) = agent.list_notes(false).await else {
        return map;
    };
    let notes = scoped.rows;
    for note in &notes {
        map.entry(note.note_type.0.clone())
            .or_default()
            .insert(note.note_id.clone());
        if !is_system_type(&note.note_type.0) {
            map.entry(ANY_REF.to_string())
                .or_default()
                .insert(note.note_id.clone());
        }
    }
    map
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Shared cross-runtime corpus (also run by the TS validator suite).
    #[derive(serde::Deserialize)]
    struct Corpus {
        #[serde(default)]
        types: Vec<CorpusType>,
        #[serde(default)]
        ref_targets: HashMap<String, Vec<String>>,
        cases: Vec<Case>,
    }
    #[derive(serde::Deserialize)]
    struct CorpusType {
        type_id: String,
        fields: Value,
    }
    #[derive(serde::Deserialize)]
    struct Case {
        name: String,
        #[serde(rename = "type")]
        note_type: String,
        frontmatter: Value,
        expect: Expect,
    }
    #[derive(serde::Deserialize)]
    struct Expect {
        schema_status: String,
        issues: Vec<Value>,
    }

    /// Reduce an issue to the contract fields {key,kind,severity,normalise},
    /// dropping the human message (which isn't part of the cross-runtime contract).
    fn summary(key: &str, kind: &Value, severity: &Value, normalise: Option<&Value>) -> String {
        format!(
            "{key}|{}|{}|{}",
            kind.as_str().unwrap_or(""),
            severity.as_str().unwrap_or(""),
            normalise.map(|n| n.to_string()).unwrap_or_default(),
        )
    }

    #[test]
    fn matches_shared_corpus() {
        let raw = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../fixtures/schema-validation-cases.json"
        ));
        let corpus: Corpus = serde_json::from_str(raw).expect("corpus parses");
        // Built-ins plus the corpus's custom types, parsed via the real note-type
        // parser — cross-pins parse_type_note + the field-kind arms with the TS twin.
        let mut registry = builtin_registry();
        for t in &corpus.types {
            let fm = serde_json::json!({ "type_id": t.type_id, "fields": t.fields });
            let (id, schema) = parse_type_note(&fm).expect("corpus type parses");
            registry.insert(id, schema);
        }
        let ref_targets: HashMap<String, HashSet<String>> = corpus
            .ref_targets
            .iter()
            .map(|(t, ids)| (t.clone(), ids.iter().cloned().collect()))
            .collect();

        for case in &corpus.cases {
            let result = validate_note(&case.note_type, &case.frontmatter, &registry, &ref_targets);

            // Status parity.
            let status = serde_json::to_value(result.schema_status).unwrap();
            assert_eq!(
                status.as_str().unwrap(),
                case.expect.schema_status,
                "schema_status mismatch for case '{}'",
                case.name
            );

            // Issue-set parity (order-independent), comparing key/kind/severity/normalise.
            let mut actual: Vec<String> = result
                .issues
                .iter()
                .map(|i| {
                    summary(
                        &i.key,
                        &serde_json::to_value(i.kind).unwrap(),
                        &serde_json::to_value(i.severity).unwrap(),
                        i.normalise
                            .as_ref()
                            .map(|n| serde_json::to_value(n).unwrap())
                            .as_ref(),
                    )
                })
                .collect();
            let mut expected: Vec<String> = case
                .expect
                .issues
                .iter()
                .map(|i| {
                    summary(
                        i.get("key").and_then(Value::as_str).unwrap_or(""),
                        i.get("kind").unwrap_or(&Value::Null),
                        i.get("severity").unwrap_or(&Value::Null),
                        i.get("normalise"),
                    )
                })
                .collect();
            actual.sort();
            expected.sort();
            assert_eq!(actual, expected, "issue mismatch for case '{}'", case.name);
        }
    }

    #[test]
    fn parses_a_user_defined_type() {
        // fields as a JSON string, the wire shape.
        let fm = serde_json::json!({
            "type": "note-type",
            "type_id": "meeting",
            "fields": "[{\"name\":\"date\",\"type\":\"date\",\"required\":true},\
                        {\"name\":\"attendees\",\"type\":\"list[string]\",\"required\":true},\
                        {\"name\":\"status\",\"type\":\"enum\",\"values\":[\"open\",\"done\"]}]"
        });
        let (id, schema) = parse_type_note(&fm).expect("parses");
        assert_eq!(id, "meeting");
        assert_eq!(schema.fields.len(), 3);
        assert_eq!(schema.fields[1].kind, FieldKind::Tags); // list[string]
        assert_eq!(schema.fields[2].kind, FieldKind::Enum);
        assert_eq!(schema.fields[2].options, vec!["open", "done"]);

        // Validate against the loaded schema.
        let mut reg = builtin_registry();
        reg.insert(id, schema);
        let v = validate_note(
            "meeting",
            &serde_json::json!({ "date": "2026-01-01", "status": "maybe" }),
            &reg,
            &HashMap::new(),
        );
        assert_eq!(v.schema_status, SchemaStatus::Hard); // missing attendees + bad status
    }

    #[test]
    fn rejects_invalid_type_definitions() {
        // missing type_id
        assert!(parse_type_note(&serde_json::json!({ "fields": "[]" })).is_none());
        // enum without values → whole type skipped
        assert!(parse_type_note(&serde_json::json!({
            "type_id": "t",
            "fields": [{ "name": "s", "type": "enum" }]
        }))
        .is_none());
        // unknown field type → skipped
        assert!(parse_type_note(&serde_json::json!({
            "type_id": "t",
            "fields": [{ "name": "s", "type": "frobnicate" }]
        }))
        .is_none());
        // fields not valid JSON
        assert!(
            parse_type_note(&serde_json::json!({ "type_id": "t", "fields": "not json" })).is_none()
        );
    }

    #[test]
    fn datetime_shapes() {
        assert!(is_iso_datetime("2026-01-01T10:00"));
        assert!(is_iso_datetime("2026-01-01T10:00:00"));
        assert!(is_iso_datetime("2026-01-01T10:00:00.123Z"));
        assert!(is_iso_datetime("2026-01-01T10:00:00+02:00"));
        assert!(!is_iso_datetime("2026-01-01"));
        assert!(!is_iso_datetime("2026-01-01T10"));
        assert!(!is_iso_datetime("2026-01-01T10:00:00X"));
        // Non-char-boundary input must not panic (multibyte char at byte 10).
        assert!(!is_iso_datetime("123456789é0123456"));
    }

    #[test]
    fn datetime_field_rejects_non_boundary_value_without_panicking() {
        let mut reg = builtin_registry();
        reg.insert(
            "evt".to_string(),
            Schema {
                fields: vec![Field {
                    key: "at".to_string(),
                    label: "at".to_string(),
                    kind: FieldKind::Datetime,
                    required: false,
                    options: vec![],
                    ref_type: None,
                    multi: false,
                }],
            },
        );
        let v = validate_note(
            "evt",
            &serde_json::json!({ "at": "123456789é0123456" }),
            &reg,
            &HashMap::new(),
        );
        assert_eq!(v.schema_status, SchemaStatus::Hard); // wrong_type, not a crash
    }
}
