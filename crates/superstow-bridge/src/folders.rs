//! The `list_folders` tool: the folders shared with agents, one level at a
//! time, each with its level and how many shared notes it holds.
//!
//! Built only from what the bridge already holds: the shared notes' sealed
//! paths and the sealed folder rules. A folder is listed only when the rules
//! share or trust it, so a private folder is never an entry, and every count
//! is of shared notes, so none says anything of a private note.

use std::collections::{BTreeMap, HashSet};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::vault::{FolderLevels, Note, VaultError};

/// Where a page of folders ended: the last folder it listed, so a folder
/// shared or unshared between pages neither repeats one nor skips one. Named,
/// so a `list_notes` cursor (a path and id) is not read as one.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Cursor {
    folder_after: String,
}

fn cursor_for(folder: &str) -> String {
    let cursor = Cursor {
        folder_after: folder.to_string(),
    };
    URL_SAFE_NO_PAD.encode(serde_json::to_vec(&cursor).expect("serialises"))
}

/// Read the cursor the agent passed back, if any (null or empty is none). One
/// this tool did not give is refused rather than read as the first page.
pub fn cursor(given: Option<&Value>) -> Result<Option<String>, VaultError> {
    let given = match given {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::String(c)) if c.trim().is_empty() => return Ok(None),
        Some(given) => given,
    };
    given
        .as_str()
        .and_then(|c| URL_SAFE_NO_PAD.decode(c.trim()).ok())
        .and_then(|bytes| serde_json::from_slice::<Cursor>(&bytes).ok())
        .map(|c| Some(c.folder_after))
        .ok_or_else(|| {
            VaultError::Invalid(
                "That cursor is not one list_folders gave. Leave cursor out to start from the \
                 first page."
                    .into(),
            )
        })
}

/// The folders above `path`, outermost first: `a/b/c` gives `a`, then `a/b`.
fn parents(path: &str) -> impl Iterator<Item = &str> {
    path.match_indices('/')
        .map(|(i, _)| &path[..i])
        .filter(|p| !p.is_empty())
}

/// Whether `path` is `folder` or lies below it, as `list_notes` filters.
fn at_or_under(path: &str, folder: &str) -> bool {
    path.strip_prefix(folder)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

/// Whether a level lets an agent see the folder.
fn is_open(level: &str) -> bool {
    level == "shared" || level == "trusted"
}

fn count(n: usize, what: &str) -> String {
    if n == 1 {
        format!("1 {what}")
    } else {
        format!("{n} {what}s")
    }
}

/// A folder an agent may see.
struct Folder {
    level: String,
    /// Shared notes at or below it: what `list_notes` with it as the folder
    /// would list.
    notes: usize,
    /// Shared folders directly below it, with no other shared folder between.
    subfolders: usize,
}

/// One page of the shared folders directly below `under` (the top when
/// `None`): those with no other shared folder between `under` and them. A
/// shared folder inside one that is not shared is listed by its whole path,
/// as `list_notes` names its notes; the folder above it is not an entry. An
/// empty one there is left out until a shared note names that path.
pub fn list(
    notes: &[Note],
    levels: &FolderLevels,
    under: Option<&str>,
    after: Option<&str>,
    limit: usize,
) -> String {
    let paths: Vec<&str> = notes.iter().filter_map(|n| n.path.as_deref()).collect();

    // Every folder an agent may see: one a rule shares or trusts (holding a
    // shared note or not yet), and each folder above a shared note that the
    // rules share or trust. Private rules are never candidates.
    let mut folders: BTreeMap<&str, Folder> = BTreeMap::new();
    for path in levels.open().chain(paths.iter().flat_map(|p| parents(p))) {
        if folders.contains_key(path) {
            continue;
        }
        let level = levels.level(path);
        if is_open(&level) {
            let folder = Folder {
                level,
                notes: 0,
                subfolders: 0,
            };
            folders.insert(path, folder);
        }
    }
    for path in &paths {
        for at in parents(path).chain([*path]) {
            if let Some(folder) = folders.get_mut(at) {
                folder.notes += 1;
            }
        }
    }
    // A folder known only from a rule, with no shared note in it yet, would
    // name each folder above it. Leave it out when one of those is not open
    // and no shared note's path names it already, so a private folder's name
    // is told only where `list_notes` already tells it.
    let named: HashSet<&str> = paths.iter().flat_map(|p| parents(p)).collect();
    folders.retain(|path, folder| {
        folder.notes > 0 || parents(path).all(|p| named.contains(p) || is_open(&levels.level(p)))
    });
    // Each folder's nearest shared folder above it, if any.
    let nearest: Vec<(&str, Option<&str>)> = folders
        .keys()
        .map(|&f| (f, parents(f).filter(|p| folders.contains_key(p)).last()))
        .collect();
    for parent in nearest.iter().filter_map(|(_, parent)| *parent) {
        if let Some(folder) = folders.get_mut(parent) {
            folder.subfolders += 1;
        }
    }

    let below = |path: &str| under.is_none_or(|u| path != u && at_or_under(path, u));
    let children: Vec<&str> = nearest
        .iter()
        .filter(|(f, parent)| below(f) && !parent.is_some_and(below))
        .map(|(f, _)| *f)
        .collect();
    let here = under.map_or(notes.len(), |u| {
        paths.iter().filter(|p| at_or_under(p, u)).count()
    });
    let in_children: usize = children.iter().map(|c| folders[c].notes).sum();
    let outside = here.saturating_sub(in_children);

    let total = children.len();
    let start = after.map_or(0, |a| children.partition_point(|c| *c <= a));
    let page = &children[start.min(total)..total.min(start.saturating_add(limit))];

    let mut blocks = Vec::new();
    let header = under.and_then(|u| folders.get(u).map(|f| (u, f)));
    if let Some((u, folder)) = header {
        blocks.push(format!(
            "{u}: {}, {}.",
            folder.level,
            count(folder.notes, "note")
        ));
    }
    if children.is_empty() {
        blocks.push(match (under, header.is_some() || here > 0) {
            (None, false) => "No shared folders or notes here. The user shares notes and \
                              folders from the superstow web app."
                .into(),
            (Some(u), false) => format!("No shared folders or notes under {u}."),
            (None, true) => "No shared folders.".into(),
            (Some(u), true) => format!("No shared folders under {u}."),
        });
    } else if page.is_empty() {
        blocks.push(format!(
            "Nothing after that cursor: the list ended at {}.",
            count(total, "folder")
        ));
    } else {
        let lines: Vec<String> = page
            .iter()
            .map(|path| {
                let folder = &folders[path];
                let below = match folder.subfolders {
                    0 => String::new(),
                    n => format!(", {}", count(n, "subfolder")),
                };
                format!(
                    "{path}  ({}, {}{below})",
                    folder.level,
                    count(folder.notes, "note")
                )
            })
            .collect();
        blocks.push(lines.join("\n"));
    }

    let mut footer = Vec::new();
    match outside {
        0 => {}
        1 => footer
            .push("1 shared note here is not in a folder listed: list_notes shows it.".to_string()),
        n => footer.push(format!(
            "{n} shared notes here are not in a folder listed: list_notes shows them."
        )),
    }
    let (first, last) = (start + 1, start + page.len());
    match page.last() {
        None => {}
        Some(end) if last < total => footer.push(format!(
            "Cut off: folders {first}-{last} of {total} shown. For the next page, call \
             list_folders again with the same folder and cursor set to next_cursor.\n\
             next_cursor: {}",
            cursor_for(end)
        )),
        Some(_) => footer.push(format!(
            "End of the list: folders {first}-{last} of {total}."
        )),
    }
    if !footer.is_empty() {
        blocks.push(footer.join("\n"));
    }
    blocks.join("\n\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Map};

    fn notes(paths: &[Option<&str>]) -> Vec<Note> {
        let mut notes: Vec<Note> = paths
            .iter()
            .enumerate()
            .map(|(i, path)| Note {
                note_id: format!("n{i}"),
                path: path.map(str::to_string),
                frontmatter: Map::new(),
                access: "shared".into(),
            })
            .collect();
        notes.sort_by(|a, b| (&a.path, &a.note_id).cmp(&(&b.path, &b.note_id)));
        notes
    }

    /// A vault with a trusted inbox (one subfolder narrowed to shared), a
    /// shared work folder with a private carve-out that holds one note
    /// shared on its own, a shared folder nested in an unshared one, an empty
    /// trusted folder, and notes outside any shared folder.
    fn vault() -> (Vec<Note>, FolderLevels) {
        let notes = notes(&[
            Some("inbox/a"),
            Some("inbox/b"),
            Some("inbox/careful/c"),
            Some("work/plan"),
            Some("work/salaries/raise-letter"),
            Some("work/salaries/bands/2026"),
            Some("personal/public/recipes/soup"),
            Some("diary/one-shared-day"),
            Some("top-level-note"),
            None,
        ]);
        let levels = FolderLevels::of(&[
            ("inbox", "trusted"),
            ("inbox/careful", "shared"),
            ("work", "shared"),
            ("work/salaries", "private"),
            ("work/salaries/bands", "shared"),
            ("work/secret-project", "private"),
            ("personal/public", "shared"),
            ("drafts", "trusted"),
        ]);
        (notes, levels)
    }

    fn top() -> String {
        let (notes, levels) = vault();
        list(&notes, &levels, None, None, 50)
    }

    #[test]
    fn the_top_level_lists_each_shared_folder_with_its_level_and_counts() {
        assert_eq!(
            top(),
            "drafts  (trusted, 0 notes)\n\
             inbox  (trusted, 3 notes, 1 subfolder)\n\
             personal/public  (shared, 1 note, 1 subfolder)\n\
             work  (shared, 3 notes, 1 subfolder)\n\
             \n\
             3 shared notes here are not in a folder listed: list_notes shows them.\n\
             End of the list: folders 1-4 of 4."
        );
    }

    /// A private folder is never an entry, nor named by a private rule, even
    /// with a note shared on its own inside it or a shared folder below it.
    #[test]
    fn a_private_folder_is_never_listed() {
        let text = top();
        assert!(!text.contains("secret-project"), "{text}");
        assert!(!text.contains("diary"), "{text}");
        let (notes, levels) = vault();
        let work = list(&notes, &levels, Some("work"), None, 50);
        assert!(!work.contains("secret-project"), "{work}");
        assert!(
            !work.lines().any(|l| l.starts_with("work/salaries  ")),
            "{work}"
        );
    }

    #[test]
    fn a_folder_lists_the_shared_folders_directly_below_it() {
        let (notes, levels) = vault();
        assert_eq!(
            list(&notes, &levels, Some("work"), None, 50),
            "work: shared, 3 notes.\n\
             \n\
             work/salaries/bands  (shared, 1 note)\n\
             \n\
             2 shared notes here are not in a folder listed: list_notes shows them.\n\
             End of the list: folders 1-1 of 1."
        );
        assert_eq!(
            list(&notes, &levels, Some("inbox"), None, 50),
            "inbox: trusted, 3 notes.\n\
             \n\
             inbox/careful  (shared, 1 note)\n\
             \n\
             2 shared notes here are not in a folder listed: list_notes shows them.\n\
             End of the list: folders 1-1 of 1."
        );
    }

    /// A shared folder with no shared note in it yet would name the folder
    /// above it. When that folder is private and no shared note's path names
    /// it already, the empty folder is left out, so the private name is not
    /// told. Once a shared note shows the path, the folder is listed.
    #[test]
    fn an_empty_shared_folder_does_not_name_a_private_one_above_it() {
        let notes = notes(&[Some("work/plan"), Some("work/open/bands/2026")]);
        let levels = FolderLevels::of(&[
            ("work", "shared"),
            ("work/salaries", "private"),
            ("work/salaries/empty", "shared"),
            ("work/open", "private"),
            ("work/open/bands", "shared"),
            ("work/open/bands/next-year", "trusted"),
            ("hidden-parent/empty", "shared"),
            ("drafts", "trusted"),
        ]);
        let top = list(&notes, &levels, None, None, 50);
        assert_eq!(
            top,
            "drafts  (trusted, 0 notes)\n\
             work  (shared, 2 notes, 1 subfolder)\n\
             \n\
             End of the list: folders 1-2 of 2."
        );
        assert!(!top.contains("hidden-parent"), "{top}");
        let work = list(&notes, &levels, Some("work"), None, 50);
        assert_eq!(
            work,
            "work: shared, 2 notes.\n\
             \n\
             work/open/bands  (shared, 1 note, 1 subfolder)\n\
             \n\
             1 shared note here is not in a folder listed: list_notes shows it.\n\
             End of the list: folders 1-1 of 1."
        );
        assert!(!work.contains("salaries"), "{work}");
        assert_eq!(
            list(&notes, &levels, Some("work/open/bands"), None, 50),
            "work/open/bands: shared, 1 note.\n\
             \n\
             work/open/bands/next-year  (trusted, 0 notes)\n\
             \n\
             1 shared note here is not in a folder listed: list_notes shows it.\n\
             End of the list: folders 1-1 of 1."
        );
    }

    /// Asking below a private folder answers as for one that does not exist:
    /// nothing says it is there.
    #[test]
    fn a_private_folder_answers_as_a_missing_one_does() {
        let (notes, levels) = vault();
        let private = list(&notes, &levels, Some("work/secret-project"), None, 50);
        let missing = list(&notes, &levels, Some("work/no-such-folder"), None, 50);
        assert_eq!(
            private.replace("secret-project", "X"),
            missing.replace("no-such-folder", "X")
        );
        assert_eq!(
            missing,
            "No shared folders or notes under work/no-such-folder."
        );
    }

    /// Below a folder that is not shared itself, the shared folders and
    /// notes in it are still listed, without a level for the folder.
    #[test]
    fn below_an_unshared_folder_its_shared_parts_are_listed() {
        let (notes, levels) = vault();
        assert_eq!(
            list(&notes, &levels, Some("diary"), None, 50),
            "No shared folders under diary.\n\
             \n\
             1 shared note here is not in a folder listed: list_notes shows it."
        );
        assert_eq!(
            list(&notes, &levels, Some("work/salaries"), None, 50),
            "work/salaries/bands  (shared, 1 note)\n\
             \n\
             1 shared note here is not in a folder listed: list_notes shows it.\n\
             End of the list: folders 1-1 of 1."
        );
    }

    /// A long level is paged by a cursor that marks the last folder shown,
    /// so a folder added between pages neither repeats nor skips one.
    #[test]
    fn a_long_level_pages_on_by_cursor() {
        let (notes, levels) = vault();
        let first = list(&notes, &levels, None, None, 3);
        assert!(
            first.contains(
                "Cut off: folders 1-3 of 4 shown. For the next page, call list_folders again \
                 with the same folder and cursor set to next_cursor.\nnext_cursor: "
            ),
            "{first}"
        );
        assert!(!first.contains("work  ("), "{first}");
        let next = first
            .lines()
            .find_map(|l| l.strip_prefix("next_cursor: "))
            .expect("a cursor");
        let after = cursor(Some(&json!(next))).expect("ours").expect("given");
        // A folder shared between pages, ahead of the cursor.
        let levels_now = FolderLevels::of(&[
            ("archive", "shared"),
            ("drafts", "trusted"),
            ("inbox", "trusted"),
            ("personal/public", "shared"),
            ("work", "shared"),
        ]);
        let second = list(&notes, &levels_now, None, Some(&after), 3);
        assert!(second.starts_with("work  (shared, 3 notes"), "{second}");
        assert!(
            second.ends_with("End of the list: folders 5-5 of 5."),
            "{second}"
        );
    }

    #[test]
    fn a_cursor_from_elsewhere_is_refused() {
        // A list_notes cursor (a path and id), or anything else.
        let notes_cursor = "WyJub3Rlcy9uMDAwMSIsIm4wMDAxIl0";
        for given in [json!(notes_cursor), json!("not a cursor"), json!(3)] {
            assert!(cursor(Some(&given)).is_err(), "{given}");
        }
        for none in [
            None,
            Some(&Value::Null),
            Some(&json!("")),
            Some(&json!("  ")),
        ] {
            assert_eq!(cursor(none).expect("none"), None);
        }
    }

    #[test]
    fn nothing_shared_says_where_sharing_is_done() {
        let text = list(&[], &FolderLevels::of(&[]), None, None, 50);
        assert_eq!(
            text,
            "No shared folders or notes here. The user shares notes and folders from the \
             superstow web app."
        );
    }
}
