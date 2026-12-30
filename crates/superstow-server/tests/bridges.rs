//! A bridge from request to revocation, with the real crypto on both sides:
//! the test plays the bridge (its key pair, opening its wrap) and the browser
//! (deriving the shared key, sealing it to the bridge).

mod common;

use axum::http::{header, Method, StatusCode};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use common::*;
use serde_json::{json, Value};
use superstow_crypto::{
    ad::ad_for_bridge_wrap,
    bridge_wrap::{fingerprint, open_sealed, seal_to, BridgeKeyPair},
};
use superstow_db::pool::test_pool;
use superstow_server::{build_router, AppState};
use tower::ServiceExt;

#[tokio::test]
async fn a_bridge_reads_shared_notes_and_nothing_private() {
    let app = test_app().await;
    let Signup { session, account } = signup_with_door(&app).await;
    note(&app, &session, "note_private01", "private").await;
    note(&app, &session, "note_shared01", "shared").await;
    let (pair, token) = approved_bridge(&app, &session, &account).await;

    // Its session hands back the wrap, which only it can open.
    let (_, me) = send(
        &app,
        Method::GET,
        "/api/v1/bridge/session",
        Auth::Bridge(&token),
        None,
    )
    .await;
    let opened = open_sealed(
        &pair,
        me["wrapped_shared_key"].as_str().unwrap(),
        &ad_for_bridge_wrap(&account, 1),
    )
    .unwrap();
    assert_eq!(&opened[..], &[0x5a; 32]);

    let (_, notes) = send(
        &app,
        Method::GET,
        "/api/v1/bridge/notes",
        Auth::Bridge(&token),
        None,
    )
    .await;
    let ids: Vec<&str> = notes
        .as_array()
        .unwrap()
        .iter()
        .map(|n| n["note_id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, vec!["note_shared01"]);
    let (status, head) = send(
        &app,
        Method::GET,
        "/api/v1/bridge/notes/note_shared01",
        Auth::Bridge(&token),
        None,
    )
    .await;
    assert_eq!(
        (status, head["seal_key"].clone()),
        (StatusCode::OK, json!(1))
    );
    let (status, _) = send(
        &app,
        Method::GET,
        "/api/v1/bridge/notes/note_private01",
        Auth::Bridge(&token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // A bridge token is not a session, and a session is not a bridge token.
    let (status, _) = send(
        &app,
        Method::GET,
        "/api/v1/account/notes",
        Auth::Session(&token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = send(
        &app,
        Method::GET,
        "/api/v1/bridge/notes",
        Auth::Bridge(&session),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn revoking_stops_the_bridge_and_rotation_must_cover_the_rest() {
    let (app, db) = test_app_and_db().await;
    let Signup { session, account } = signup_with_door(&app).await;
    // Two bridges at once is a paid-plan thing.
    paid_until_2099(&db, &account).await;
    note(&app, &session, "note_shared02", "shared").await;
    let (_, first) = approved_bridge(&app, &session, &account).await;
    let (_, second) = approved_bridge(&app, &session, &account).await;

    let (_, bridges) = send(
        &app,
        Method::GET,
        "/api/v1/bridges",
        Auth::Session(&session),
        None,
    )
    .await;
    assert_eq!(bridges.as_array().unwrap().len(), 2);
    let first_id = first.split('.').next().unwrap();
    let second_id = second.split('.').next().unwrap();
    let (status, _) = send(
        &app,
        Method::DELETE,
        &format!("/api/v1/bridges/{first_id}"),
        Auth::Session(&session),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = send(
        &app,
        Method::GET,
        "/api/v1/bridge/notes",
        Auth::Bridge(&first),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // Rotating without re-sealing the shared note, or without a wrap for the
    // remaining bridge, is refused.
    let (_, head) = send(
        &app,
        Method::GET,
        "/api/v1/notes/note_shared02",
        Auth::Session(&session),
        None,
    )
    .await;
    let reseal = json!({
        "note_id": "note_shared02", "expected_version": 1, "meta": "bmV3", "seal_key": 2,
        "snapshot": { "snapshot_id": "snap_rot01", "payload": "eA",
                      "previous_snapshot_id": head["snapshot_id"] }
    });
    for (notes, wraps) in [
        (
            json!([]),
            json!([{ "pairing_id": second_id, "wrapped_shared_key": "d3JhcA" }]),
        ),
        (json!([reseal.clone()]), json!([])),
    ] {
        let (status, body) = send(
            &app,
            Method::POST,
            "/api/v1/notes/batch",
            Auth::Session(&session),
            Some(
                json!({ "notes": notes, "rotation": { "shared_key_version": 2, "wraps": wraps } }),
            ),
        )
        .await;
        assert!(status.is_client_error(), "{status} {body}");
    }
    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/notes/batch",
        Auth::Session(&session),
        Some(json!({
            "notes": [reseal],
            "rotation": { "shared_key_version": 2,
                          "wraps": [{ "pairing_id": second_id, "wrapped_shared_key": "d3JhcA" }] }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (_, me) = send(
        &app,
        Method::GET,
        "/api/v1/bridge/session",
        Auth::Bridge(&second),
        None,
    )
    .await;
    assert_eq!(me["shared_key_version"], json!(2));
    let (_, account_view) = send(
        &app,
        Method::GET,
        "/api/v1/account",
        Auth::Session(&session),
        None,
    )
    .await;
    assert_eq!(account_view["shared_key_version"], json!(2));
}

#[tokio::test]
async fn trusted_edits_land_and_everything_else_waits_for_review() {
    let app = test_app().await;
    let Signup { session, account } = signup_with_door(&app).await;
    note(&app, &session, "note_trusted01", "trusted").await;
    note(&app, &session, "note_shared03", "shared").await;
    note(&app, &session, "note_private02", "private").await;
    let (_, token) = approved_bridge(&app, &session, &account).await;
    let head = |id: &'static str| {
        let app = app.clone();
        let token = token.clone();
        async move {
            let (_, h) = send(
                &app,
                Method::GET,
                &format!("/api/v1/bridge/notes/{id}"),
                Auth::Bridge(&token),
                None,
            )
            .await;
            h["snapshot_id"].as_str().unwrap().to_string()
        }
    };
    let propose = |body: Value| {
        let app = app.clone();
        let token = token.clone();
        async move {
            send(
                &app,
                Method::POST,
                "/api/v1/bridge/proposals",
                Auth::Bridge(&token),
                Some(body),
            )
            .await
        }
    };
    let edit = |id: &str, pid: &str, base: &str| {
        json!({
            "proposal_id": pid, "target_note_id": id, "base_snapshot_id": base,
            "body": "Ym9keQ", "meta": "bWV0YQ", "seal_key": 1, "model": "test-model",
            "apply": { "snapshot_id": format!("snap_{pid}"), "payload": "bmV3" }
        })
    };

    // A trusted note whose head the agent read: lands.
    let base = head("note_trusted01").await;
    let (status, body) = propose(edit("note_trusted01", "prop_t1", &base)).await;
    assert_eq!(
        (status, body["status"].clone()),
        (StatusCode::CREATED, json!("applied")),
        "{body}"
    );
    assert_eq!(head("note_trusted01").await, "snap_prop_t1");

    // The same base again is now stale: it waits.
    let (_, body) = propose(edit("note_trusted01", "prop_t2", &base)).await;
    assert_eq!(body["status"], json!("pending"));

    // A shared note never lands directly.
    let base = head("note_shared03").await;
    let (_, body) = propose(edit("note_shared03", "prop_s1", &base)).await;
    assert_eq!(body["status"], json!("pending"));

    // A readable summary or prompt is refused: those travel sealed in meta.
    let mut leaky = edit("note_shared03", "prop_l1", &base);
    leaky["prompt_hint"] = json!("the agent's words about the note");
    let (status, _) = propose(leaky).await;
    assert!(status.is_client_error(), "{status}");

    // A private note is not there at all.
    let (status, _) = propose(edit("note_private02", "prop_p1", "x")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Sealed under the wrong key version: refused, so the bridge refetches.
    let mut wrong = edit("note_shared03", "prop_w1", &base);
    wrong["seal_key"] = json!(7);
    let (status, _) = propose(wrong).await;
    assert_eq!(status, StatusCode::CONFLICT);

    // A new note the bridge places in a trusted folder lands as a trusted note.
    let (_, body) = propose(json!({
        "proposal_id": "prop_n1", "body": "Ym9keQ", "meta": "bWV0YQ", "seal_key": 1,
        "apply": { "snapshot_id": "snap_n1", "payload": "bmV3", "note_id": "note_new01", "note_meta": "bWV0YQ" }
    }))
    .await;
    assert_eq!(body["status"], json!("applied"));
    let (_, shared) = send(
        &app,
        Method::GET,
        "/api/v1/bridge/notes",
        Auth::Bridge(&token),
        None,
    )
    .await;
    assert!(shared.to_string().contains("note_new01"));

    // The queue shows the pending ones, with their key and sealed metadata.
    let (_, pending) = send(
        &app,
        Method::GET,
        "/api/v1/account/proposals?status=pending",
        Auth::Session(&session),
        None,
    )
    .await;
    let ids: Vec<&str> = pending
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["proposal_id"].as_str().unwrap())
        .collect();
    assert_eq!(ids.len(), 2, "{pending}");
    assert!(ids.contains(&"prop_t2") && ids.contains(&"prop_s1"));
    assert_eq!(pending[0]["seal_key"], json!(1));
    assert_eq!(pending[0]["meta"], json!("bWV0YQ"));

    // History names the agent on the edit it landed. A new note's first
    // version names nobody: the note itself says which agent made it.
    let get = |uri: String| {
        let (app, session) = (app.clone(), session.clone());
        async move {
            send(&app, Method::GET, &uri, Auth::Session(&session), None)
                .await
                .1
        }
    };
    let edited = get("/api/v1/notes/note_trusted01/versions".into()).await;
    let authors = |page: &Value| -> Vec<Value> {
        let versions = page["versions"].as_array().unwrap().iter();
        versions.map(|v| v["author"]["model"].clone()).collect()
    };
    assert_eq!(authors(&edited), [json!("test-model"), Value::Null]);
    let made = get("/api/v1/notes/note_new01/versions".into()).await;
    assert_eq!(authors(&made), [Value::Null]);

    // Erasing the new note erases the proposal it was made from, and only that.
    let resolved = || async {
        let list = get("/api/v1/account/proposals?status=resolved".into()).await;
        let ids = list.as_array().unwrap().iter();
        let mut ids: Vec<String> = ids
            .map(|p| p["proposal_id"].as_str().unwrap().to_string())
            .collect();
        ids.sort();
        ids
    };
    assert_eq!(resolved().await, ["prop_n1", "prop_t1"]);
    change(&app, &session, "note_new01", json!({ "purge": true })).await;
    assert_eq!(resolved().await, ["prop_t1"]);
}

/// The listing names each note's head, so a bridge holding that head's body
/// knows it is current without asking for it again.
#[tokio::test]
async fn the_listing_names_each_notes_head() {
    let app = test_app().await;
    let Signup { session, account } = signup_with_door(&app).await;
    note(&app, &session, "note_trusted05", "trusted").await;
    let (_, token) = approved_bridge(&app, &session, &account).await;
    let get = |uri: &'static str| {
        let app = app.clone();
        let token = token.clone();
        async move {
            send(&app, Method::GET, uri, Auth::Bridge(&token), None)
                .await
                .1
        }
    };
    let listed_head = || async { get("/api/v1/bridge/notes").await[0]["head_snapshot_id"].clone() };

    let head = get("/api/v1/bridge/notes/note_trusted05").await;
    assert_eq!(listed_head().await, head["snapshot_id"]);

    // An edit that lands moves the head the listing names.
    let (_, body) = send(
        &app,
        Method::POST,
        "/api/v1/bridge/proposals",
        Auth::Bridge(&token),
        Some(json!({
            "proposal_id": "prop_h1", "target_note_id": "note_trusted05",
            "base_snapshot_id": head["snapshot_id"], "body": "Ym9keQ", "meta": "bWV0YQ",
            "seal_key": 1, "apply": { "snapshot_id": "snap_prop_h1", "payload": "bmV3" }
        })),
    )
    .await;
    assert_eq!(body["status"], json!("applied"), "{body}");
    assert_eq!(listed_head().await, json!("snap_prop_h1"));
}

/// An agent's edit that changes frontmatter lands a new record with its body:
/// both or neither, and only over the record version the bridge read, so a
/// change the person made since is never written over.
#[tokio::test]
async fn a_trusted_edit_lands_its_record_with_its_body_only_over_the_version_read() {
    let app = test_app().await;
    let Signup { session, account } = signup_with_door(&app).await;
    note(&app, &session, "note_fm01", "trusted").await;
    let (_, token) = approved_bridge(&app, &session, &account).await;
    let listed = || async {
        send(
            &app,
            Method::GET,
            "/api/v1/bridge/notes",
            Auth::Bridge(&token),
            None,
        )
        .await
        .1[0]
            .clone()
    };
    let propose = |body: Value| async {
        send(
            &app,
            Method::POST,
            "/api/v1/bridge/proposals",
            Auth::Bridge(&token),
            Some(body),
        )
        .await
    };
    let before = listed().await;
    let version = before["meta_version"].as_i64().unwrap();
    let base = before["head_snapshot_id"].clone();
    let edit = |pid: &str, apply: Value| {
        json!({
            "proposal_id": pid, "target_note_id": "note_fm01", "base_snapshot_id": base,
            "body": "Ym9keQ", "meta": "bWV0YQ", "seal_key": 1, "apply": apply
        })
    };

    // The person changed the record since the bridge read it: nothing lands.
    let (status, body) = propose(edit(
        "prop_fm1",
        json!({ "snapshot_id": "snap_fm1", "payload": "bmV3",
                "note_meta": "bmV3bWV0YQ", "meta_version": version - 1 }),
    ))
    .await;
    assert_eq!(
        (status, body["status"].clone()),
        (StatusCode::CREATED, json!("pending")),
        "{body}"
    );
    let after = listed().await;
    assert_eq!(
        after["head_snapshot_id"], base,
        "the body did not land either"
    );
    assert_eq!(after["meta"], before["meta"]);
    assert_eq!(after["meta_version"], json!(version));

    // A record with no version to check it against is refused outright.
    let (status, _) = propose(edit(
        "prop_fm2",
        json!({ "snapshot_id": "snap_fm2", "payload": "bmV3", "note_meta": "bmV3bWV0YQ" }),
    ))
    .await;
    assert!(status.is_client_error(), "{status}");

    // Over the version read, both land together.
    let (_, body) = propose(edit(
        "prop_fm3",
        json!({ "snapshot_id": "snap_fm3", "payload": "bmV3",
                "note_meta": "bmV3bWV0YQ", "meta_version": version }),
    ))
    .await;
    assert_eq!(body["status"], json!("applied"), "{body}");
    let after = listed().await;
    assert_eq!(after["head_snapshot_id"], json!("snap_fm3"));
    assert_eq!(after["meta"], json!("bmV3bWV0YQ"));
    assert_eq!(after["meta_version"], json!(version + 1));
}

/// Several heads in one request, under exactly the per-note read's rules: a
/// note the bridge may not read is left out just as a missing one is, so the
/// answer cannot tell them apart.
#[tokio::test]
async fn a_bridge_reads_several_heads_and_nothing_it_may_not() {
    let (app, db) = test_app_and_db().await;
    let Signup { session, account } = signup_with_door(&app).await;
    note(&app, &session, "note_shared21", "shared").await;
    note(&app, &session, "note_trusted21", "trusted").await;
    note(&app, &session, "note_private21", "private").await;
    let Signup {
        session: other_session,
        ..
    } = signup_with_door(&app).await;
    note(&app, &other_session, "note_theirs21", "shared").await;
    // Shared, then put in the trash.
    note(&app, &session, "note_trashed21", "shared").await;
    change(&app, &session, "note_trashed21", json!({ "trashed": true })).await;
    // Shared, but its newest head is sealed under the content key. The API
    // refuses to make one, so it is written directly: the read must pick the
    // head first and then refuse it, never fall back to the older shared one.
    note(&app, &session, "note_unsealed21", "shared").await;
    sqlx::query(
        "INSERT INTO snapshots (snapshot_id, note_id, payload, created_at, seal_key) \
         VALUES ('snap_unsealed21', 'note_unsealed21', 'bmV3', '2999-01-01T00:00:00Z', 0)",
    )
    .execute(&db)
    .await
    .unwrap();
    let (_, token) = approved_bridge(&app, &session, &account).await;
    let heads = |ids: Value| {
        let app = app.clone();
        let token = token.clone();
        async move {
            send(
                &app,
                Method::POST,
                "/api/v1/bridge/notes/heads",
                Auth::Bridge(&token),
                Some(json!({ "note_ids": ids })),
            )
            .await
        }
    };

    let (status, got) = heads(json!([
        "note_shared21",
        "note_private21",
        "note_theirs21",
        "note_missing21",
        "note_trusted21",
        "note_shared21"
    ]))
    .await;
    assert_eq!(status, StatusCode::OK, "{got}");
    assert_eq!(got["remaining"], json!([]), "{got}");
    let listed = got["heads"].as_array().unwrap();
    let ids: Vec<&str> = listed
        .iter()
        .map(|h| h["note_id"].as_str().unwrap())
        .collect();
    // Left out and answered once, as the per-note read answers each.
    assert_eq!(ids, ["note_shared21", "note_trusted21"]);
    for head in listed {
        let (status, one) = send(
            &app,
            Method::GET,
            &format!("/api/v1/bridge/notes/{}", head["note_id"].as_str().unwrap()),
            Auth::Bridge(&token),
            None,
        )
        .await;
        assert_eq!((status, &one), (StatusCode::OK, head));
    }

    // Each refused note answers exactly as a note that does not exist.
    let (_, missing) = heads(json!(["note_missing21"])).await;
    assert_eq!(missing, json!({ "heads": [], "remaining": [] }));
    for refused in [
        "note_private21",
        "note_theirs21",
        "note_trashed21",
        "note_unsealed21",
    ] {
        let (status, got) = heads(json!([refused])).await;
        assert_eq!((status, &got), (StatusCode::OK, &missing), "{refused}");
        // And the per-note read refuses it the same way.
        let (status, _) = send(
            &app,
            Method::GET,
            &format!("/api/v1/bridge/notes/{refused}"),
            Auth::Bridge(&token),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{refused}");
    }
    // Nothing asked for, nothing answered.
    let (status, got) = heads(json!([])).await;
    assert_eq!((status, &got), (StatusCode::OK, &missing));

    // A session is not a bridge token, and a batch has a ceiling.
    let (status, _) = send(
        &app,
        Method::POST,
        "/api/v1/bridge/notes/heads",
        Auth::Session(&session),
        Some(json!({ "note_ids": ["note_shared21"] })),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let too_many: Vec<String> = (0..=superstow_server::routes::notes::MAX_HEADS_PER_REQUEST)
        .map(|i| format!("note_{i:020}"))
        .collect();
    let (status, _) = heads(json!(too_many)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

/// A response that reaches its size budget stops early and names the ids it
/// did not get to, so the bridge can ask again for them.
#[tokio::test]
async fn a_full_heads_response_names_the_ids_it_did_not_reach() {
    let app = test_app().await;
    let Signup { session, account } = signup_with_door(&app).await;
    // Each under axum's default request limit; five pass the response budget.
    let large = "A".repeat(1_900_000);
    let ids: Vec<String> = (0..6).map(|i| format!("note_large{i:02}")).collect();
    for id in &ids {
        let (status, body) = send(
            &app,
            Method::POST,
            "/api/v1/notes",
            Auth::Session(&session),
            Some(json!({
                "note_id": id, "meta": "bWV0YQ", "access": "shared", "seal_key": 1,
                "initial_snapshot": { "payload": large, "nonce": "", "associated_data": "", "op_count": 0 },
                "initial_ops": []
            })),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
    }
    let (_, token) = approved_bridge(&app, &session, &account).await;
    let mut asked = ids.clone();
    asked.insert(1, "note_missing22".into());
    asked.push(ids[0].clone());
    let (status, got) = send(
        &app,
        Method::POST,
        "/api/v1/bridge/notes/heads",
        Auth::Bridge(&token),
        Some(json!({ "note_ids": asked })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let returned: Vec<&str> = got["heads"]
        .as_array()
        .unwrap()
        .iter()
        .map(|h| h["note_id"].as_str().unwrap())
        .collect();
    assert_eq!(returned, ids[..5]);
    // The one not reached; the repeat of one already answered is not owed.
    assert_eq!(got["remaining"], json!([ids[5]]));
}

/// A batch is one request against the bridge's budget, however many notes it
/// names.
#[tokio::test]
async fn a_batch_of_heads_costs_one_request() {
    let mut state = test_state().await;
    state.bridge_limiter = std::sync::Arc::new(superstow_server::rate_limit::RateLimiter::new(
        2,
        std::time::Duration::from_secs(60),
    ));
    let app = build_router(state);
    let Signup { session, account } = signup_with_door(&app).await;
    for i in 0..3 {
        note(&app, &session, &format!("note_budget{i:02}"), "shared").await;
    }
    let (_, token) = approved_bridge(&app, &session, &account).await;
    let ids: Vec<String> = (0..3).map(|i| format!("note_budget{i:02}")).collect();
    for want in [
        StatusCode::OK,
        StatusCode::OK,
        StatusCode::TOO_MANY_REQUESTS,
    ] {
        let (status, body) = send(
            &app,
            Method::POST,
            "/api/v1/bridge/notes/heads",
            Auth::Bridge(&token),
            Some(json!({ "note_ids": ids })),
        )
        .await;
        assert_eq!(status, want, "{body}");
        if status == StatusCode::OK {
            assert_eq!(body["heads"].as_array().unwrap().len(), 3);
        }
    }
}

/// A bridge over its budget is told how long to wait, in the header and in
/// the error's details alike.
#[tokio::test]
async fn a_limited_bridge_is_told_when_to_try_again() {
    let mut state = test_state().await;
    state.bridge_limiter = std::sync::Arc::new(superstow_server::rate_limit::RateLimiter::new(
        1,
        std::time::Duration::from_secs(60),
    ));
    let app = build_router(state);
    let Signup { session, account } = signup_with_door(&app).await;
    let (_, token) = approved_bridge(&app, &session, &account).await;
    let ask = || {
        request(
            Method::GET,
            "/api/v1/bridge/notes",
            Auth::Bridge(&token),
            None,
        )
    };
    assert_eq!(
        app.clone().oneshot(ask()).await.unwrap().status(),
        StatusCode::OK
    );
    let res = app.clone().oneshot(ask()).await.unwrap();
    assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
    let header: u64 = res.headers()[header::RETRY_AFTER]
        .to_str()
        .unwrap()
        .parse()
        .unwrap();
    assert!((1..=60).contains(&header), "{header}");
    let body = read_json(res.into_body()).await;
    assert_eq!(body["code"], json!("rate_limited"));
    // The bridge tells this limit from the others by this message.
    assert_eq!(body["message"], json!("too many requests from this bridge"));
    assert_eq!(body["details"]["retry_after_secs"], json!(header));
}

/// A bridge's proposal body and its apply payload are held to the encoded
/// alphabet like any other sealed body: storage is counted with SQLite's
/// `length()`, which counts characters and stops at a NUL.
#[tokio::test]
async fn a_bridge_body_or_apply_payload_that_is_not_encoded_is_refused() {
    let app = test_app().await;
    let Signup { session, account } = signup_with_door(&app).await;
    note(&app, &session, "note_trusted09", "trusted").await;
    let (_, token) = approved_bridge(&app, &session, &account).await;
    let (_, h) = send(
        &app,
        Method::GET,
        "/api/v1/bridge/notes/note_trusted09",
        Auth::Bridge(&token),
        None,
    )
    .await;
    let base = h["snapshot_id"].as_str().unwrap().to_string();
    let edit = |pid: &str, body: &str, payload: &str| {
        json!({
            "proposal_id": pid, "target_note_id": "note_trusted09", "base_snapshot_id": base,
            "body": body, "meta": "bWV0YQ", "seal_key": 1, "model": "test-model",
            "apply": { "snapshot_id": format!("snap_{pid}"), "payload": payload }
        })
    };
    let unencoded = [format!("\0{}", "A".repeat(4096)), "\u{e9}".repeat(10)];
    for (i, bad) in unencoded.iter().enumerate() {
        for (field, body, payload) in [("body", bad.as_str(), "bmV3"), ("apply", "Ym9keQ", bad)] {
            let (status, body) = send(
                &app,
                Method::POST,
                "/api/v1/bridge/proposals",
                Auth::Bridge(&token),
                Some(edit(&format!("prop_enc_{field}{i}"), body, payload)),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{field} {bad:.8}: {body}");
        }
    }

    // The same proposal with encoded text lands.
    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/bridge/proposals",
        Auth::Bridge(&token),
        Some(edit("prop_enc_ok", "Ym9keQ", "bmV3")),
    )
    .await;
    assert_eq!(
        (status, body["status"].clone()),
        (StatusCode::CREATED, json!("applied")),
        "{body}"
    );
}

#[tokio::test]
async fn a_body_under_the_wrong_key_and_sharing_before_a_rotation_are_refused() {
    let app = test_app().await;
    let Signup { session, account } = signup_with_door(&app).await;
    note(&app, &session, "note_private03", "private").await;
    let (_, head) = send(
        &app,
        Method::GET,
        "/api/v1/notes/note_private03",
        Auth::Session(&session),
        None,
    )
    .await;
    let patch = |seal_key: i64| {
        json!({
            "previous_snapshot_id": head["snapshot_id"],
            "snapshot": { "snapshot_id": format!("snap_k{seal_key}"), "payload": "bmV3",
                          "nonce": "", "associated_data": "", "op_count": 0, "seal_key": seal_key },
            "ops": []
        })
    };
    // Sealed under a shared key, but the note is private: refused, not stored.
    let (status, _) = send(
        &app,
        Method::PATCH,
        "/api/v1/notes/note_private03",
        Auth::Session(&session),
        Some(patch(1)),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, _) = send(
        &app,
        Method::PATCH,
        "/api/v1/notes/note_private03",
        Auth::Session(&session),
        Some(patch(0)),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // A revoked bridge still holds key v1 until the key rotates: nothing new
    // may be sealed under v1 meanwhile.
    let (_, token) = approved_bridge(&app, &session, &account).await;
    let bridge_id = token.split('.').next().unwrap().to_string();
    send(
        &app,
        Method::DELETE,
        &format!("/api/v1/bridges/{bridge_id}"),
        Auth::Session(&session),
        None,
    )
    .await;
    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/notes",
        Auth::Session(&session),
        Some(json!({
            "note_id": "note_shared09", "meta": "bWV0YQ", "access": "shared", "seal_key": 1,
            "initial_snapshot": { "payload": "Ym9keQ", "nonce": "", "associated_data": "", "op_count": 0 },
            "initial_ops": []
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["details"]["rotation_owed"], json!(true));
}

/// Of a bridge's writes to trusted places, only as many land in an hour as its
/// cap allows, however many arrive at once. The rest wait for review.
#[tokio::test]
async fn writes_sent_together_do_not_pass_the_hourly_cap() {
    let (app, db) = test_app_and_db().await;
    let Signup { session, account } = signup_with_door(&app).await;
    let (_, token) = approved_bridge(&app, &session, &account).await;
    sqlx::query("UPDATE mcp_pairings SET auto_accept_hourly_cap = 3")
        .execute(&db)
        .await
        .unwrap();
    let mut writes = tokio::task::JoinSet::new();
    for n in 0..8 {
        let (app, token) = (app.clone(), token.clone());
        writes.spawn(async move {
            let body = json!({
                "proposal_id": format!("prop_together{n}"), "body": "Ym9keQ", "meta": "bWV0YQ", "seal_key": 1,
                "apply": {
                    "snapshot_id": format!("snap_together{n}"), "payload": "bmV3",
                    "note_id": format!("note_together{n}"), "note_meta": "bWV0YQ"
                }
            });
            let uri = "/api/v1/bridge/proposals";
            let (status, res) =
                send(&app, Method::POST, uri, Auth::Bridge(&token), Some(body)).await;
            assert_eq!(status, StatusCode::CREATED, "{res}");
            res["status"] == json!("applied")
        });
    }
    let landed = writes.join_all().await.into_iter().filter(|l| *l).count();
    assert_eq!(landed, 3);
}

/// Direct writes need paid time. Without it a trusted write waits for review
/// like a shared one, and nothing about the note or its level changes. A
/// server without plans has them for everyone: see the test above that runs
/// with limits off.
#[tokio::test]
async fn trusted_writes_land_only_with_paid_time() {
    let db = test_pool().await;
    let mut state = AppState::for_tests(db.clone());
    state.engine = state.engine.clone().with_plan_limits(true);
    let app = build_router(state);
    let Signup { session, account } = signup_with_door(&app).await;
    note(&app, &session, "note_trusted04", "trusted").await;
    let (_, token) = approved_bridge(&app, &session, &account).await;
    let head = || {
        let app = app.clone();
        let token = token.clone();
        async move {
            let (_, h) = send(
                &app,
                Method::GET,
                "/api/v1/bridge/notes/note_trusted04",
                Auth::Bridge(&token),
                None,
            )
            .await;
            h["snapshot_id"].as_str().unwrap().to_string()
        }
    };
    let propose = |body: Value| {
        let app = app.clone();
        let token = token.clone();
        async move {
            let (status, res) = send(
                &app,
                Method::POST,
                "/api/v1/bridge/proposals",
                Auth::Bridge(&token),
                Some(body),
            )
            .await;
            assert_eq!(status, StatusCode::CREATED, "{res}");
            res["status"].as_str().unwrap().to_string()
        }
    };
    let edit = |pid: &str, base: &str| {
        json!({
            "proposal_id": pid, "target_note_id": "note_trusted04", "base_snapshot_id": base,
            "body": "Ym9keQ", "meta": "bWV0YQ", "seal_key": 1,
            "apply": { "snapshot_id": format!("snap_{pid}"), "payload": "bmV3" }
        })
    };
    let new_note = |pid: &str, note_id: &str| {
        json!({
            "proposal_id": pid, "body": "Ym9keQ", "meta": "bWV0YQ", "seal_key": 1,
            "apply": {
                "snapshot_id": format!("snap_{pid}"), "payload": "bmV3",
                "note_id": note_id, "note_meta": "bWV0YQ"
            }
        })
    };
    let listed = |note_id: &'static str| {
        let app = app.clone();
        let token = token.clone();
        async move {
            let (_, notes) = send(
                &app,
                Method::GET,
                "/api/v1/bridge/notes",
                Auth::Bridge(&token),
                None,
            )
            .await;
            notes.to_string().contains(note_id)
        }
    };

    // Free: both wait, and the vault has not changed.
    let base = head().await;
    assert_eq!(propose(edit("prop_free1", &base)).await, "pending");
    assert_eq!(head().await, base);
    assert_eq!(
        propose(new_note("prop_free2", "note_free01")).await,
        "pending"
    );
    assert!(!listed("note_free01").await);

    // Paid: both land.
    paid_until_2099(&db, &account).await;
    assert_eq!(propose(edit("prop_paid1", &base)).await, "applied");
    let base = head().await;
    assert_eq!(base, "snap_prop_paid1");
    assert_eq!(
        propose(new_note("prop_paid2", "note_paid01")).await,
        "applied"
    );
    assert!(listed("note_paid01").await);

    // Paid time ran out: back to review, and the note keeps its level.
    sqlx::query(
        "UPDATE accounts SET paid_through_at = '2020-01-01T00:00:00Z' WHERE account_id = ?",
    )
    .bind(&account)
    .execute(&db)
    .await
    .unwrap();
    assert_eq!(propose(edit("prop_lapsed1", &base)).await, "pending");
    assert_eq!(head().await, base);
    assert_eq!(
        propose(new_note("prop_lapsed2", "note_lapsed1")).await,
        "pending"
    );
    let (_, notes) = send(
        &app,
        Method::GET,
        "/api/v1/bridge/notes",
        Auth::Bridge(&token),
        None,
    )
    .await;
    let kept = notes
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["note_id"] == "note_trusted04")
        .unwrap();
    assert_eq!(kept["access"], json!("trusted"));
}

/// Lowering a trusted folder needs neither paid time nor room: an account
/// whose paid time has ended, storing more than the free plan holds, can move
/// one to shared, to private, or back to what it inherits (here private, with
/// no rule above it). Each is the browser's batch: the rules rewritten, and the
/// note's level, re-sealed under the content key when it becomes private.
#[tokio::test]
async fn a_lapsed_account_over_its_limit_can_lower_a_trusted_folder() {
    let db = test_pool().await;
    let mut state = AppState::for_tests(db.clone());
    state.engine = state.engine.clone().with_plan_limits(true);
    let app = build_router(state);
    let Signup { session, account } = signup_with_door(&app).await;
    for id in ["note_trusted60", "note_trusted61", "note_trusted62"] {
        note(&app, &session, id, "trusted").await;
    }
    approved_bridge(&app, &session, &account).await;

    sqlx::query(
        "UPDATE accounts SET paid_through_at = '2020-01-01T00:00:00Z', storage_bytes = ? \
         WHERE account_id = ?",
    )
    .bind(superstow_engine::billing::FREE_STORAGE_BYTES * 2)
    .bind(&account)
    .execute(&db)
    .await
    .unwrap();
    let charged = || {
        let app = app.clone();
        let session = session.clone();
        async move {
            send(
                &app,
                Method::POST,
                "/api/v1/notes",
                Auth::Session(&session),
                Some(json!({
                    "note_id": "note_private60", "meta": "bWV0YQ",
                    "initial_snapshot": { "payload": "Ym9keQ", "nonce": "", "associated_data": "", "op_count": 0 },
                    "initial_ops": []
                })),
            )
            .await
            .0
        }
    };
    assert_eq!(charged().await, StatusCode::PAYMENT_REQUIRED);

    let listed = |id: &'static str| {
        let app = app.clone();
        let session = session.clone();
        async move {
            let (_, all) = send(
                &app,
                Method::GET,
                "/api/v1/account/notes",
                Auth::Session(&session),
                None,
            )
            .await;
            all.as_array()
                .unwrap()
                .iter()
                .find(|n| n["note_id"] == json!(id))
                .unwrap()
                .clone()
        }
    };
    let lower = |id: &'static str, rules_version: i64, private: bool| {
        let app = app.clone();
        let session = session.clone();
        async move {
            let row = listed(id).await;
            let mut change = json!({
                "note_id": id, "expected_version": row["meta_version"],
                "access": if private { "private" } else { "shared" },
            });
            if private {
                let (_, head) = send(
                    &app,
                    Method::GET,
                    &format!("/api/v1/notes/{id}"),
                    Auth::Session(&session),
                    None,
                )
                .await;
                // The same text sealed again: metadata no longer than before.
                change["meta"] = json!("cHJpdg");
                change["seal_key"] = json!(0);
                change["snapshot"] = json!({ "snapshot_id": format!("snap_low_{id}"),
                                             "payload": "eA",
                                             "previous_snapshot_id": head["snapshot_id"] });
            }
            let rules = |name: &str| json!({ "name": name, "payload": "cnVsZXM", "expected_version": rules_version });
            let (status, body) = send(
                &app,
                Method::POST,
                "/api/v1/notes/batch",
                Auth::Session(&session),
                Some(json!({
                    "notes": [change],
                    "docs": [rules("access_rules"), rules("shared_rules")],
                })),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{id}: {body}");
        }
    };

    // To shared, to private, and to inherit.
    lower("note_trusted60", 0, false).await;
    lower("note_trusted61", 1, true).await;
    lower("note_trusted62", 2, true).await;

    for (id, access, seal_key) in [
        ("note_trusted60", "shared", 1),
        ("note_trusted61", "private", 0),
        ("note_trusted62", "private", 0),
    ] {
        let row = listed(id).await;
        assert_eq!(
            (row["access"].clone(), row["seal_key"].clone()),
            (json!(access), json!(seal_key)),
            "{id}"
        );
    }
    // Still over the limit, and still lapsed: lowering was never charged.
    assert_eq!(charged().await, StatusCode::PAYMENT_REQUIRED);
}

#[tokio::test]
async fn the_free_plan_connects_one_bridge() {
    // The refusal offers to add time only where the server takes payments.
    for payments in [true, false] {
        the_free_plan_connects_one_bridge_with(payments).await;
    }
}

async fn the_free_plan_connects_one_bridge_with(payments: bool) {
    let mut state = test_state().await;
    state.engine = state
        .engine
        .clone()
        .with_plan_limits(true)
        .with_payments(payments);
    let app = build_router(state);
    let Signup { session, account } = signup_with_door(&app).await;
    let (_, first) = approved_bridge(&app, &session, &account).await;
    let pair = BridgeKeyPair::generate();
    let (_, created) = send(
        &app,
        Method::POST,
        "/api/v1/bridge/requests",
        Auth::None,
        Some(json!({ "public_key": URL_SAFE_NO_PAD.encode(pair.public), "label": "second" })),
    )
    .await;
    let wrap = seal_to(&pair.public, &[1; 32], &ad_for_bridge_wrap(&account, 1)).unwrap();
    let request_id = created["request_id"].as_str().unwrap();
    let (approve_at, poll_at) = (
        format!("/api/v1/bridges/requests/{request_id}/approve"),
        format!("/api/v1/bridge/requests/{request_id}/poll"),
    );
    let approve = || {
        send(
            &app,
            Method::POST,
            &approve_at,
            Auth::Session(&session),
            Some(json!({
                "bridge_id": "pair_second",
                "wrapped_shared_key": wrap,
                "shared_key_version": 1,
            })),
        )
    };
    let poll = || {
        send(
            &app,
            Method::POST,
            &poll_at,
            Auth::None,
            Some(json!({ "poll_secret": created["poll_secret"] })),
        )
    };
    // Another account at its limit cannot mark the request refused with an
    // approval that fails anyway: a shared key version not its own, or an id
    // already taken.
    let Signup {
        session: other,
        account: other_account,
    } = signup_with_door(&app).await;
    let (_, other_bridge) = approved_bridge(&app, &other, &other_account).await;
    let other_bridge_id = other_bridge.split('.').next().unwrap();
    for (bridge_id, version) in [("pair_byother", 99), (other_bridge_id, 1)] {
        let (status, body) = send(
            &app,
            Method::POST,
            &approve_at,
            Auth::Session(&other),
            Some(json!({
                "bridge_id": bridge_id,
                "wrapped_shared_key": wrap,
                "shared_key_version": version,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
        let (_, polled) = poll().await;
        assert_eq!(polled, json!({ "status": "pending" }));
    }

    let (status, body) = approve().await;
    assert_eq!(status, StatusCode::PAYMENT_REQUIRED, "{body}");
    assert_eq!(body["code"], json!("quota_exceeded"));
    // One bridge is one computer, not one app: every app there shares it.
    let message = body["message"].as_str().unwrap();
    assert!(
        message.contains("one bridge, which every app on one computer shares"),
        "{body}"
    );
    assert_eq!(message.contains("add time"), payments, "{body}");

    // The request still waits, so the same code can be approved once the old
    // bridge is gone, and the waiting bridge is told why it was refused.
    let (_, polled) = poll().await;
    assert_eq!(
        polled,
        json!({ "status": "pending", "blocked_reason": "bridge_limit" })
    );
    let first_id = first.split('.').next().unwrap();
    let (status, _) = send(
        &app,
        Method::DELETE,
        &format!("/api/v1/bridges/{first_id}"),
        Auth::Session(&session),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, body) = approve().await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (_, polled) = poll().await;
    assert_eq!(polled["status"], json!("approved"), "{polled}");
}

/// A pairing request belongs to no account until one approves it, and anyone
/// who has seen a bridge's code can find it. So no other account can stop it:
/// whatever account B sends, account A still finds and approves the request,
/// and the bridge collects its token. Denying is the browser's own business.
/// The source IP shown on the approve page is personal data, held only while
/// the request waits.
#[tokio::test]
async fn another_account_cannot_deny_a_bridge_and_the_source_ip_lives_only_while_pending() {
    let (app, db) = test_app_and_db().await;
    let Signup {
        session: session_a,
        account: account_a,
    } = signup_with_door(&app).await;
    let Signup {
        session: session_b, ..
    } = signup_with_door(&app).await;

    let pair = BridgeKeyPair::generate();
    let (_, created) = send(
        &app,
        Method::POST,
        "/api/v1/bridge/requests",
        Auth::None,
        Some(json!({ "public_key": URL_SAFE_NO_PAD.encode(pair.public), "label": "a laptop" })),
    )
    .await;
    let request_id = created["request_id"].as_str().unwrap().to_string();
    let find = format!(
        "/api/v1/bridges/requests?fingerprint={}",
        fingerprint(&pair.public)
    );
    let (_, found) = send(&app, Method::GET, &find, Auth::Session(&session_b), None).await;
    // Anyone who knows the code can look it up, so the address is shown only
    // as its network: enough to spot a stranger's, not to find a home.
    assert_eq!(found[0]["source_ip"], json!("127.0.0.0/24"), "{found}");
    assert!(found[0]["created_at"].is_string());

    // Account B, who saw the code, tries to turn the bridge away.
    let (status, _) = send(
        &app,
        Method::POST,
        &format!("/api/v1/bridges/requests/{request_id}/deny"),
        Auth::Session(&session_b),
        None,
    )
    .await;
    assert!(status.is_client_error(), "{status}");

    // A still finds it, approves it, and the bridge collects its token.
    let (_, found) = send(&app, Method::GET, &find, Auth::Session(&session_a), None).await;
    assert_eq!(found[0]["request_id"], json!(request_id), "{found}");
    let wrap = seal_to(&pair.public, &[1; 32], &ad_for_bridge_wrap(&account_a, 1)).unwrap();
    let (status, _) = send(
        &app,
        Method::POST,
        &format!("/api/v1/bridges/requests/{request_id}/approve"),
        Auth::Session(&session_a),
        Some(json!({
            "bridge_id": "pair_notdeniedbyb0001",
            "wrapped_shared_key": wrap,
            "shared_key_version": 1,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (_, polled) = send(
        &app,
        Method::POST,
        &format!("/api/v1/bridge/requests/{request_id}/poll"),
        Auth::None,
        Some(json!({ "poll_secret": created["poll_secret"] })),
    )
    .await;
    assert_eq!(polled["status"], json!("approved"), "{polled}");
    assert!(polled["token"].is_string());

    // Approved and collected: the IP is gone.
    let ips: Vec<Option<String>> = sqlx::query_scalar("SELECT source_ip FROM bridge_requests")
        .fetch_all(&db)
        .await
        .unwrap();
    assert_eq!(ips, vec![None]);
}

/// A bridge connected before waits for the account it was connected to. Another
/// account's approve connects nothing there and says why, to both sides, and
/// whether or not that account has room for a bridge; the bridge's own account
/// can still approve the same request. Once its account is deleted, any account
/// may approve it, and the bridge is told so.
#[tokio::test]
async fn a_bridge_connected_before_waits_for_its_own_account() {
    let mut state = test_state().await;
    state.engine = state.engine.clone().with_plan_limits(true);
    let app = build_router(state);
    let mine = signup_with_door(&app).await;
    let theirs = signup_with_door(&app).await;
    let (_, token) = approved_bridge(&app, &mine.session, &mine.account).await;
    let first = bridge_id_of(&token);
    let list = |session: String| {
        let app = app.clone();
        async move {
            let (_, listed) = send(
                &app,
                Method::GET,
                "/api/v1/bridges",
                Auth::Session(&session),
                None,
            )
            .await;
            let listed = listed.as_array().unwrap().clone();
            listed.iter().filter(|b| b["revoked_at"].is_null()).count()
        }
    };
    let pair = BridgeKeyPair::generate();
    let ask = || {
        let body = json!({ "public_key": URL_SAFE_NO_PAD.encode(pair.public),
                           "label": "again", "previous_bridge": first });
        send(
            &app,
            Method::POST,
            "/api/v1/bridge/requests",
            Auth::None,
            Some(body),
        )
    };
    let approve = |by: &Signup, request: &Value, id: &str| {
        let wrap = seal_to(&pair.public, &[1; 32], &ad_for_bridge_wrap(&by.account, 1)).unwrap();
        let uri = format!(
            "/api/v1/bridges/requests/{}/approve",
            request["request_id"].as_str().unwrap()
        );
        let body = json!({ "bridge_id": id, "wrapped_shared_key": wrap, "shared_key_version": 1 });
        let (app, session) = (app.clone(), by.session.clone());
        async move {
            send(
                &app,
                Method::POST,
                &uri,
                Auth::Session(&session),
                Some(body),
            )
            .await
        }
    };
    send(
        &app,
        Method::DELETE,
        &format!("/api/v1/bridges/{first}"),
        Auth::Session(&mine.session),
        None,
    )
    .await;

    // Full, so a refusal for want of room would show if it came first.
    let (_, full) = approved_bridge(&app, &theirs.session, &theirs.account).await;
    let (_, request) = ask().await;
    assert_eq!(request.get("account_gone"), None, "{request}");
    let (status, body) = approve(&theirs, &request, "pair_theirs1").await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["details"]["other_account"], json!(true), "{body}");
    assert_eq!(list(theirs.session.clone()).await, 1, "only its own");
    let (_, polled) = send(
        &app,
        Method::POST,
        &format!(
            "/api/v1/bridge/requests/{}/poll",
            request["request_id"].as_str().unwrap()
        ),
        Auth::None,
        Some(json!({ "poll_secret": request["poll_secret"] })),
    )
    .await;
    assert_eq!(
        polled,
        json!({ "status": "pending", "blocked_reason": "other_account" })
    );
    let (status, body) = approve(&mine, &request, "pair_mine1").await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let (status, body) = send(
        &app,
        Method::DELETE,
        "/api/v1/account",
        Auth::Session(&mine.session),
        Some(json!({ "passphrase_hash": FAKE_HASH })),
    )
    .await;
    assert!(status.is_success(), "{status} {body}");
    send(
        &app,
        Method::DELETE,
        &format!("/api/v1/bridges/{}", bridge_id_of(&full)),
        Auth::Session(&theirs.session),
        None,
    )
    .await;
    let (_, request) = ask().await;
    assert_eq!(request["account_gone"], json!(true), "{request}");
    let (status, body) = approve(&theirs, &request, "pair_theirs2").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(list(theirs.session.clone()).await, 1);
}

/// Each approval hands a bridge the shared key, so approvals are bounded per
/// account; and the find result says whether a request came from the
/// address the lookup came from (the browser cannot see its own).
#[tokio::test]
async fn approvals_are_rate_limited_and_the_source_is_compared() {
    use std::{sync::Arc, time::Duration};

    let mut state = test_state().await;
    state.bridge_approve_limiter = Arc::new(superstow_server::rate_limit::RateLimiter::new(
        1,
        Duration::from_secs(3600),
    ));
    let app = build_router(state);
    let Signup { session, account } = signup_with_door(&app).await;

    let pair = BridgeKeyPair::generate();
    send(
        &app,
        Method::POST,
        "/api/v1/bridge/requests",
        Auth::None,
        Some(json!({ "public_key": URL_SAFE_NO_PAD.encode(pair.public), "label": "a laptop" })),
    )
    .await;
    let (_, found) = send(
        &app,
        Method::GET,
        &format!(
            "/api/v1/bridges/requests?fingerprint={}",
            fingerprint(&pair.public)
        ),
        Auth::Session(&session),
        None,
    )
    .await;
    assert_eq!(found[0]["from_this_address"], json!(true), "{found}");

    // The same lookup from a browser elsewhere (the proxy names it) is told
    // the request came from another address.
    let elsewhere = request(
        Method::GET,
        &format!(
            "/api/v1/bridges/requests?fingerprint={}",
            fingerprint(&pair.public)
        ),
        Auth::Session(&session),
        None,
    );
    let res = app
        .clone()
        .oneshot(forwarded_for(elsewhere, "198.51.100.7"))
        .await
        .unwrap();
    let found_elsewhere = read_json(res.into_body()).await;
    assert_eq!(
        found_elsewhere[0]["from_this_address"],
        json!(false),
        "{found_elsewhere}"
    );

    approved_bridge(&app, &session, &account).await;
    let (status, _) = send(
        &app,
        Method::POST,
        &format!(
            "/api/v1/bridges/requests/{}/approve",
            found[0]["request_id"].as_str().unwrap()
        ),
        Auth::Session(&session),
        Some(json!({
            "bridge_id": "pair_limited",
            "wrapped_shared_key": "d3JhcA",
            "shared_key_version": 1,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
}

/// The server cannot see where a bridge put a new note, so it takes the
/// bridge's word only once: the note lands, but it is not trusted for edits
/// until the browser has confirmed its level. An edit before then queues.
#[tokio::test]
async fn an_edit_to_a_bridge_note_the_browser_has_not_confirmed_waits() {
    let app = test_app().await;
    let Signup { session, account } = signup_with_door(&app).await;
    let (_, token) = approved_bridge(&app, &session, &account).await;
    let propose = |body: Value| {
        let app = app.clone();
        let token = token.clone();
        async move {
            send(
                &app,
                Method::POST,
                "/api/v1/bridge/proposals",
                Auth::Bridge(&token),
                Some(body),
            )
            .await
        }
    };
    let (_, created) = propose(json!({
        "proposal_id": "prop_c1", "body": "Ym9keQ", "meta": "bWV0YQ", "seal_key": 1,
        "apply": { "snapshot_id": "snap_c1", "payload": "bmV3", "note_id": "note_brdg01", "note_meta": "bWV0YQ" }
    }))
    .await;
    assert_eq!(created["status"], json!("applied"), "{created}");

    let (_, edited) = propose(json!({
        "proposal_id": "prop_c2", "target_note_id": "note_brdg01", "base_snapshot_id": "snap_c1",
        "body": "ZWRpdA", "meta": "bWV0YQ", "seal_key": 1,
        "apply": { "snapshot_id": "snap_c2", "payload": "ZWRpdA" }
    }))
    .await;
    assert_eq!(edited["status"], json!("pending"), "{edited}");
}

#[tokio::test]
async fn the_note_list_says_whether_the_browser_has_confirmed_a_level() {
    let app = test_app().await;
    let Signup { session, account } = signup_with_door(&app).await;
    let (_, token) = approved_bridge(&app, &session, &account).await;
    let (_, created) = send(
        &app,
        Method::POST,
        "/api/v1/bridge/proposals",
        Auth::Bridge(&token),
        Some(json!({
            "proposal_id": "prop_l1", "body": "Ym9keQ", "meta": "bWV0YQ", "seal_key": 1,
            "apply": { "snapshot_id": "snap_l1", "payload": "bmV3", "note_id": "note_brdg02", "note_meta": "bWV0YQ" }
        })),
    )
    .await;
    assert_eq!(created["status"], json!("applied"), "{created}");
    let listed = |app: axum::Router, session: String| async move {
        let (_, list) = send(
            &app,
            Method::GET,
            "/api/v1/account/notes",
            Auth::Session(&session),
            None,
        )
        .await;
        list.as_array()
            .and_then(|l| {
                l.iter()
                    .find(|n| n["note_id"] == json!("note_brdg02"))
                    .cloned()
            })
            .unwrap_or_else(|| panic!("the bridge note is not listed: {list}"))
    };
    let note = listed(app.clone(), session.clone()).await;
    assert_eq!(note["level_confirmed"], json!(false), "{note}");

    // A level written with `level_confirmed: false` keeps the note held; one
    // written without it confirms the note.
    for (flag, want) in [(Some(false), false), (None, true)] {
        let version = listed(app.clone(), session.clone()).await["meta_version"].clone();
        let mut change =
            json!({ "note_id": "note_brdg02", "expected_version": version, "access": "trusted" });
        if let Some(flag) = flag {
            change["level_confirmed"] = json!(flag);
        }
        let (status, body) = send(
            &app,
            Method::POST,
            "/api/v1/notes/batch",
            Auth::Session(&session),
            Some(json!({ "notes": [change] })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let note = listed(app.clone(), session.clone()).await;
        assert_eq!(note["level_confirmed"], json!(want), "{note}");
    }
}

/// A bridge's request, approved with an id the browser chose, as the browser
/// sends it. Returns the status and body of the approve.
async fn approve_pair(
    app: &axum::Router,
    session: &str,
    account: &str,
    pair: &BridgeKeyPair,
    bridge_id: &str,
) -> (StatusCode, Value) {
    let (status, created) = send(
        app,
        Method::POST,
        "/api/v1/bridge/requests",
        Auth::None,
        Some(json!({ "public_key": URL_SAFE_NO_PAD.encode(pair.public), "label": "again" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let wrap = seal_to(&pair.public, &[1; 32], &ad_for_bridge_wrap(account, 1)).unwrap();
    send(
        app,
        Method::POST,
        &format!(
            "/api/v1/bridges/requests/{}/approve",
            created["request_id"].as_str().unwrap()
        ),
        Auth::Session(session),
        Some(json!({
            "bridge_id": bridge_id,
            "wrapped_shared_key": wrap,
            "shared_key_version": 1,
        })),
    )
    .await
}

/// While a revoked bridge holds the current shared key,
/// a save under that key is refused, the same as a batch or a create. A save
/// that leaves out the key is refused by the note's own. A private note is not
/// touched by any of this.
#[tokio::test]
async fn a_save_under_a_shared_key_waits_for_an_owed_rotation() {
    let app = test_app().await;
    let Signup { session, account } = signup_with_door(&app).await;
    note(&app, &session, "note_shared10", "shared").await;
    note(&app, &session, "note_private10", "private").await;
    let (_, token) = approved_bridge(&app, &session, &account).await;
    let head = |id: &'static str| {
        let app = app.clone();
        let session = session.clone();
        async move {
            let (_, h) = send(
                &app,
                Method::GET,
                &format!("/api/v1/notes/{id}"),
                Auth::Session(&session),
                None,
            )
            .await;
            h["snapshot_id"].clone()
        }
    };
    let patch = |previous: Value, id: &str, seal_key: Option<i64>| {
        let mut snapshot = json!({ "snapshot_id": id, "payload": "bmV3", "nonce": "",
                                   "associated_data": "", "op_count": 0 });
        if let Some(key) = seal_key {
            snapshot["seal_key"] = json!(key);
        }
        json!({ "previous_snapshot_id": previous, "snapshot": snapshot, "ops": [] })
    };
    // Lands while nothing is owed.
    let (status, body) = send(
        &app,
        Method::PATCH,
        "/api/v1/notes/note_shared10",
        Auth::Session(&session),
        Some(patch(head("note_shared10").await, "snap_before", Some(1))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let bridge_id = token.split('.').next().unwrap().to_string();
    send(
        &app,
        Method::DELETE,
        &format!("/api/v1/bridges/{bridge_id}"),
        Auth::Session(&session),
        None,
    )
    .await;

    let current = head("note_shared10").await;
    for (id, key) in [("snap_named", Some(1)), ("snap_unnamed", None)] {
        let (status, body) = send(
            &app,
            Method::PATCH,
            "/api/v1/notes/note_shared10",
            Auth::Session(&session),
            Some(patch(current.clone(), id, key)),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
        assert_eq!(body["details"]["rotation_owed"], json!(true));
    }
    assert_eq!(head("note_shared10").await, current, "nothing was stored");

    let (status, body) = send(
        &app,
        Method::PATCH,
        "/api/v1/notes/note_private10",
        Auth::Session(&session),
        Some(patch(head("note_private10").await, "snap_private", Some(0))),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
}

/// An accept seals the proposal's text under the note's
/// key, so it waits for an owed rotation too, and the proposal stays pending.
#[tokio::test]
async fn an_accept_under_a_shared_key_waits_for_an_owed_rotation() {
    let app = test_app().await;
    let Signup { session, account } = signup_with_door(&app).await;
    note(&app, &session, "note_shared11", "shared").await;
    let (_, proposer) = approved_bridge(&app, &session, &account).await;
    let (_, revoked) = approved_bridge(&app, &session, &account).await;
    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/bridge/proposals",
        Auth::Bridge(&proposer),
        Some(json!({
            "proposal_id": "prop_owed1", "target_note_id": "note_shared11",
            "body": "Ym9keQ", "meta": "bWV0YQ", "seal_key": 1,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    assert_eq!(body["status"], json!("pending"));
    let bridge_id = revoked.split('.').next().unwrap().to_string();
    send(
        &app,
        Method::DELETE,
        &format!("/api/v1/bridges/{bridge_id}"),
        Auth::Session(&session),
        None,
    )
    .await;

    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/proposals/prop_owed1/accept",
        Auth::Session(&session),
        Some(json!({
            "materialized_snapshot": { "snapshot_id": "snap_owed1", "payload": "bmV3", "seal_key": 1 },
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["details"]["rotation_owed"], json!(true));
    let (_, head) = send(
        &app,
        Method::GET,
        "/api/v1/notes/note_shared11",
        Auth::Session(&session),
        None,
    )
    .await;
    assert_ne!(
        head["snapshot_id"],
        json!("snap_owed1"),
        "nothing was stored"
    );
    let (_, listed) = send(
        &app,
        Method::GET,
        "/api/v1/account/proposals?status=pending",
        Auth::Session(&session),
        None,
    )
    .await;
    assert!(
        listed.to_string().contains("prop_owed1"),
        "still pending: {listed}"
    );
}

/// A bridge's proposal is sealed under the shared key, so while a revoked bridge
/// still holds that key nothing is filed: not a trusted edit, which would land
/// at once, not a new note in a trusted folder, and not one that waits for
/// review, whose text the revoked bridge could read as well. The bridge tries
/// again once the browser has rotated.
#[tokio::test]
async fn a_bridge_proposal_waits_for_an_owed_rotation() {
    let app = test_app().await;
    let Signup { session, account } = signup_with_door(&app).await;
    note(&app, &session, "note_trusted12", "trusted").await;
    note(&app, &session, "note_shared12", "shared").await;
    let (_, proposer) = approved_bridge(&app, &session, &account).await;
    let (_, revoked) = approved_bridge(&app, &session, &account).await;
    let (_, head) = send(
        &app,
        Method::GET,
        "/api/v1/bridge/notes/note_trusted12",
        Auth::Bridge(&proposer),
        None,
    )
    .await;
    let base = head["snapshot_id"].as_str().unwrap().to_string();
    let bridge_id = revoked.split('.').next().unwrap().to_string();
    send(
        &app,
        Method::DELETE,
        &format!("/api/v1/bridges/{bridge_id}"),
        Auth::Session(&session),
        None,
    )
    .await;

    let proposals = [
        json!({
            "proposal_id": "prop_owed_edit", "target_note_id": "note_trusted12",
            "base_snapshot_id": base, "body": "Ym9keQ", "meta": "bWV0YQ", "seal_key": 1,
            "apply": { "snapshot_id": "snap_owed_edit", "payload": "bmV3" }
        }),
        json!({
            "proposal_id": "prop_owed_new", "body": "Ym9keQ", "meta": "bWV0YQ", "seal_key": 1,
            "apply": { "snapshot_id": "snap_owed_new", "payload": "bmV3",
                       "note_id": "note_owed_new", "note_meta": "bWV0YQ" }
        }),
        json!({
            "proposal_id": "prop_owed_shared", "target_note_id": "note_shared12",
            "body": "Ym9keQ", "meta": "bWV0YQ", "seal_key": 1,
        }),
    ];
    for proposal in proposals {
        let (status, body) = send(
            &app,
            Method::POST,
            "/api/v1/bridge/proposals",
            Auth::Bridge(&proposer),
            Some(proposal),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
        assert_eq!(body["details"]["rotation_owed"], json!(true));
    }

    let (_, after) = send(
        &app,
        Method::GET,
        "/api/v1/bridge/notes/note_trusted12",
        Auth::Bridge(&proposer),
        None,
    )
    .await;
    assert_eq!(after["snapshot_id"], json!(base), "nothing landed");
    let (status, _) = send(
        &app,
        Method::GET,
        "/api/v1/notes/note_owed_new",
        Auth::Session(&session),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "no note was made");
    let (_, listed) = send(
        &app,
        Method::GET,
        "/api/v1/account/proposals?status=pending",
        Auth::Session(&session),
        None,
    )
    .await;
    assert_eq!(listed, json!([]), "nothing was filed");
}

/// One key, one active row. A second approve of a key already connected
/// is refused, and nothing is recorded; once the first is disconnected, that key
/// can connect again.
#[tokio::test]
async fn a_key_already_connected_cannot_be_approved_again() {
    let app = test_app().await;
    let Signup { session, account } = signup_with_door(&app).await;
    let pair = BridgeKeyPair::generate();
    let (status, body) = approve_pair(&app, &session, &account, &pair, "pair_first").await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let (status, body) = approve_pair(&app, &session, &account, &pair, "pair_second").await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["details"]["already_connected"], json!(true));
    let (_, listed) = send(
        &app,
        Method::GET,
        "/api/v1/bridges",
        Auth::Session(&session),
        None,
    )
    .await;
    assert_eq!(listed.as_array().unwrap().len(), 1, "{listed}");

    send(
        &app,
        Method::DELETE,
        "/api/v1/bridges/pair_first",
        Auth::Session(&session),
        None,
    )
    .await;
    let (status, body) = approve_pair(&app, &session, &account, &pair, "pair_third").await;
    assert_eq!(status, StatusCode::OK, "{body}");
}

/// A pin is written before the approve is sent, so the browser chooses the
/// bridge's id. The server records that id, and refuses a used or malformed one.
#[tokio::test]
async fn an_approve_records_the_id_the_browser_chose() {
    let app = test_app().await;
    let Signup { session, account } = signup_with_door(&app).await;
    let (status, body) = approve_pair(
        &app,
        &session,
        &account,
        &BridgeKeyPair::generate(),
        "pair_chosen",
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["bridge_id"], json!("pair_chosen"));

    let (status, body) = approve_pair(
        &app,
        &session,
        &account,
        &BridgeKeyPair::generate(),
        "pair_chosen",
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");

    for bad in ["no_prefix", "pair_has.dot", "pair_has space"] {
        let (status, body) =
            approve_pair(&app, &session, &account, &BridgeKeyPair::generate(), bad).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}: {body}");
    }
}

/// A rotation re-seals every shared note, and that is not an edit: a proposal
/// waiting on one of them still lands, under the new key. Without a recorded base,
/// a rename still counts.
#[tokio::test]
async fn a_rotation_is_not_an_edit_to_a_pending_proposal() {
    let app = test_app().await;
    let Signup { session, account } = signup_with_door(&app).await;
    note(&app, &session, "note_shared12", "shared").await;
    note(&app, &session, "note_shared13", "shared").await;
    let (_, proposer) = approved_bridge(&app, &session, &account).await;
    let (_, revoked) = approved_bridge(&app, &session, &account).await;
    for (proposal, target) in [
        ("prop_kept1", "note_shared12"),
        ("prop_kept2", "note_shared13"),
    ] {
        let (status, body) = send(
            &app,
            Method::POST,
            "/api/v1/bridge/proposals",
            Auth::Bridge(&proposer),
            Some(json!({
                "proposal_id": proposal, "target_note_id": target,
                "body": "Ym9keQ", "meta": "bWV0YQ", "seal_key": 1,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
    }
    let gone = revoked.split('.').next().unwrap().to_string();
    let kept = proposer.split('.').next().unwrap().to_string();
    send(
        &app,
        Method::DELETE,
        &format!("/api/v1/bridges/{gone}"),
        Auth::Session(&session),
        None,
    )
    .await;
    let (_, listed) = send(
        &app,
        Method::GET,
        "/api/v1/account/notes",
        Auth::Session(&session),
        None,
    )
    .await;
    let mut changes = Vec::new();
    for row in listed.as_array().unwrap() {
        let id = row["note_id"].as_str().unwrap();
        let (_, head) = send(
            &app,
            Method::GET,
            &format!("/api/v1/notes/{id}"),
            Auth::Session(&session),
            None,
        )
        .await;
        changes.push(json!({
            "note_id": id, "expected_version": row["meta_version"], "meta": "bmV3bWV0YQ",
            "seal_key": 2,
            "snapshot": { "snapshot_id": format!("snap_rot_{id}"), "payload": "eA",
                          "previous_snapshot_id": head["snapshot_id"] },
        }));
    }
    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/notes/batch",
        Auth::Session(&session),
        Some(json!({
            "notes": changes,
            "rotation": { "shared_key_version": 2,
                          "wraps": [{ "pairing_id": kept, "wrapped_shared_key": "d3JhcA" }],
                          "pending_proposals": ["prop_kept1", "prop_kept2"] },
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let accept = |proposal: &'static str, snapshot: &'static str| {
        let app = app.clone();
        let session = session.clone();
        async move {
            send(
                &app,
                Method::POST,
                &format!("/api/v1/proposals/{proposal}/accept"),
                Auth::Session(&session),
                Some(json!({
                    "materialized_snapshot": { "snapshot_id": snapshot, "payload": "bmV3", "seal_key": 2 },
                })),
            )
            .await
        }
    };
    let (status, body) = accept("prop_kept1", "snap_kept1").await;
    assert_eq!(status, StatusCode::OK, "{body}");

    // A rename is an edit to the note, and the proposal did not see it.
    let (_, listed) = send(
        &app,
        Method::GET,
        "/api/v1/account/notes",
        Auth::Session(&session),
        None,
    )
    .await;
    let version = listed
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["note_id"] == "note_shared13")
        .unwrap()["meta_version"]
        .clone();
    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/notes/batch",
        Auth::Session(&session),
        Some(json!({
            "notes": [{ "note_id": "note_shared13", "expected_version": version, "meta": "cmVuYW1lZA" }],
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = accept("prop_kept2", "snap_kept2").await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
}

/// A share or un-share re-seals the same body under another key, and a rename
/// writes only metadata: a proposal that read the body still lands after either.
/// An edit to the body still refuses it.
#[tokio::test]
async fn a_reseal_or_rename_is_not_an_edit_to_a_proposal_that_read_the_body() {
    let app = test_app().await;
    let Signup { session, account } = signup_with_door(&app).await;
    let ids = ["note_shared40", "note_shared41", "note_shared42"];
    for id in ids {
        note(&app, &session, id, "shared").await;
    }
    let (_, proposer) = approved_bridge(&app, &session, &account).await;
    let head = |id: &'static str| {
        let app = app.clone();
        let session = session.clone();
        async move {
            let (_, h) = send(
                &app,
                Method::GET,
                &format!("/api/v1/notes/{id}"),
                Auth::Session(&session),
                None,
            )
            .await;
            h["snapshot_id"].clone()
        }
    };
    for (n, id) in ids.iter().enumerate() {
        let (status, body) = send(
            &app,
            Method::POST,
            "/api/v1/bridge/proposals",
            Auth::Bridge(&proposer),
            Some(json!({
                "proposal_id": format!("prop_read{n}"), "target_note_id": id,
                "base_snapshot_id": head(id).await,
                "body": "Ym9keQ", "meta": "bWV0YQ", "seal_key": 1,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
    }
    let batch = |notes: Value| {
        let app = app.clone();
        let session = session.clone();
        async move {
            let (status, body) = send(
                &app,
                Method::POST,
                "/api/v1/notes/batch",
                Auth::Session(&session),
                Some(json!({ "notes": notes })),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{body}");
        }
    };
    // Un-share and share again: two re-seals of the same body.
    for (version, access, key, snap) in [
        (1, "private", 0, "snap_unshare40"),
        (2, "shared", 1, "snap_reshare40"),
    ] {
        batch(json!([{
            "note_id": "note_shared40", "expected_version": version, "meta": "bWV0YQ",
            "access": access, "seal_key": key,
            "snapshot": { "snapshot_id": snap, "payload": "eA",
                          "previous_snapshot_id": head("note_shared40").await },
        }]))
        .await;
    }
    // A rename.
    batch(json!([{ "note_id": "note_shared41", "expected_version": 1, "meta": "cmVuYW1lZA" }]))
        .await;
    // An edit to the body.
    let (status, body) = send(
        &app,
        Method::PATCH,
        "/api/v1/notes/note_shared42",
        Auth::Session(&session),
        Some(json!({
            "previous_snapshot_id": head("note_shared42").await,
            "snapshot": { "snapshot_id": "snap_edit42", "payload": "bmV3", "nonce": "",
                          "associated_data": "", "op_count": 0, "seal_key": 1 },
            "ops": [],
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    for (n, want) in [
        (0, StatusCode::OK),
        (1, StatusCode::OK),
        (2, StatusCode::CONFLICT),
    ] {
        let (status, body) = send(
            &app,
            Method::POST,
            &format!("/api/v1/proposals/prop_read{n}/accept"),
            Auth::Session(&session),
            Some(json!({
                "materialized_snapshot": { "snapshot_id": format!("snap_accept{n}"),
                                           "payload": "bmV3", "seal_key": 1 },
            })),
        )
        .await;
        assert_eq!(status, want, "prop_read{n}: {body}");
    }
}

/// An undo deletes the snapshot the accept wrote. After a share or un-share has
/// re-sealed that snapshot, the head is the re-seal and holds the accepted text,
/// so an undo would change nothing: it is refused and says why.
#[tokio::test]
async fn an_undo_after_a_reseal_is_refused() {
    let app = test_app().await;
    let Signup { session, account } = signup_with_door(&app).await;
    note(&app, &session, "note_shared43", "shared").await;
    let (_, proposer) = approved_bridge(&app, &session, &account).await;
    let head = || {
        let app = app.clone();
        let session = session.clone();
        async move {
            let (_, h) = send(
                &app,
                Method::GET,
                "/api/v1/notes/note_shared43",
                Auth::Session(&session),
                None,
            )
            .await;
            h["snapshot_id"].clone()
        }
    };
    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/bridge/proposals",
        Auth::Bridge(&proposer),
        Some(json!({
            "proposal_id": "prop_undo43", "target_note_id": "note_shared43",
            "base_snapshot_id": head().await,
            "body": "Ym9keQ", "meta": "bWV0YQ", "seal_key": 1,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/proposals/prop_undo43/accept",
        Auth::Session(&session),
        Some(json!({
            "materialized_snapshot": { "snapshot_id": "snap_accept43", "payload": "bmV3", "seal_key": 1 },
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/notes/batch",
        Auth::Session(&session),
        Some(json!({ "notes": [{
            "note_id": "note_shared43", "expected_version": 1, "meta": "bWV0YQ",
            "access": "private", "seal_key": 0,
            "snapshot": { "snapshot_id": "snap_unshare43", "payload": "eA",
                          "previous_snapshot_id": "snap_accept43" },
        }] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/proposals/prop_undo43/undo",
        Auth::Session(&session),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(head().await, json!("snap_unshare43"));
}

/// A save after the accept carries the accepted text forward in a newer head, so
/// an undo that deletes only the accept's snapshot would change nothing on screen
/// while reporting success. It is refused and says why.
#[tokio::test]
async fn an_undo_after_a_later_edit_is_refused() {
    let app = test_app().await;
    let Signup { session, account } = signup_with_door(&app).await;
    note(&app, &session, "note_shared44", "shared").await;
    let (_, proposer) = approved_bridge(&app, &session, &account).await;
    let head = || {
        let app = app.clone();
        let session = session.clone();
        async move {
            let (_, h) = send(
                &app,
                Method::GET,
                "/api/v1/notes/note_shared44",
                Auth::Session(&session),
                None,
            )
            .await;
            h["snapshot_id"].clone()
        }
    };
    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/bridge/proposals",
        Auth::Bridge(&proposer),
        Some(json!({
            "proposal_id": "prop_undo44", "target_note_id": "note_shared44",
            "base_snapshot_id": head().await,
            "body": "Ym9keQ", "meta": "bWV0YQ", "seal_key": 1,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/proposals/prop_undo44/accept",
        Auth::Session(&session),
        Some(json!({
            "materialized_snapshot": { "snapshot_id": "snap_accept44", "payload": "bmV3", "seal_key": 1 },
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = send(
        &app,
        Method::PATCH,
        "/api/v1/notes/note_shared44",
        Auth::Session(&session),
        Some(json!({
            "previous_snapshot_id": "snap_accept44",
            "snapshot": { "snapshot_id": "snap_edit44", "payload": "bmV3ZXI", "nonce": "",
                          "associated_data": "", "op_count": 0, "seal_key": 1 },
            "ops": [],
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/proposals/prop_undo44/undo",
        Auth::Session(&session),
        None,
    )
    .await;

    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert!(
        body.to_string().contains("changed since this was accepted"),
        "{body}"
    );
    assert_eq!(head().await, json!("snap_edit44"));
    let (_, pending) = send(
        &app,
        Method::GET,
        "/api/v1/account/proposals?status=pending",
        Auth::Session(&session),
        None,
    )
    .await;
    assert_eq!(pending, json!([]));
}

/// A bridge approved and never collected holds a wrap no program ever received.
/// When it expires nobody holds that key who did not already, so nothing is owed:
/// the next save lands, with no rotation first.
#[tokio::test]
async fn a_bridge_never_collected_owes_no_rotation_when_it_expires() {
    let (app, db) = test_app_and_db().await;
    let Signup { session, account } = signup_with_door(&app).await;
    note(&app, &session, "note_shared14", "shared").await;
    let (status, body) = approve_pair(
        &app,
        &session,
        &account,
        &BridgeKeyPair::generate(),
        "pair_uncollected",
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    sqlx::query("UPDATE bridge_requests SET expires_at = '2000-01-01T00:00:00Z'")
        .execute(&db)
        .await
        .unwrap();
    // A new request sweeps the old ones.
    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/bridge/requests",
        Auth::None,
        Some(json!({
            "public_key": URL_SAFE_NO_PAD.encode(BridgeKeyPair::generate().public),
            "label": "sweep",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let (_, listed) = send(
        &app,
        Method::GET,
        "/api/v1/bridges",
        Auth::Session(&session),
        None,
    )
    .await;
    assert!(!listed[0]["revoked_at"].is_null(), "swept: {listed}");
    let (_, head) = send(
        &app,
        Method::GET,
        "/api/v1/notes/note_shared14",
        Auth::Session(&session),
        None,
    )
    .await;

    let (status, body) = send(
        &app,
        Method::PATCH,
        "/api/v1/notes/note_shared14",
        Auth::Session(&session),
        Some(json!({
            "previous_snapshot_id": head["snapshot_id"],
            "snapshot": { "snapshot_id": "snap_after_sweep", "payload": "bmV3", "nonce": "",
                          "associated_data": "", "op_count": 0, "seal_key": 1 },
            "ops": [],
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
}

/// Metadata on a row that stays on a shared key, and the rules bridges
/// read, are sealed under a key the revoked bridge holds. They wait for the
/// rotation like a body does, and a private row and the other documents do not.
/// What takes sharing away runs: an un-share has to, while one is owed.
#[tokio::test]
async fn metadata_and_shared_rules_wait_for_an_owed_rotation() {
    let app = test_app().await;
    let Signup { session, account } = signup_with_door(&app).await;
    note(&app, &session, "note_shared20", "shared").await;
    note(&app, &session, "note_shared21", "shared").await;
    note(&app, &session, "note_shared22", "shared").await;
    note(&app, &session, "note_private20", "private").await;
    let (_, token) = approved_bridge(&app, &session, &account).await;

    let batch = |body: Value| {
        let app = app.clone();
        let session = session.clone();
        async move {
            send(
                &app,
                Method::POST,
                "/api/v1/notes/batch",
                Auth::Session(&session),
                Some(body),
            )
            .await
        }
    };
    let rename = |id: &str, version: i64| json!({ "notes": [{ "note_id": id, "expected_version": version, "meta": "cmVuYW1lZA" }] });
    let shared_rules = |version: i64| {
        json!({ "docs": [{ "name": "shared_rules", "payload": "cnVsZXM",
                           "expected_version": version }] })
    };

    // Land while nothing is owed.
    let (status, body) = batch(rename("note_shared20", 1)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = batch(shared_rules(0)).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let bridge_id = token.split('.').next().unwrap().to_string();
    send(
        &app,
        Method::DELETE,
        &format!("/api/v1/bridges/{bridge_id}"),
        Auth::Session(&session),
        None,
    )
    .await;

    for refused in [rename("note_shared20", 2), shared_rules(1)] {
        let (status, body) = batch(refused.clone()).await;
        assert_eq!(status, StatusCode::CONFLICT, "{refused} {body}");
        assert_eq!(body["details"]["rotation_owed"], json!(true));
    }

    // Not under a shared key, or sealing nothing.
    let (status, body) = batch(rename("note_private20", 1)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = batch(json!({
        "docs": [{ "name": "access_rules", "payload": "cnVsZXM", "expected_version": 0 }]
    }))
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = batch(json!({
        "notes": [{ "note_id": "note_shared21", "expected_version": 1, "trashed": true }]
    }))
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    // An un-share: new metadata and a new head, on the content key.
    let (_, head) = send(
        &app,
        Method::GET,
        "/api/v1/notes/note_shared22",
        Auth::Session(&session),
        None,
    )
    .await;
    let (status, body) = batch(json!({
        "notes": [{ "note_id": "note_shared22", "expected_version": 1, "meta": "cHJpdmF0ZQ",
                    "access": "private", "seal_key": 0,
                    "snapshot": { "snapshot_id": "snap_unshare", "payload": "eA",
                                  "previous_snapshot_id": head["snapshot_id"] } }]
    }))
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    // The rotation itself carries both.
    let (_, head) = send(
        &app,
        Method::GET,
        "/api/v1/notes/note_shared20",
        Auth::Session(&session),
        None,
    )
    .await;
    let (status, body) = batch(json!({
        "notes": [{ "note_id": "note_shared20", "expected_version": 2, "meta": "bmV3", "seal_key": 2,
                    "snapshot": { "snapshot_id": "snap_rot20", "payload": "eA",
                                  "previous_snapshot_id": head["snapshot_id"] } }],
        "docs": [{ "name": "shared_rules", "payload": "cnVsZXM", "expected_version": 1 }],
        "rotation": { "shared_key_version": 2, "wraps": [] }
    }))
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
}

/// A browser that has seen a later key than this server holds moves past it in one
/// step: a step through the versions between would seal notes under keys a
/// disconnected bridge may hold.
#[tokio::test]
async fn a_rotation_can_move_past_versions_but_never_back() {
    let (app, db) = test_app_and_db().await;
    let Signup { session, account } = signup_with_door(&app).await;
    note(&app, &session, "note_shared30", "shared").await;
    let (_, head) = send(
        &app,
        Method::GET,
        "/api/v1/notes/note_shared30",
        Auth::Session(&session),
        None,
    )
    .await;
    let rotate = |to: i64, version: i64, snap: &str, previous: Value| {
        json!({
            "notes": [{ "note_id": "note_shared30", "expected_version": version, "meta": "bmV3", "seal_key": to,
                        "snapshot": { "snapshot_id": snap, "payload": "eA",
                                      "previous_snapshot_id": previous } }],
            "rotation": { "shared_key_version": to, "wraps": [] },
        })
    };
    let (status, _) = send(
        &app,
        Method::POST,
        "/api/v1/notes/batch",
        Auth::Session(&session),
        Some(rotate(7, 1, "snap_past01", head["snapshot_id"].clone())),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (_, shown) = send(
        &app,
        Method::GET,
        "/api/v1/account",
        Auth::Session(&session),
        None,
    )
    .await;
    assert_eq!(shown["shared_key_version"], 7);

    for refused in [7, 3, 7 + (1 << 20) + 1] {
        let (status, body) = send(
            &app,
            Method::POST,
            "/api/v1/notes/batch",
            Auth::Session(&session),
            Some(rotate(refused, 2, "snap_past02", json!("snap_past01"))),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
    }
    // From right below it, so the step bound does not answer first.
    sqlx::query("UPDATE accounts SET shared_key_version = ? WHERE account_id = ?")
        .bind(i64::from(u32::MAX))
        .bind(&account)
        .execute(&db)
        .await
        .unwrap();
    let (status, _) = send(
        &app,
        Method::POST,
        "/api/v1/notes/batch",
        Auth::Session(&session),
        Some(rotate(
            i64::from(u32::MAX) + 1,
            2,
            "snap_past03",
            json!("snap_past01"),
        )),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
}

/// A rotation that carries a stale version for one note answers 409, the code the
/// browser reads again on, not a 400 for the note it could not re-seal.
#[tokio::test]
async fn a_rotation_with_a_stale_note_answers_conflict() {
    let app = test_app().await;
    let Signup { session, .. } = signup_with_door(&app).await;
    note(&app, &session, "note_shared31", "shared").await;
    let (_, head) = send(
        &app,
        Method::GET,
        "/api/v1/notes/note_shared31",
        Auth::Session(&session),
        None,
    )
    .await;
    // A rename lands after the browser read version 1.
    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/notes/batch",
        Auth::Session(&session),
        Some(json!({
            "notes": [{ "note_id": "note_shared31", "expected_version": 1, "meta": "cmVuYW1lZA" }],
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/notes/batch",
        Auth::Session(&session),
        Some(json!({
            "notes": [{ "note_id": "note_shared31", "expected_version": 1, "meta": "bmV3", "seal_key": 2,
                        "snapshot": { "snapshot_id": "snap_stale01", "payload": "eA",
                                      "previous_snapshot_id": head["snapshot_id"] } }],
            "rotation": { "shared_key_version": 2, "wraps": [] },
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["details"]["notes"], json!(["note_shared31"]));
}

/// The browser's sealed list of proposals held over a rotation has to name every one
/// waiting under the key that is moving, or it takes that one for a bridge kept on an
/// old key. So a proposal filed while a rotation is being prepared sends it back.
#[tokio::test]
async fn a_rotation_refuses_to_leave_out_a_proposal_waiting_under_its_key() {
    let app = test_app().await;
    let Signup { session, account } = signup_with_door(&app).await;
    let (_, proposer) = approved_bridge(&app, &session, &account).await;
    let kept = proposer.split('.').next().unwrap().to_string();
    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/bridge/proposals",
        Auth::Bridge(&proposer),
        Some(
            json!({ "proposal_id": "prop_waiting", "body": "Ym9keQ", "meta": "bWV0YQ",
                     "seal_key": 1 }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let rotate = |named: serde_json::Value| {
        let (app, session, kept) = (app.clone(), session.clone(), kept.clone());
        async move {
            send(
                &app,
                Method::POST,
                "/api/v1/notes/batch",
                Auth::Session(&session),
                Some(json!({
                    "notes": [],
                    "rotation": { "shared_key_version": 2,
                                  "wraps": [{ "pairing_id": kept,
                                              "wrapped_shared_key": "d3JhcA" }],
                                  "pending_proposals": named },
                })),
            )
            .await
        }
    };
    let (status, body) = rotate(json!([])).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    let (status, body) = rotate(json!(["prop_waiting"])).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    // A proposal under the old key from now on is refused, and the next rotation
    // does not need it named: it is under no current key.
    let (status, _) = send(
        &app,
        Method::POST,
        "/api/v1/bridge/proposals",
        Auth::Bridge(&proposer),
        Some(
            json!({ "proposal_id": "prop_late", "body": "Ym9keQ", "meta": "bWV0YQ",
                     "seal_key": 1 }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
}

/// An undo would put a proposal back under a key that has moved on, where the browser
/// could not tell it from one a bridge kept on an old key has just filed.
#[tokio::test]
async fn a_proposal_under_a_key_that_moved_on_cannot_be_undone() {
    let app = test_app().await;
    let Signup { session, account } = signup_with_door(&app).await;
    let (_, proposer) = approved_bridge(&app, &session, &account).await;
    let kept = proposer.split('.').next().unwrap().to_string();
    for id in ["prop_undo_old", "prop_undo_new"] {
        let key = if id == "prop_undo_old" { 1 } else { 2 };
        if key == 2 {
            let (status, body) = send(
                &app,
                Method::POST,
                "/api/v1/notes/batch",
                Auth::Session(&session),
                Some(json!({
                    "notes": [],
                    "rotation": { "shared_key_version": 2,
                                  "wraps": [{ "pairing_id": kept,
                                              "wrapped_shared_key": "d3JhcA" }] },
                })),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{body}");
        }
        let (status, body) = send(
            &app,
            Method::POST,
            "/api/v1/bridge/proposals",
            Auth::Bridge(&proposer),
            Some(
                json!({ "proposal_id": id, "body": "Ym9keQ", "meta": "bWV0YQ",
                         "seal_key": key }),
            ),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        let (status, body) = send(
            &app,
            Method::DELETE,
            &format!("/api/v1/proposals/{id}"),
            Auth::Session(&session),
            None,
        )
        .await;
        assert!(status.is_success(), "{body}");
        if key == 1 {
            // Waiting no longer, so a rotation does not name it.
            continue;
        }
        let (status, body) = send(
            &app,
            Method::POST,
            &format!("/api/v1/proposals/{id}/undo"),
            Auth::Session(&session),
            None,
        )
        .await;
        assert!(status.is_success(), "under the current key: {body}");
    }
    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/proposals/prop_undo_old/undo",
        Auth::Session(&session),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
}

/// A bridge's session read with a chosen `User-Agent`, or none.
async fn session_as(app: &axum::Router, token: &str, user_agent: Option<&str>) -> Value {
    let mut req = request(
        Method::GET,
        "/api/v1/bridge/session",
        Auth::Bridge(token),
        None,
    );
    if let Some(ua) = user_agent {
        req.headers_mut()
            .insert(header::USER_AGENT, ua.parse().unwrap());
    }
    let res = app.clone().oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    read_json(res.into_body()).await
}

async fn listed_client_version(app: &axum::Router, session: &str) -> Value {
    let (_, listed) = send(
        app,
        Method::GET,
        "/api/v1/bridges",
        Auth::Session(session),
        None,
    )
    .await;
    listed[0]["client_version"].clone()
}

#[tokio::test]
async fn a_bridge_version_is_recorded_from_its_user_agent() {
    let app = test_app().await;
    let Signup { session, account } = signup_with_door(&app).await;
    let (_, token) = approved_bridge(&app, &session, &account).await;

    // Nothing is known before the bridge calls with a version.
    assert_eq!(listed_client_version(&app, &session).await, Value::Null);

    session_as(&app, &token, Some("superstow-bridge/0.1.0")).await;
    assert_eq!(listed_client_version(&app, &session).await, json!("0.1.0"));

    // A pre-release suffix is kept as sent.
    session_as(&app, &token, Some("superstow-bridge/0.2.0-rc.1")).await;
    assert_eq!(
        listed_client_version(&app, &session).await,
        json!("0.2.0-rc.1")
    );

    // Junk, another client, an over-long value or no header at all keep the
    // last version seen.
    let long = format!("superstow-bridge/1.2.3-{}", "x".repeat(40));
    for ua in [
        Some("curl/8.0.0"),
        Some("superstow-bridge/"),
        Some("superstow-bridge/1.2"),
        Some("superstow-bridge/1.2.x"),
        Some("superstow-bridge/1.2.3 extra"),
        Some("superstow-bridge/1.2.3-<b>"),
        Some(long.as_str()),
        None,
    ] {
        session_as(&app, &token, ua).await;
        assert_eq!(
            listed_client_version(&app, &session).await,
            json!("0.2.0-rc.1"),
            "{ua:?}"
        );
    }
}

#[tokio::test]
async fn a_bridge_session_names_the_latest_bridge() {
    let app = test_app().await;
    let Signup { session, account } = signup_with_door(&app).await;
    let (_, token) = approved_bridge(&app, &session, &account).await;
    let me = session_as(&app, &token, None).await;
    assert_eq!(
        me["latest_bridge_version"],
        json!(superstow_server::routes::bridge::LATEST_BRIDGE_VERSION)
    );
}

/// The bridge's id, from its token.
fn bridge_id_of(token: &str) -> &str {
    token.split('.').next().unwrap()
}

/// What the account's list of bridges calls `bridge_id`.
async fn listed_label(app: &axum::Router, session: &str, bridge_id: &str) -> Value {
    let (_, bridges) = send(
        app,
        Method::GET,
        "/api/v1/bridges",
        Auth::Session(session),
        None,
    )
    .await;
    bridges
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["bridge_id"] == json!(bridge_id))
        .unwrap()["label"]
        .clone()
}

async fn rename(
    app: &axum::Router,
    session: &str,
    bridge_id: &str,
    label: Value,
) -> (StatusCode, Value) {
    send(
        app,
        Method::PATCH,
        &format!("/api/v1/bridges/{bridge_id}"),
        Auth::Session(session),
        Some(json!({ "label": label })),
    )
    .await
}

#[tokio::test]
async fn a_bridge_is_stored_under_the_name_given_at_approval() {
    let (app, db) = test_app_and_db().await;
    let Signup { session, account } = signup_with_door(&app).await;
    paid_until_2099(&db, &account).await;

    // Named when approved, trimmed; the bridge learns the name from its session.
    let (_, named) = approved_bridge_named(&app, &session, &account, Some("  work laptop ")).await;
    assert_eq!(
        listed_label(&app, &session, bridge_id_of(&named)).await,
        json!("work laptop")
    );
    let me = session_as(&app, &named, None).await;
    assert_eq!(me["label"], json!("work laptop"));

    // No name given (an older page): the label the bridge asked with.
    let (_, unnamed) = approved_bridge(&app, &session, &account).await;
    assert_eq!(
        listed_label(&app, &session, bridge_id_of(&unnamed)).await,
        json!("test laptop")
    );
    assert_eq!(
        session_as(&app, &unnamed, None).await["label"],
        json!("test laptop")
    );
}

#[tokio::test]
async fn an_approval_with_an_unusable_name_is_refused() {
    let app = test_app().await;
    let Signup { session, account } = signup_with_door(&app).await;
    for name in [
        String::new(),
        "   ".into(),
        "x".repeat(65),
        "two\nlines".into(),
    ] {
        let pair = BridgeKeyPair::generate();
        let public = URL_SAFE_NO_PAD.encode(pair.public);
        let (_, created) = send(
            &app,
            Method::POST,
            "/api/v1/bridge/requests",
            Auth::None,
            Some(json!({ "public_key": public, "label": "test laptop" })),
        )
        .await;
        let wrap = seal_to(&pair.public, &[0x5a; 32], &ad_for_bridge_wrap(&account, 1)).unwrap();
        let request_id = created["request_id"].as_str().unwrap();
        let (status, body) = send(
            &app,
            Method::POST,
            &format!("/api/v1/bridges/requests/{request_id}/approve"),
            Auth::Session(&session),
            Some(json!({
                "bridge_id": format!("pair_{}", &public[..20]),
                "wrapped_shared_key": wrap,
                "shared_key_version": 1,
                "label": name,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{name:?} {body}");
    }
    let (_, bridges) = send(
        &app,
        Method::GET,
        "/api/v1/bridges",
        Auth::Session(&session),
        None,
    )
    .await;
    assert_eq!(bridges, json!([]));
}

#[tokio::test]
async fn the_owner_can_rename_a_bridge() {
    let app = test_app().await;
    let Signup { session, account } = signup_with_door(&app).await;
    let (_, token) = approved_bridge(&app, &session, &account).await;
    let id = bridge_id_of(&token);

    let (status, body) = rename(&app, &session, id, json!("  desk  ")).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["label"], json!("desk"));
    assert_eq!(body["bridge_id"], json!(id));
    assert_eq!(listed_label(&app, &session, id).await, json!("desk"));
    // The bridge is told its new name.
    assert_eq!(session_as(&app, &token, None).await["label"], json!("desk"));

    // 64 characters is the most, counted as characters, not bytes.
    let longest = "\u{e9}".repeat(64);
    let (status, _) = rename(&app, &session, id, json!(longest)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(listed_label(&app, &session, id).await, json!(longest));
}

#[tokio::test]
async fn a_rename_to_an_unusable_name_is_refused_and_changes_nothing() {
    let app = test_app().await;
    let Signup { session, account } = signup_with_door(&app).await;
    let (_, token) = approved_bridge(&app, &session, &account).await;
    let id = bridge_id_of(&token);
    for label in [
        json!(""),
        json!("   "),
        json!("x".repeat(65)),
        json!("two\nlines"),
        json!("tab\there"),
        json!(null),
        json!(7),
    ] {
        let (status, body) = rename(&app, &session, id, label.clone()).await;
        assert!(status.is_client_error(), "{label} {status} {body}");
    }
    // Anything but the label is refused too.
    let (status, _) = send(
        &app,
        Method::PATCH,
        &format!("/api/v1/bridges/{id}"),
        Auth::Session(&session),
        Some(json!({ "label": "fine", "public_key": "x" })),
    )
    .await;
    assert!(status.is_client_error());
    assert_eq!(listed_label(&app, &session, id).await, json!("test laptop"));
}

#[tokio::test]
async fn only_the_owner_can_rename_a_bridge_and_only_while_connected() {
    let app = test_app().await;
    let Signup { session, account } = signup_with_door(&app).await;
    let Signup {
        session: other_session,
        ..
    } = signup_with_door(&app).await;
    let (_, token) = approved_bridge(&app, &session, &account).await;
    let id = bridge_id_of(&token);

    // Someone else's bridge reads as missing, and so does one that never was.
    let (status, _) = rename(&app, &other_session, id, json!("mine now")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = rename(&app, &session, "pair_nosuchbridge", json!("x")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    // No session, no rename; and a bridge cannot rename itself.
    for auth in [Auth::None, Auth::Bridge(&token)] {
        let (status, _) = send(
            &app,
            Method::PATCH,
            &format!("/api/v1/bridges/{id}"),
            auth,
            Some(json!({ "label": "x" })),
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }
    assert_eq!(listed_label(&app, &session, id).await, json!("test laptop"));

    // A disconnected bridge keeps the name it had.
    let (status, _) = send(
        &app,
        Method::DELETE,
        &format!("/api/v1/bridges/{id}"),
        Auth::Session(&session),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = rename(&app, &session, id, json!("after")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(listed_label(&app, &session, id).await, json!("test laptop"));
}

/// The note list's `origin` for one note.
async fn listed_origin(app: &axum::Router, session: &str, note_id: &str) -> Value {
    let (_, list) = send(
        app,
        Method::GET,
        "/api/v1/account/notes",
        Auth::Session(session),
        None,
    )
    .await;
    list.as_array()
        .and_then(|l| l.iter().find(|n| n["note_id"] == json!(note_id)))
        .unwrap_or_else(|| panic!("{note_id} is not listed: {list}"))
        .get("origin")
        .cloned()
        .unwrap_or(Value::Null)
}

/// A new note an agent proposes and the person accepts from review is made by
/// the browser, which names it in the accept: the note then lists the agent as
/// its origin, as a note the bridge wrote directly does. An undo takes it off.
#[tokio::test]
async fn an_accepted_new_note_lists_the_agent_that_proposed_it() {
    let app = test_app().await;
    let Signup { session, account } = signup_with_door(&app).await;
    let (_, token) = approved_bridge(&app, &session, &account).await;
    let (status, proposed) = send(
        &app,
        Method::POST,
        "/api/v1/bridge/proposals",
        Auth::Bridge(&token),
        Some(json!({
            "proposal_id": "prop_o1", "body": "Ym9keQ", "meta": "bWV0YQ", "seal_key": 1,
            "model": "claude-test", "session_id": "sess-o1",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{proposed}");
    assert_eq!(proposed["status"], json!("pending"), "{proposed}");
    let (_, pending) = send(
        &app,
        Method::GET,
        "/api/v1/account/proposals?status=pending",
        Auth::Session(&session),
        None,
    )
    .await;
    let pairing = pending[0]["pairing_id"].clone();
    assert!(pairing.is_string(), "{pending}");

    note(&app, &session, "note_o1", "shared").await;
    let accept = |body: Value| {
        let app = app.clone();
        let session = session.clone();
        async move {
            send(
                &app,
                Method::POST,
                "/api/v1/proposals/prop_o1/accept",
                Auth::Session(&session),
                Some(body),
            )
            .await
        }
    };
    let (status, body) = accept(json!({ "note_id": "note_o1" })).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let origin = listed_origin(&app, &session, "note_o1").await;
    assert_eq!(origin["pairing_id"], pairing, "{origin}");
    assert_eq!(origin["model"], json!("claude-test"), "{origin}");
    assert_eq!(origin["session_id"], json!("sess-o1"), "{origin}");

    // An undo body that does not parse is refused, not read as none.
    let undo = |body: Option<Value>| {
        let app = app.clone();
        let session = session.clone();
        async move {
            send(
                &app,
                Method::POST,
                "/api/v1/proposals/prop_o1/undo",
                Auth::Session(&session),
                body,
            )
            .await
        }
    };
    let (status, body) = undo(Some(json!({ "note_id": 7 }))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    let (status, body) = undo(Some(json!({ "note_id": "note_o1" }))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(listed_origin(&app, &session, "note_o1").await, Value::Null);

    // Accepted again: recorded again.
    let (status, body) = accept(json!({ "note_id": "note_o1" })).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        listed_origin(&app, &session, "note_o1").await["pairing_id"],
        pairing
    );
}

/// An undo with no body, as an older client sends it, still undoes.
#[tokio::test]
async fn an_undo_with_no_body_still_undoes() {
    let app = test_app().await;
    let Signup { session, account } = signup_with_door(&app).await;
    let (_, token) = approved_bridge(&app, &session, &account).await;
    let (status, proposed) = send(
        &app,
        Method::POST,
        "/api/v1/bridge/proposals",
        Auth::Bridge(&token),
        Some(
            json!({ "proposal_id": "prop_o2", "body": "Ym9keQ", "meta": "bWV0YQ", "seal_key": 1 }),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{proposed}");
    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/proposals/prop_o2/accept",
        Auth::Session(&session),
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = send(
        &app,
        Method::POST,
        "/api/v1/proposals/prop_o2/undo",
        Auth::Session(&session),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["status"], json!("pending"), "{body}");
}

/// The events the app's notices are built from: each one a bridge caused, or
/// that connects or disconnects one, names the bridge and nothing from a note.
#[tokio::test]
async fn bridge_events_name_the_bridge_and_nothing_from_a_note() {
    let (app, db) = test_app_and_db().await;
    let Signup { session, account } = signup_with_door(&app).await;
    note(&app, &session, "note_trusted05", "trusted").await;
    note(&app, &session, "note_shared05", "shared").await;
    let (_, token) = approved_bridge(&app, &session, &account).await;
    let bridge_id = bridge_id_of(&token).to_string();

    let head = |id: &'static str| {
        let app = app.clone();
        let token = token.clone();
        async move {
            let (_, h) = send(
                &app,
                Method::GET,
                &format!("/api/v1/bridge/notes/{id}"),
                Auth::Bridge(&token),
                None,
            )
            .await;
            h["snapshot_id"].as_str().unwrap().to_string()
        }
    };
    let edit = |id: &str, pid: &str, base: &str| {
        json!({
            "proposal_id": pid, "target_note_id": id, "base_snapshot_id": base,
            "body": "Ym9keQ", "meta": "bWV0YQ", "seal_key": 1, "model": "test-model",
            "apply": { "snapshot_id": format!("snap_{pid}"), "payload": "bmV3" }
        })
    };
    // One waits for review, one lands in the trusted note.
    let base = head("note_shared05").await;
    let (_, body) = send(
        &app,
        Method::POST,
        "/api/v1/bridge/proposals",
        Auth::Bridge(&token),
        Some(edit("note_shared05", "prop_e1", &base)),
    )
    .await;
    assert_eq!(body["status"], json!("pending"), "{body}");
    let base = head("note_trusted05").await;
    let (_, body) = send(
        &app,
        Method::POST,
        "/api/v1/bridge/proposals",
        Auth::Bridge(&token),
        Some(edit("note_trusted05", "prop_e2", &base)),
    )
    .await;
    assert_eq!(body["status"], json!("applied"), "{body}");
    // Disconnected from one tab: that tab is not told what it did itself.
    let (status, _) = send(
        &app,
        Method::DELETE,
        &format!("/api/v1/bridges/{bridge_id}"),
        Auth::SessionFromTab(&session, "tab-1"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    let events: Vec<Value> = superstow_db::events::drain_since(&db, &account, 0)
        .await
        .unwrap()
        .iter()
        .map(|e| serde_json::from_str(&e.payload).unwrap())
        .collect();
    let named: Vec<(String, Option<String>)> = events
        .iter()
        .filter(|e| e["bridge_id"] == json!(bridge_id))
        .map(|e| {
            (
                e["type"].as_str().unwrap().to_string(),
                e["proposal"]["status"].as_str().map(str::to_string),
            )
        })
        .collect();
    assert_eq!(
        named,
        vec![
            ("bridge.connected".to_string(), None),
            ("proposal.created".to_string(), Some("pending".to_string())),
            (
                "proposal.resolved".to_string(),
                Some("accepted".to_string())
            ),
            ("bridge.disconnected".to_string(), None),
        ],
        "{events:?}"
    );
    let disconnected = events
        .iter()
        .find(|e| e["type"] == json!("bridge.disconnected"))
        .unwrap();
    assert_eq!(disconnected["origin"], json!("tab-1"));
    // Nothing a bridge sent about a note is in the stream: not its body, its
    // sealed metadata, its new text or its model.
    let all = serde_json::to_string(&events).unwrap();
    for sent in ["Ym9keQ", "bWV0YQ", "bmV3", "test-model"] {
        assert!(!all.contains(sent), "{sent} in {all}");
    }
}
