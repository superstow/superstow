//! The acceptance path, driven end to end against one vault.
//!
//! Every other test in this crate exercises one command against a fixture that
//! hands it a ready-made account and an already-unlocked key. That leaves a real
//! gap: nothing checks that the account and key produced by the *frictionless
//! first run* are the same ones the note and proposal commands then operate
//! under. A mismatch there — a different account id, a key derived from a
//! different secret — would pass every unit test and fail on first launch,
//! because each test builds its own consistent little world.
//!
//! So this drives the exact command sequence the webview drives, in order,
//! against a single engine: create the vault with no passphrase, write a note,
//! queue a proposal against it, read it back, edit it, accept it, and confirm
//! the note now holds the reviewed text. It is the automatable half of the
//! spec's live acceptance — everything except whether the pixels render.

#![cfg(test)]

use crate::commands::notes::{self, CreateNoteInput};
use crate::commands::proposals::{self, AcceptInput, ProposalBody};
use crate::commands::vault;
use crate::identity::{self, Session};
use crate::keyholder::KeyHolder;
use crate::test_support::FakeStore;
use remstow_db::pool::test_pool;
use remstow_engine::Engine;

/// The first run, exactly as `create_local_vault` performs it: no passphrase is
/// asked for, and the key lands in the keyring.
async fn first_run() -> (Engine, KeyHolder, String, tempfile::TempDir) {
    let engine = Engine::without_sink(test_pool().await);
    let keys = KeyHolder::new();
    let session = Session::new();
    let dir = tempfile::tempdir().expect("temp dir");

    let shared = std::sync::Arc::new(std::sync::Mutex::new(None));
    let store_for = |account: &str| FakeStore {
        available: true,
        stored: shared.clone(),
        account: account.to_string(),
    };

    let account_id =
        identity::create_keychain_vault(&engine, &keys, &session, dir.path(), store_for)
            .await
            .expect("the default first run asks for nothing");

    (engine, keys, account_id, dir)
}

/// Create a note, have an agent propose an edit, review it, change it, accept
/// it. Offline, in one vault, through the same commands the UI invokes.
#[tokio::test]
async fn the_review_loop_runs_end_to_end_on_a_freshly_created_local_vault() {
    let (engine, keys, account, dir) = first_run().await;

    // 1. The user writes a note.
    let created = notes::create_note(
        &engine,
        &keys,
        dir.path(),
        &account,
        CreateNoteInput {
            note_type: "note".into(),
            path: Some("inbox/first.md".into()),
            body: Some("what I wrote myself".into()),
            frontmatter: None,
        },
    )
    .await
    .expect("create a note on a keychain vault");

    // The id must actually be present — a bare id behind a metadata-typed
    // gateway is how the explorer ended up navigating to `undefined`.
    assert!(!created.note_id.is_empty());

    // It reads back under the key the *first run* generated, not a test one.
    let mine = notes::read_body(&engine, &keys, dir.path(), &account, &created.note_id)
        .await
        .expect("read back what was just written");
    assert_eq!(mine.body, "what I wrote myself");

    // 2. An agent queues a proposal.
    let proposal_id = proposals::seed_proposal(&engine, &keys, &account, "what the agent suggests")
        .await
        .expect("seed a proposal");

    // 3. It shows up in the review queue, and nowhere else.
    let pending = proposals::list_proposals(&engine, &account, Some("pending"))
        .await
        .expect("list pending");
    assert_eq!(
        pending
            .iter()
            .map(|p| p.proposal_id.as_str())
            .collect::<Vec<_>>(),
        vec![proposal_id.as_str()],
    );
    assert!(
        proposals::list_proposals(&engine, &account, Some("resolved"))
            .await
            .expect("list resolved")
            .is_empty(),
        "nothing is resolved yet"
    );

    // 4. The reviewer opens it. The body has to decrypt under the same key.
    match proposals::read_proposal_body(&engine, &keys, &account, &proposal_id)
        .await
        .expect("read the proposal body")
    {
        ProposalBody::Body { body } => assert_eq!(body, "what the agent suggests"),
        other => panic!("the proposal would not open: {other:?}"),
    }

    // 5. They edit it and accept. The edited text is what commits.
    let note_id = proposals::accept_proposal(
        &engine,
        &keys,
        dir.path(),
        &account,
        &proposal_id,
        AcceptInput {
            path: None,
            frontmatter: None,
            note_type: None,
            body: "what the human decided".into(),
        },
    )
    .await
    .expect("accept the proposal");

    // 6. The note holds the reviewed text, readable on the same vault.
    let reviewed = notes::read_body(&engine, &keys, dir.path(), &account, &note_id)
        .await
        .expect("read the accepted note");
    assert_eq!(reviewed.body, "what the human decided");

    // 7. And the queue has moved on.
    assert!(
        proposals::list_proposals(&engine, &account, Some("pending"))
            .await
            .expect("list pending")
            .is_empty(),
        "an accepted proposal is no longer pending"
    );
    let resolved = proposals::list_proposals(&engine, &account, Some("resolved"))
        .await
        .expect("list resolved");
    assert_eq!(resolved.len(), 1);

    // Both notes are visible to the explorer: the one written by hand and the
    // one the review committed.
    let listed = vault::list_notes(&engine, &account, false)
        .await
        .expect("list notes");
    assert_eq!(
        listed.len(),
        2,
        "hand-written and reviewed notes both listed"
    );
}

/// A locked vault must not answer with plaintext. The heartbeat can lock at any
/// moment, so this is the state every read has to survive.
#[tokio::test]
async fn reads_refuse_once_the_vault_locks() {
    let (engine, keys, account, dir) = first_run().await;

    let created = notes::create_note(
        &engine,
        &keys,
        dir.path(),
        &account,
        CreateNoteInput {
            note_type: "note".into(),
            path: Some("inbox/secret.md".into()),
            body: Some("private".into()),
            frontmatter: None,
        },
    )
    .await
    .expect("create a note");

    keys.lock();

    let err = notes::read_body(&engine, &keys, dir.path(), &account, &created.note_id)
        .await
        .expect_err("a locked vault must not return plaintext");
    assert!(
        matches!(err, crate::commands::CommandError::Locked),
        "expected Locked, got {err:?}"
    );
}
