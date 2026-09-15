//! Rust port of the section extraction logic from
//! `apps/shell/src/lib/notes/sections.ts`.
//!
//! Sections are runs of lines delimited by H1/H2 headings.  A leading block
//! with no heading and no content is dropped (preamble strip), matching the
//! TypeScript reference so section indices align with `NoteStructure`.

use serde::Deserialize;

#[derive(Debug, Deserialize)]
pub struct NoteStructure {
    pub sections: Vec<SectionEntry>,
}

#[derive(Debug, Deserialize)]
pub struct SectionEntry {
    pub id: String,
    pub heading: String,
}

/// Return the markdown text of the section whose `id` matches `section_id`,
/// or `None` if the structure is absent, the id is not found, or the
/// section index would be out of range.
pub fn extract_section(
    body: &str,
    section_id: &str,
    structure: Option<&NoteStructure>,
) -> Option<String> {
    let structure = structure?;
    let idx = structure.sections.iter().position(|s| s.id == section_id)?;

    let lines: Vec<&str> = body.lines().collect();
    let ranges = section_line_ranges(&lines);
    let range = ranges.get(idx)?;

    // Drift guard: verify the heading at the computed range matches what the
    // structure says it should be.
    let expected = &structure.sections[idx].heading;
    if !heading_at_line_matches(lines.get(range.start).copied().unwrap_or(""), expected) {
        return None;
    }

    let text = lines[range.start..range.end].join("\n");
    // Trim trailing newlines (matches TypeScript .replace(/\n+$/, "")).
    Some(text.trim_end_matches('\n').to_string())
}

// ── internals ────────────────────────────────────────────────────────────────

struct LineRange {
    start: usize,
    end: usize,
    has_content: bool,
}

/// Split `lines` into section spans, matching `sectionLineRangesFromLines`.
fn section_line_ranges(lines: &[&str]) -> Vec<LineRange> {
    let heading_pat = |line: &str| {
        let trimmed = line.trim_start_matches('#');
        trimmed.len() < line.len() && (line.len() - trimmed.len()) <= 2 && trimmed.starts_with(' ')
    };

    let mut spans: Vec<LineRange> = Vec::new();
    let mut cursor = LineRange {
        start: 0,
        end: 0,
        has_content: false,
    };

    for (i, &line) in lines.iter().enumerate() {
        if heading_pat(line) {
            cursor.end = i;
            spans.push(cursor);
            cursor = LineRange {
                start: i,
                end: i,
                has_content: true,
            };
        } else if !line.trim().is_empty() {
            cursor.has_content = true;
        }
    }
    cursor.end = lines.len();
    spans.push(cursor);

    // Drop leading empty preamble (no heading, no content).
    if spans.first().is_some_and(|s| !s.has_content) {
        spans.remove(0);
    }
    spans
}

/// `true` iff `line` is consistent with `expected_heading` for a structure
/// section (case-insensitive, whitespace-normalised heading text comparison).
fn heading_at_line_matches(line: &str, expected_heading: &str) -> bool {
    let hashes: &str = line.trim_end_matches(|c: char| c != '#').trim();
    // Find how many leading `#` chars there are.
    let hash_count = line.chars().take_while(|&c| c == '#').count();
    if hash_count == 0 || hash_count > 2 {
        // Not a heading line.  For preamble sections (empty expected_heading)
        // this is the expected case.
        return expected_heading.is_empty();
    }
    let captured = line[hash_count..].trim();
    let _ = hashes; // suppress unused warning
    normalize(captured) == normalize(expected_heading)
}

fn normalize(s: &str) -> String {
    s.to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

// ── tests ───────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    fn structure(ids_and_headings: &[(&str, &str)]) -> NoteStructure {
        NoteStructure {
            sections: ids_and_headings
                .iter()
                .map(|(id, h)| SectionEntry {
                    id: id.to_string(),
                    heading: h.to_string(),
                })
                .collect(),
        }
    }

    #[test]
    fn extracts_first_section() {
        let body = "# Intro\nHello world\n\n## Details\nMore content";
        let s = structure(&[("s1", "Intro"), ("s2", "Details")]);
        let result = extract_section(body, "s1", Some(&s)).unwrap();
        assert!(result.starts_with("# Intro"));
        assert!(result.contains("Hello world"));
        assert!(!result.contains("Details"));
    }

    #[test]
    fn extracts_second_section() {
        let body = "# Intro\nHello\n\n## Details\nMore";
        let s = structure(&[("s1", "Intro"), ("s2", "Details")]);
        let result = extract_section(body, "s2", Some(&s)).unwrap();
        assert!(result.starts_with("## Details"));
        assert!(!result.contains("# Intro"));
    }

    #[test]
    fn unknown_section_id_returns_none() {
        let body = "# Intro\nHello";
        let s = structure(&[("s1", "Intro")]);
        assert!(extract_section(body, "unknown", Some(&s)).is_none());
    }

    #[test]
    fn none_structure_returns_none() {
        assert!(extract_section("# Heading\nBody", "s1", None).is_none());
    }

    #[test]
    fn preamble_content_without_heading_is_first_section() {
        let body = "Preamble content\n\n# Heading";
        let s = structure(&[("s0", ""), ("s1", "Heading")]);
        let preamble = extract_section(body, "s0", Some(&s)).unwrap();
        assert!(preamble.contains("Preamble"));
        assert!(!preamble.contains("Heading"));
    }
}
