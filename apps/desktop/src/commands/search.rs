//! Search that reaches inside notes.
//!
//! The shared FTS index covers `path`, `headings` and `frontmatter_text` —
//! plaintext routing metadata — and stops there, because on a server a note
//! body is ciphertext and there is nothing to index. That is not a limitation
//! of the search, it is the whole point of the encryption.
//!
//! A local client is the one place where the constraint lifts: the key is here,
//! so the body can be read. This unions the engine's metadata search with a
//! scan of decrypted bodies, which is the capability the hosted app cannot have.
//!
//! **Nothing is indexed to disk.** Bodies are decrypted, matched and dropped per
//! query. A persistent index would be a plaintext copy of the whole vault
//! sitting next to the encrypted one, which would quietly undo the at-rest
//! guarantee for a speed-up no local vault needs yet. If that ever changes it
//! belongs in memory, rebuilt per session — never in a file.

use mondview_engine::Engine;

use crate::commands::vault::NoteMetadata;
use crate::commands::CommandError;
use crate::keyholder::KeyHolder;

/// How many notes a body scan will decrypt before giving up.
///
/// A bound rather than a promise of completeness: decrypting is the expensive
/// part, and an unbounded scan on a large vault would freeze the search box.
/// The metadata half is unbounded and indexed, so common searches are unaffected.
const MAX_BODIES_SCANNED: usize = 2_000;

/// Search metadata *and* note bodies, most relevant first.
///
/// Metadata hits come first: a note whose title or path matches is a stronger
/// signal than one that mentions the term in passing. Body-only hits follow, in
/// the order the vault lists them.
pub async fn search_everything(
    engine: &Engine,
    keys: &KeyHolder,
    root: &std::path::Path,
    account_id: &str,
    query: &str,
    limit: i64,
) -> Result<Vec<NoteMetadata>, CommandError> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(vec![]);
    }

    let metadata = engine
        .search_notes(account_id, trimmed, None, limit)
        .await?;
    let mut results: Vec<NoteMetadata> = metadata.iter().map(NoteMetadata::from).collect();

    // A locked vault can still search metadata; it simply does not surface
    // bodies. Nothing on disk stops the read now that notes are plaintext, so
    // this is a deliberate choice: a locked window shows no note content, and a
    // body excerpt in a search result is note content.
    if !keys.is_unlocked() || results.len() as i64 >= limit {
        return Ok(results);
    }

    let already: std::collections::HashSet<String> =
        results.iter().map(|n| n.note_id.clone()).collect();
    let needle = trimmed.to_lowercase();

    for row in engine
        .list_notes(account_id, false)
        .await?
        .iter()
        .filter(|r| !already.contains(&r.note_id))
        .take(MAX_BODIES_SCANNED)
    {
        if results.len() as i64 >= limit {
            break;
        }
        // A note that will not open is skipped, not fatal: one unreadable
        // snapshot must not take the whole search down.
        let Ok(snapshot) =
            crate::commands::notes::read_body(engine, keys, root, account_id, &row.note_id).await
        else {
            continue;
        };
        if snapshot.body.to_lowercase().contains(&needle) {
            results.push(NoteMetadata::from(row));
        }
    }

    Ok(results)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::notes::{create_note, CreateNoteInput};
    use mondview_db::pool::test_pool;

    async fn fixture() -> (Engine, KeyHolder, String, tempfile::TempDir) {
        let engine = Engine::without_sink(test_pool().await);
        let account = crate::test_support::new_account(&engine).await;
        let keys = KeyHolder::new();
        keys.adopt(zeroize::Zeroizing::new([1u8; 32]));
        (
            engine,
            keys,
            account,
            tempfile::tempdir().expect("temp dir"),
        )
    }

    async fn note(
        engine: &Engine,
        keys: &KeyHolder,
        root: &std::path::Path,
        account: &str,
        path: &str,
        body: &str,
    ) {
        create_note(
            engine,
            keys,
            root,
            account,
            CreateNoteInput {
                note_type: "note".into(),
                path: Some(path.into()),
                body: Some(body.into()),
                frontmatter: None,
            },
        )
        .await
        .expect("create");
    }

    /// A term that appears only in the body, not in the path or frontmatter,
    /// still finds the note. The hosted app could never do this: it only ever
    /// held ciphertext, so there was nothing to search.
    #[tokio::test]
    async fn a_word_only_in_the_body_finds_the_note() {
        let (engine, keys, account, dir) = fixture().await;
        note(
            &engine,
            &keys,
            dir.path(),
            &account,
            "inbox/one",
            "the kingfisher landed",
        )
        .await;
        note(
            &engine,
            &keys,
            dir.path(),
            &account,
            "inbox/two",
            "nothing relevant",
        )
        .await;

        let hits = search_everything(&engine, &keys, dir.path(), &account, "kingfisher", 20)
            .await
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].path.as_deref(), Some("inbox/one"));
    }

    /// Proves the body scan is doing the work, not the metadata index: the
    /// engine's own search finds nothing for this term.
    #[tokio::test]
    async fn the_metadata_index_alone_would_not_find_it() {
        let (engine, keys, account, dir) = fixture().await;
        note(
            &engine,
            &keys,
            dir.path(),
            &account,
            "inbox/one",
            "the kingfisher landed",
        )
        .await;

        let metadata_only = engine
            .search_notes(&account, "kingfisher", None, 20)
            .await
            .unwrap();
        assert!(
            metadata_only.is_empty(),
            "the shared index cannot see bodies, which is why this command exists"
        );
    }

    #[tokio::test]
    async fn a_note_is_never_returned_twice() {
        let (engine, keys, account, dir) = fixture().await;
        // "kingfisher" is in both the path and the body.
        note(
            &engine,
            &keys,
            dir.path(),
            &account,
            "inbox/kingfisher.md",
            "kingfisher again",
        )
        .await;

        let hits = search_everything(&engine, &keys, dir.path(), &account, "kingfisher", 20)
            .await
            .unwrap();
        assert_eq!(
            hits.len(),
            1,
            "a metadata hit must not be re-added by the body scan"
        );
    }

    /// Metadata hits rank above body-only mentions: a title match is a stronger
    /// signal than a passing reference.
    #[tokio::test]
    async fn metadata_hits_come_first() {
        let (engine, keys, account, dir) = fixture().await;
        note(
            &engine,
            &keys,
            dir.path(),
            &account,
            "inbox/mentions.md",
            "about kingfisher",
        )
        .await;
        note(
            &engine,
            &keys,
            dir.path(),
            &account,
            "inbox/kingfisher.md",
            "unrelated text",
        )
        .await;

        let hits = search_everything(&engine, &keys, dir.path(), &account, "kingfisher", 20)
            .await
            .unwrap();
        assert_eq!(hits[0].path.as_deref(), Some("inbox/kingfisher.md"));
    }

    /// A locked vault cannot read bodies, but refusing the whole search would
    /// be worse than answering with the half that still works.
    #[tokio::test]
    async fn a_locked_vault_still_searches_metadata() {
        let (engine, keys, account, dir) = fixture().await;
        note(
            &engine,
            &keys,
            dir.path(),
            &account,
            "inbox/kingfisher.md",
            "hidden word here",
        )
        .await;
        keys.lock();

        let hits = search_everything(&engine, &keys, dir.path(), &account, "kingfisher", 20)
            .await
            .unwrap();
        assert_eq!(hits.len(), 1, "the path still matches while locked");

        assert!(
            search_everything(&engine, &keys, dir.path(), &account, "hidden", 20)
                .await
                .unwrap()
                .is_empty(),
            "body terms are unreachable while locked"
        );
    }

    #[tokio::test]
    async fn matching_ignores_case_and_an_empty_query_finds_nothing() {
        let (engine, keys, account, dir) = fixture().await;
        note(
            &engine,
            &keys,
            dir.path(),
            &account,
            "inbox/one",
            "The Kingfisher Landed",
        )
        .await;

        assert_eq!(
            search_everything(&engine, &keys, dir.path(), &account, "KINGFISHER", 20)
                .await
                .unwrap()
                .len(),
            1
        );
        assert!(
            search_everything(&engine, &keys, dir.path(), &account, "   ", 20)
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn the_limit_is_respected() {
        let (engine, keys, account, dir) = fixture().await;
        for i in 0..5 {
            note(
                &engine,
                &keys,
                dir.path(),
                &account,
                &format!("inbox/n{i}.md"),
                "shared body term",
            )
            .await;
        }

        let hits = search_everything(&engine, &keys, dir.path(), &account, "shared", 3)
            .await
            .unwrap();
        assert_eq!(hits.len(), 3);
    }

    /// Search must not reach another account's notes, whichever half matches.
    #[tokio::test]
    async fn search_is_account_scoped() {
        let (engine, keys, account, dir) = fixture().await;
        let other = crate::test_support::new_account(&engine).await;
        note(
            &engine,
            &keys,
            dir.path(),
            &other,
            "inbox/theirs.md",
            "kingfisher",
        )
        .await;

        assert!(
            search_everything(&engine, &keys, dir.path(), &account, "kingfisher", 20)
                .await
                .unwrap()
                .is_empty()
        );
    }
}
