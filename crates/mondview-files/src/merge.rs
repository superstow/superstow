//! Three-way merge for note bodies.
//!
//! Two things can change a note between one look and the next: the app, and
//! whatever else the user has open. When both have, the question is whether the
//! two changes can stand together. Usually they can -- people edit different
//! parts of a note -- and refusing every time would make the review loop
//! useless the moment anyone keeps another editor open.
//!
//! Line-based, and that is not a compromise on merging by section. Two edits to
//! different sections are two edits to different line ranges, which this
//! already merges cleanly; matching sections by heading only adds anything when
//! whole sections move, which is rarer than it is expensive to get right.
//!
//! When it cannot merge, it says so and hands back all three versions. It never
//! invents a resolution and, above all, never writes conflict markers into the
//! file: the file belongs to the user, markers would corrupt it for every other
//! tool that opens it, and a conflict is a thing to be shown and decided, not
//! smuggled into a note as text.

/// Above this many lines, the quadratic alignment is not worth running. A note
/// this size is a document, and a document that changed on both sides at once
/// is a conflict worth a human's attention anyway.
///
/// 2,000 rather than more because the alignment table is the product of the
/// two inputs: at the cap it is 4M cells, and cells are `u16` — LCS lengths
/// cannot exceed the shorter input — which keeps the worst-case transient at
/// 8 MB rather than the 64 MB a `u32` table at 4,000 would allocate on every
/// merge.
const MAX_LINES: usize = 2_000;

#[derive(Debug, Clone, PartialEq)]
pub enum Merge {
    /// The two changes stood together. Carries the merged text.
    Clean(String),
    /// They did not. Carries all three versions, for a person to choose from.
    Conflict {
        base: String,
        ours: String,
        theirs: String,
    },
}

/// Merge `ours` and `theirs`, both derived from `base`.
///
/// "Ours" is the change the app is making; "theirs" is what the file says now.
pub fn merge3(base: &str, ours: &str, theirs: &str) -> Merge {
    if ours == theirs {
        return Merge::Clean(ours.to_string());
    }
    if base == ours {
        return Merge::Clean(theirs.to_string());
    }
    if base == theirs {
        return Merge::Clean(ours.to_string());
    }

    let b: Vec<&str> = base.split('\n').collect();
    let o: Vec<&str> = ours.split('\n').collect();
    let t: Vec<&str> = theirs.split('\n').collect();

    if b.len().max(o.len()).max(t.len()) > MAX_LINES {
        return conflict(base, ours, theirs);
    }

    let ours_match = lcs_pairs(&b, &o);
    let theirs_match = lcs_pairs(&b, &t);

    // Base lines both sides kept: the fixed points a merge is built around.
    let mut anchors: Vec<(usize, usize, usize)> = Vec::new();
    let mut ti = theirs_match.iter().peekable();
    for &(bi, oi) in &ours_match {
        while ti.peek().is_some_and(|&&(tb, _)| tb < bi) {
            ti.next();
        }
        if let Some(&&(tb, tj)) = ti.peek() {
            if tb == bi {
                anchors.push((bi, oi, tj));
            }
        }
    }

    let mut merged: Vec<String> = Vec::new();
    let (mut bp, mut op, mut tp) = (0usize, 0usize, 0usize);

    for &(bi, oi, tj) in &anchors {
        match reconcile(&b[bp..bi], &o[op..oi], &t[tp..tj]) {
            Some(lines) => merged.extend(lines),
            None => return conflict(base, ours, theirs),
        }
        merged.push(b[bi].to_string());
        bp = bi + 1;
        op = oi + 1;
        tp = tj + 1;
    }

    match reconcile(&b[bp..], &o[op..], &t[tp..]) {
        Some(lines) => merged.extend(lines),
        None => return conflict(base, ours, theirs),
    }

    Merge::Clean(merged.join("\n"))
}

fn conflict(base: &str, ours: &str, theirs: &str) -> Merge {
    Merge::Conflict {
        base: base.to_string(),
        ours: ours.to_string(),
        theirs: theirs.to_string(),
    }
}

/// One region between two anchors. `None` when both sides changed it and did
/// not agree, which is the only case a person has to settle.
fn reconcile(base: &[&str], ours: &[&str], theirs: &[&str]) -> Option<Vec<String>> {
    let ours_touched = ours != base;
    let theirs_touched = theirs != base;
    match (ours_touched, theirs_touched) {
        (false, false) => Some(base.iter().map(|s| s.to_string()).collect()),
        (true, false) => Some(ours.iter().map(|s| s.to_string()).collect()),
        (false, true) => Some(theirs.iter().map(|s| s.to_string()).collect()),
        (true, true) if ours == theirs => Some(ours.iter().map(|s| s.to_string()).collect()),
        (true, true) => None,
    }
}

/// Longest common subsequence, as index pairs into the two inputs.
fn lcs_pairs(a: &[&str], b: &[&str]) -> Vec<(usize, usize)> {
    let (n, m) = (a.len(), b.len());
    let mut table = vec![0u16; (n + 1) * (m + 1)];
    let at = |i: usize, j: usize| i * (m + 1) + j;
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            table[at(i, j)] = if a[i] == b[j] {
                table[at(i + 1, j + 1)] + 1
            } else {
                table[at(i + 1, j)].max(table[at(i, j + 1)])
            };
        }
    }
    let mut pairs = Vec::new();
    let (mut i, mut j) = (0usize, 0usize);
    while i < n && j < m {
        if a[i] == b[j] {
            pairs.push((i, j));
            i += 1;
            j += 1;
        } else if table[at(i + 1, j)] >= table[at(i, j + 1)] {
            i += 1;
        } else {
            j += 1;
        }
    }
    pairs
}

#[cfg(test)]
mod tests {
    use super::*;

    fn clean(m: Merge) -> String {
        match m {
            Merge::Clean(text) => text,
            Merge::Conflict { .. } => panic!("expected a clean merge, got a conflict"),
        }
    }

    /// The case that makes the whole thing worth having: the user edited one
    /// part of a note in another editor while an agent proposed a change to
    /// another part. Both survive.
    #[test]
    fn edits_to_different_parts_both_land() {
        let base = "# Title\n\nfirst paragraph\n\n## Section\n\nsecond paragraph\n";
        let ours = "# Title\n\nfirst paragraph\n\n## Section\n\nsecond paragraph, revised\n";
        let theirs = "# Title\n\nfirst paragraph, revised\n\n## Section\n\nsecond paragraph\n";

        let merged = clean(merge3(base, ours, theirs));

        assert!(merged.contains("first paragraph, revised"), "{merged}");
        assert!(merged.contains("second paragraph, revised"), "{merged}");
    }

    #[test]
    fn a_change_on_one_side_only_is_taken() {
        let base = "a\nb\nc\n";
        assert_eq!(clean(merge3(base, base, "a\nB\nc\n")), "a\nB\nc\n");
        assert_eq!(clean(merge3(base, "a\nB\nc\n", base)), "a\nB\nc\n");
    }

    #[test]
    fn the_same_change_on_both_sides_is_not_a_conflict() {
        let base = "a\nb\nc\n";
        let both = "a\nB\nc\n";
        assert_eq!(clean(merge3(base, both, both)), both);
    }

    /// Both sides rewrote the same line differently. Nobody but the author can
    /// say which is right, so it is not guessed.
    #[test]
    fn two_different_edits_to_the_same_line_conflict() {
        let merged = merge3("a\nb\nc\n", "a\nours\nc\n", "a\ntheirs\nc\n");
        assert!(matches!(merged, Merge::Conflict { .. }), "{merged:?}");
    }

    /// A conflict hands back everything a person needs to decide, and nothing
    /// resembling a resolution.
    #[test]
    fn a_conflict_carries_all_three_versions() {
        match merge3("base\n", "ours\n", "theirs\n") {
            Merge::Conflict { base, ours, theirs } => {
                assert_eq!(
                    (base.as_str(), ours.as_str(), theirs.as_str()),
                    ("base\n", "ours\n", "theirs\n")
                );
            }
            other => panic!("expected a conflict, got {other:?}"),
        }
    }

    /// Conflict markers in a note would corrupt it for every other editor that
    /// opens it, so no output ever contains them.
    #[test]
    fn no_merge_result_ever_contains_conflict_markers() {
        let cases = [
            ("a\nb\n", "a\nx\n", "a\ny\n"),
            ("a\nb\nc\n", "a\nb2\nc\n", "a\nb\nc2\n"),
            ("", "ours", "theirs"),
        ];
        for (base, ours, theirs) in cases {
            let text = match merge3(base, ours, theirs) {
                Merge::Clean(t) => t,
                Merge::Conflict { .. } => continue,
            };
            for marker in ["<<<<", "====", ">>>>"] {
                assert!(!text.contains(marker), "{text}");
            }
        }
    }

    #[test]
    fn appending_on_both_sides_at_different_ends_merges() {
        let base = "middle\n";
        let ours = "start\nmiddle\n";
        let theirs = "middle\nend\n";
        assert_eq!(clean(merge3(base, ours, theirs)), "start\nmiddle\nend\n");
    }

    #[test]
    fn an_untouched_note_merges_to_itself() {
        let base = "unchanged\n";
        assert_eq!(clean(merge3(base, base, base)), base);
    }

    /// A document too large to align is reported as a conflict rather than
    /// silently taking one side.
    #[test]
    fn an_oversized_document_conflicts_rather_than_guessing() {
        let big = "line\n".repeat(MAX_LINES + 10);
        let ours = format!("{big}ours\n");
        let theirs = format!("{big}theirs\n");
        assert!(matches!(
            merge3(&big, &ours, &theirs),
            Merge::Conflict { .. }
        ));
    }
}
