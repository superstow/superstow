//! Input validation — the single home for the domain rules previously living
//! in the HTTP note handlers and shared into the folder handlers by a
//! cross-module `use`. Every validator returns [`EngineResult`] so both the
//! HTTP server and the MCP server surface the same rejections; the ciphertext
//! itself is opaque, so these rules gate only the plaintext, routing-visible
//! shape (path, frontmatter, structure, client-supplied ids).

use serde_json::Value;

use crate::error::{EngineError, EngineResult};

/// Validate a virtual note path.
///
/// Invariants: ≤ 512 chars; no control chars U+0000–U+001F; no leading or
/// trailing `/`; no empty segments; no `.` or `..` segments.
/// `None` (unset path) is always valid.
pub fn validate_path(path: Option<&str>) -> EngineResult<()> {
    let p = match path {
        None => return Ok(()),
        Some(p) => p,
    };
    if p.len() > 512 {
        return Err(EngineError::invalid_input("path: too long (max 512 chars)"));
    }
    if p.starts_with('/') || p.ends_with('/') {
        return Err(EngineError::invalid_input(
            "path: must not start or end with '/'",
        ));
    }
    if p.chars().any(|c| (c as u32) < 0x20) {
        return Err(EngineError::invalid_input(
            "path: must not contain control characters",
        ));
    }
    for segment in p.split('/') {
        if segment.is_empty() {
            return Err(EngineError::invalid_input(
                "path: must not contain empty segments",
            ));
        }
        if segment == ".." || segment == "." {
            return Err(EngineError::invalid_input(
                "path: segments '.' and '..' are not allowed",
            ));
        }
    }
    Ok(())
}

/// Validate a folder path. Unlike a note path, a folder must be non-empty
/// (there is no "unfiled" folder); otherwise the note-path rules apply.
pub fn validate_folder_path(folder_path: &str) -> EngineResult<()> {
    if folder_path.is_empty() {
        return Err(EngineError::invalid_input("folder_path: must not be empty"));
    }
    validate_path(Some(folder_path))
}

fn validate_frontmatter_value(val: &Value) -> EngineResult<()> {
    match val {
        Value::String(s) => {
            if s.len() > FRONTMATTER_VALUE_MAX {
                return Err(EngineError::invalid_input(format!(
                    "frontmatter: string value too long (max {FRONTMATTER_VALUE_MAX} chars)"
                )));
            }
        }
        Value::Array(arr) => {
            if arr.len() > 32 {
                return Err(EngineError::invalid_input(
                    "frontmatter: array too long (max 32 items)",
                ));
            }
            for item in arr {
                match item {
                    Value::String(s) if s.len() <= FRONTMATTER_VALUE_MAX => {}
                    Value::String(_) => {
                        return Err(EngineError::invalid_input(format!(
                            "frontmatter: array item string too long (max {FRONTMATTER_VALUE_MAX} chars)"
                        )))
                    }
                    _ => {
                        return Err(EngineError::invalid_input(
                            "frontmatter: array items must be strings",
                        ))
                    }
                }
            }
        }
        Value::Number(_) | Value::Bool(_) | Value::Null => {}
        Value::Object(_) => {
            return Err(EngineError::invalid_input(
                "frontmatter: nested objects are not allowed",
            ))
        }
    }
    Ok(())
}

/// The longest single frontmatter value the index accepts. This was 2048 in
/// the hosted era, a request-abuse bound for values written by strangers' MCP
/// clients. Files-first made the same bound an import breaker: a real vault
/// carries frontmatter the user wrote themselves -- a project home note whose
/// `next:` field is a 37,000-character narrative -- and rejecting it did not
/// reject one note, it aborted the whole reconcile at the first file that
/// crossed the line, silently dropping everything alphabetically after it.
/// 64 KiB still bounds what an agent can push through a proposal while fitting
/// anything a person actually writes in a property.
const FRONTMATTER_VALUE_MAX: usize = 65_536;

/// A frontmatter key must be 1-64 chars, start with an ASCII letter or `_`
/// (the latter for the reserved `_legacy` carry-over), and otherwise contain
/// only letters, digits, `_`, `-`, or spaces. Hyphens and spaces are permitted
/// so notes imported from other markdown tools keep their property names
/// (e.g. `created-at`, `cover image`) verbatim rather than being rejected; the
/// rule stays strict enough to keep keys routing-safe and free of control
/// characters. Leading/trailing spaces are not allowed.
fn validate_frontmatter_key(key: &str) -> EngineResult<()> {
    if key.is_empty() || key.len() > 64 {
        return Err(EngineError::invalid_input(
            "frontmatter: key length must be 1-64 chars",
        ));
    }
    if key.starts_with(' ') || key.ends_with(' ') {
        return Err(EngineError::invalid_input(
            "frontmatter: key may not start or end with a space",
        ));
    }
    let mut chars = key.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphabetic() || c == '_' => {}
        _ => {
            return Err(EngineError::invalid_input(
                "frontmatter: key must start with an ASCII letter or underscore",
            ))
        }
    }
    if !chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == ' ') {
        return Err(EngineError::invalid_input(
            "frontmatter: key may only contain letters, digits, underscores, hyphens, and spaces",
        ));
    }
    Ok(())
}

/// Validate a frontmatter map: a JSON object whose keys and values each pass
/// their own rule.
pub fn validate_frontmatter(fm: &Value) -> EngineResult<()> {
    let obj = fm
        .as_object()
        .ok_or_else(|| EngineError::invalid_input("frontmatter must be a JSON object"))?;
    for (key, val) in obj {
        validate_frontmatter_key(key)?;
        validate_frontmatter_value(val)?;
    }
    Ok(())
}

/// Validate a note structure: a JSON object with a bounded `sections` array,
/// each section carrying a bounded `paragraphs` array.
pub fn validate_structure(s: &Value) -> EngineResult<()> {
    let obj = s
        .as_object()
        .ok_or_else(|| EngineError::invalid_input("structure must be a JSON object"))?;
    let sections = obj
        .get("sections")
        .and_then(Value::as_array)
        .ok_or_else(|| EngineError::invalid_input("structure.sections must be an array"))?;
    if sections.len() > 1024 {
        return Err(EngineError::invalid_input(
            "structure: too many sections (max 1024)",
        ));
    }
    for section in sections {
        let sec_obj = section.as_object().ok_or_else(|| {
            EngineError::invalid_input("structure: each section must be a JSON object")
        })?;
        let paras = sec_obj
            .get("paragraphs")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                EngineError::invalid_input("structure: section.paragraphs must be an array")
            })?;
        if paras.len() > 4096 {
            return Err(EngineError::invalid_input(
                "structure: too many paragraphs in a section (max 4096)",
            ));
        }
    }
    Ok(())
}

/// Validate a client-supplied ID: alphanumeric plus `_` and `-`, 1–64 chars.
/// `field` names the offending input in the error message.
pub fn validate_client_id(id: &str, field: &str) -> EngineResult<()> {
    if id.is_empty() || id.len() > 64 {
        return Err(EngineError::invalid_input(format!(
            "{field} length out of range (1–64)"
        )));
    }
    if !id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err(EngineError::invalid_input(format!(
            "{field} contains invalid characters (alphanumeric, '_', '-' only)"
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_accepts_and_rejects() {
        assert!(validate_path(None).is_ok());
        assert!(validate_path(Some("projects/alpha/note")).is_ok());
        for bad in ["/leading", "trailing/", "a//b", "a/../b", "a/./b"] {
            assert!(validate_path(Some(bad)).is_err(), "should reject {bad:?}");
        }
        assert!(validate_path(Some(&"x".repeat(513))).is_err());
        assert!(validate_path(Some("has\u{0001}control")).is_err());
    }

    #[test]
    fn frontmatter_key_accepts_modeled_and_imported_keys() {
        for key in [
            "project",
            "related",
            "date",
            "_legacy",
            "created-at",
            "cover image",
            "tag_1",
        ] {
            assert!(
                validate_frontmatter_key(key).is_ok(),
                "should accept {key:?}"
            );
        }
    }

    #[test]
    fn frontmatter_key_rejects_unsafe_keys() {
        for key in [
            "",
            " leading",
            "trailing ",
            "1starts-with-digit",
            "-starts-with-hyphen",
            "has.dot",
            "has/slash",
            "emoji🙂",
            &"x".repeat(65),
        ] {
            assert!(
                validate_frontmatter_key(key).is_err(),
                "should reject {key:?}"
            );
        }
    }

    #[test]
    fn validate_frontmatter_accepts_hyphenated_keys_with_values() {
        let fm = serde_json::json!({
            "created-at": "2026-06-19",
            "cssclasses": ["wide", "two-col"],
            "_legacy": "{\"old\":\"x\"}"
        });
        assert!(validate_frontmatter(&fm).is_ok());
    }

    #[test]
    fn frontmatter_rejects_nested_objects_and_oversized() {
        assert!(validate_frontmatter(&serde_json::json!({"k": {"nested": 1}})).is_err());
        // 2048 was the hosted-era bound; a real vault's frontmatter carries a
        // 37,000-character narrative. The bound now sits at 64 KiB.
        assert!(validate_frontmatter(&serde_json::json!({"k": "x".repeat(65_537)})).is_err());
        assert!(validate_frontmatter(&serde_json::json!({"k": "x".repeat(65_536)})).is_ok());
        assert!(validate_frontmatter(&serde_json::json!("not an object")).is_err());
    }

    #[test]
    fn structure_bounds() {
        assert!(validate_structure(&serde_json::json!({"sections": []})).is_ok());
        assert!(validate_structure(&serde_json::json!({})).is_err());
        assert!(validate_structure(&serde_json::json!({"sections": [{}]})).is_err());
        assert!(validate_structure(&serde_json::json!({"sections": [{"paragraphs": []}]})).is_ok());
    }

    #[test]
    fn client_id_rules() {
        assert!(validate_client_id("note_ABC-123", "note_id").is_ok());
        assert!(validate_client_id("", "note_id").is_err());
        assert!(validate_client_id(&"x".repeat(65), "note_id").is_err());
        assert!(validate_client_id("has space", "note_id").is_err());
        assert!(validate_client_id("has/slash", "note_id").is_err());
    }
}
