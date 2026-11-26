//! Frontmatter an agent proposes for a note it edits.
//!
//! The agent sends the whole new map, as it sends the whole new body. What it
//! means is narrower: the keys it changed from the map it read. Only those are
//! applied, onto the note's frontmatter as it is when the change lands, and a
//! key the person changed after the agent read it is never written over.

use serde::Serialize;
use serde_json::{Map, Value};

pub type Frontmatter = Map<String, Value>;

/// The longest text a value (or a list item) may hold, in UTF-8 bytes.
const VALUE_MAX_BYTES: usize = 65_536;
/// The most items a list may hold.
const LIST_MAX_ITEMS: usize = 32;
/// The longest key, in characters.
const KEY_MAX_CHARS: usize = 64;

/// One key the agent changed: its value as the agent read it and as it
/// proposes it. `None` is a key that was not there, or that it removes; a
/// present `null` is `Some(Value::Null)`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Change {
    pub key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to: Option<Value>,
}

/// Why the web app would refuse `key`, or `None`: 1 to 64 characters, starting
/// with a letter or `_`, then letters, digits, `_`, `-` or spaces, with no
/// space at the end.
fn key_error(key: &str) -> Option<String> {
    let chars: Vec<char> = key.chars().collect();
    let usable = !chars.is_empty()
        && chars.len() <= KEY_MAX_CHARS
        && (chars[0].is_ascii_alphabetic() || chars[0] == '_')
        && chars
            .iter()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | ' '))
        && chars.last() != Some(&' ');
    (!usable).then(|| format!("\"{key}\" isn't a usable frontmatter key."))
}

/// Why the web app would refuse `value` under `key`, or `None`.
fn value_error(key: &str, value: &Value) -> Option<String> {
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) => None,
        Value::String(s) if s.len() > VALUE_MAX_BYTES => Some(format!(
            "\"{key}\" is longer than the 64 KB a value can hold."
        )),
        Value::String(_) => None,
        Value::Array(items) if items.len() > LIST_MAX_ITEMS => {
            Some(format!("\"{key}\" has more than {LIST_MAX_ITEMS} items."))
        }
        Value::Array(items) if !items.iter().all(Value::is_string) => {
            Some(format!("\"{key}\" is a list, and list items must be text."))
        }
        Value::Array(items)
            if items
                .iter()
                .any(|i| i.as_str().is_some_and(|s| s.len() > VALUE_MAX_BYTES)) =>
        {
            Some(format!(
                "\"{key}\" has an item longer than the 64 KB a value can hold."
            ))
        }
        Value::Array(_) => None,
        Value::Object(_) => Some(format!(
            "\"{key}\" holds a nested value, which isn't supported."
        )),
    }
}

/// Refuse frontmatter the web app would refuse: the same rules its own check
/// applies to an agent's proposal, so a change that lands here opens there.
pub fn check(frontmatter: &Frontmatter) -> Result<(), String> {
    for (key, value) in frontmatter {
        if let Some(why) = key_error(key).or_else(|| value_error(key, value)) {
            return Err(why);
        }
    }
    Ok(())
}

/// The keys `next` changes from `base`: added, changed or removed, by key.
pub fn changes(base: &Frontmatter, next: &Frontmatter) -> Vec<Change> {
    let mut keys: Vec<&String> = base.keys().chain(next.keys()).collect();
    keys.sort();
    keys.dedup();
    keys.into_iter()
        .filter(|k| base.get(*k) != next.get(*k))
        .map(|k| Change {
            key: k.clone(),
            from: base.get(k).cloned(),
            to: next.get(k).cloned(),
        })
        .collect()
}

/// `current` with `changes` applied, or the keys among them the person changed
/// since the agent read the note (their value is neither the one it read nor,
/// already, the one it proposes). Every key the changes do not name stays as
/// it is.
pub fn apply(current: &Frontmatter, changes: &[Change]) -> Result<Frontmatter, Vec<String>> {
    let moved: Vec<String> = changes
        .iter()
        .filter(|c| {
            let now = current.get(&c.key);
            now != c.from.as_ref() && now != c.to.as_ref()
        })
        .map(|c| c.key.clone())
        .collect();
    if !moved.is_empty() {
        return Err(moved);
    }
    let mut out = current.clone();
    for c in changes {
        match &c.to {
            Some(v) => out.insert(c.key.clone(), v.clone()),
            // Shift, not swap: the keys after it keep their order.
            None => out.shift_remove(&c.key),
        };
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;
    use serde_json::json;

    fn map(v: Value) -> Frontmatter {
        v.as_object().expect("an object").clone()
    }

    /// The web app reads the same cases, so the two checks cannot drift.
    #[test]
    fn the_check_matches_the_shared_cases() {
        #[derive(Deserialize)]
        struct Long {
            key: String,
            unit: String,
            times: usize,
            #[serde(default)]
            in_list: bool,
        }
        #[derive(Deserialize)]
        struct Case {
            name: String,
            frontmatter: Frontmatter,
            #[serde(default)]
            long: Option<Long>,
            ok: bool,
        }
        #[derive(Deserialize)]
        struct Cases {
            cases: Vec<Case>,
        }
        let raw = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../fixtures/frontmatter-cases.json"
        ));
        let cases: Cases = serde_json::from_str(raw).expect("fixture parses");
        assert!(!cases.cases.is_empty());
        for mut case in cases.cases {
            if let Some(long) = case.long {
                let text = long.unit.repeat(long.times);
                let value = if long.in_list {
                    json!([text])
                } else {
                    json!(text)
                };
                case.frontmatter.insert(long.key, value);
            }
            assert_eq!(check(&case.frontmatter).is_ok(), case.ok, "{}", case.name);
        }
    }

    #[test]
    fn only_the_keys_that_differ_are_changes() {
        let base = map(json!({ "status": "draft", "tags": ["a"], "gone": 1, "same": "x" }));
        let next = map(json!({ "status": "done", "tags": ["a"], "new": null, "same": "x" }));
        assert_eq!(
            changes(&base, &next),
            vec![
                Change {
                    key: "gone".into(),
                    from: Some(json!(1)),
                    to: None
                },
                Change {
                    key: "new".into(),
                    from: None,
                    to: Some(Value::Null)
                },
                Change {
                    key: "status".into(),
                    from: Some(json!("draft")),
                    to: Some(json!("done"))
                },
            ]
        );
        assert!(changes(&base, &base).is_empty());
    }

    /// Absent and null are different: one is serialised by leaving it out.
    #[test]
    fn a_change_says_absent_by_leaving_the_side_out() {
        let added = Change {
            key: "k".into(),
            from: None,
            to: Some(Value::Null),
        };
        assert_eq!(
            serde_json::to_value(&added).unwrap(),
            json!({ "key": "k", "to": null })
        );
    }

    #[test]
    fn a_change_lands_on_the_current_map_and_leaves_the_rest() {
        let base = map(json!({ "status": "draft", "updated": "2026-11-23" }));
        let next = map(json!({ "status": "done", "updated": "2026-11-25" }));
        // The person added a key since the agent read the note.
        let current = map(json!({ "status": "draft", "updated": "2026-11-23", "next": "ship" }));
        assert_eq!(
            apply(&current, &changes(&base, &next)),
            Ok(map(
                json!({ "status": "done", "updated": "2026-11-25", "next": "ship" })
            ))
        );
    }

    #[test]
    fn a_key_the_person_changed_since_the_read_is_not_written_over() {
        let base = map(json!({ "status": "draft", "next": "a" }));
        let next = map(json!({ "status": "done", "next": "a" }));
        let current = map(json!({ "status": "blocked", "next": "a" }));
        assert_eq!(
            apply(&current, &changes(&base, &next)),
            Err(vec!["status".to_string()])
        );
        // One the person removed counts too, and so does one they added that
        // the agent also adds.
        let gone = map(json!({ "next": "a" }));
        assert_eq!(
            apply(&gone, &changes(&base, &next)),
            Err(vec!["status".to_string()])
        );
        let added = changes(&map(json!({})), &map(json!({ "owner": "agent" })));
        assert_eq!(
            apply(&map(json!({ "owner": "me" })), &added),
            Err(vec!["owner".to_string()])
        );
    }

    /// Writing a value over itself changes nothing, so it is no conflict.
    #[test]
    fn a_key_the_person_already_set_to_the_agents_value_is_no_conflict() {
        let base = map(json!({ "status": "draft" }));
        let next = map(json!({ "status": "done" }));
        let current = map(json!({ "status": "done" }));
        assert_eq!(apply(&current, &changes(&base, &next)), Ok(current.clone()));
    }

    #[test]
    fn a_removal_removes() {
        let base = map(json!({ "status": "draft", "stale": true }));
        let next = map(json!({ "status": "draft" }));
        assert_eq!(
            apply(&base, &changes(&base, &next)),
            Ok(map(json!({ "status": "draft" })))
        );
    }
}
