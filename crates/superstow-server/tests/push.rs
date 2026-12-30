//! Web Push: subscriptions through the routes, and what the dispatcher sends
//! for real engine events, under a clock the test moves and a sender that
//! records instead of posting. The HTTP sender itself is tried against a
//! local server at the end.

mod common;

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::http::{Method, StatusCode};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use common::*;
use serde_json::{json, Value};
use superstow_crypto::webpush::VapidKey;
use superstow_db::{
    bridges::{self, BridgeRow, NewBridge},
    pool::test_pool,
    push_subscriptions::PushSubscriptionRow,
    DbPool,
};
use superstow_server::push::{
    sender::BoxFuture, Dispatcher, ManualClock, PushConfig, PushMessage, PushSender, SendOutcome,
};
use superstow_server::{build_router, routes::bridge::LATEST_BRIDGE_VERSION, AppState};
use tower::ServiceExt;

// ─── harness ───────────────────────────────────────────────────────────────

/// Where the test clock starts: any fixed time.
const START: u64 = 1_900_000_000_000;

/// A sender that records each push and answers from a script (then with
/// `Delivered`).
#[derive(Default)]
struct FakeSender {
    sent: Mutex<Vec<(String, PushMessage)>>,
    script: Mutex<VecDeque<SendOutcome>>,
}

impl PushSender for FakeSender {
    fn send<'a>(
        &'a self,
        to: &'a PushSubscriptionRow,
        message: &'a PushMessage,
    ) -> BoxFuture<'a, SendOutcome> {
        self.sent
            .lock()
            .unwrap()
            .push((to.session_id.clone(), message.clone()));
        let outcome = self
            .script
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(SendOutcome::Delivered);
        Box::pin(async move { outcome })
    }
}

/// One push as a device would show it.
#[derive(Debug, Clone)]
struct Shown {
    session: String,
    /// Seconds after `START` it was sent.
    at: u64,
    title: String,
    tag: String,
    alert: bool,
    payload: Value,
}

fn config() -> PushConfig {
    PushConfig {
        key: VapidKey::generate(),
        subject: "mailto:ops@superstow.test".into(),
        public_url: "https://superstow.test".into(),
    }
}

struct Harness {
    app: axum::Router,
    db: DbPool,
    state: AppState,
    dispatcher: Dispatcher,
    clock: Arc<ManualClock>,
    sender: Arc<FakeSender>,
    shown: Vec<Shown>,
    account: String,
    session: String,
}

impl Harness {
    async fn new() -> Self {
        let db = test_pool().await;
        let clock = Arc::new(ManualClock::starting_at(START));
        let sender = Arc::new(FakeSender::default());
        let (state, dispatcher) =
            AppState::for_tests_with_push(db.clone(), config(), sender.clone(), clock.clone());
        let app = build_router(state.clone());
        let Signup { account, session } = signup_with_door(&app).await;
        Self {
            app,
            db,
            state,
            dispatcher,
            clock,
            sender,
            shown: Vec::new(),
            account,
            session,
        }
    }

    /// Turn notifications on for the session `token` names.
    async fn subscribe(&self, token: &str) {
        let (status, body) = send(
            &self.app,
            Method::PUT,
            "/api/v1/push/subscription",
            Auth::Session(token),
            Some(subscription(token)),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }

    /// A bridge of this account, named `label`.
    async fn bridge(&self, id: &str, label: &str) -> BridgeRow {
        let version = bridges::shared_key_version(&self.db, &self.account)
            .await
            .unwrap();
        bridges::insert_bridge(
            &self.db,
            &NewBridge {
                pairing_id: id,
                account_id: &self.account,
                label,
                public_key: id,
                wrapped_shared_key: "d3JhcA",
                shared_key_version: version,
                now: "2026-12-01T00:00:00Z",
            },
        )
        .await
        .unwrap();
        bridges::get_bridge(&self.db, id).await.unwrap().unwrap()
    }

    /// The bridge files a new note: it waits for review, or with `lands` it
    /// lands at once in a trusted folder.
    async fn propose(&self, bridge: &BridgeRow, proposal_id: &str, lands: bool) {
        let seal_key = bridges::shared_key_version(&self.db, &self.account)
            .await
            .unwrap();
        let mut input = json!({
            "proposal_id": proposal_id, "body": "Ym9keQ", "meta": "bWV0YQ", "seal_key": seal_key,
            "model": "test-model",
        });
        if lands {
            input["apply"] = json!({
                "snapshot_id": format!("snap_{proposal_id}"), "payload": "bmV3",
                "note_id": format!("note_{proposal_id}"), "note_meta": "bWV0YQ",
            });
        }
        let outcome = self
            .state
            .engine
            .submit_bridge_proposal(bridge, serde_json::from_value(input).unwrap())
            .await
            .unwrap();
        assert_eq!(outcome.applied, lands);
    }

    fn now(&self) -> u64 {
        use superstow_server::push::Clock;
        self.clock.now_ms()
    }

    /// Run the dispatcher up to `secs` after `START`, doing each piece of work
    /// at the moment it falls due, and record what was sent.
    async fn run_to(&mut self, secs: u64) {
        let until = START + secs * 1000;
        self.dispatcher.pump();
        for _ in 0..10_000 {
            match self.dispatcher.next_due() {
                Some(due) if due <= until => {
                    self.clock.set(due.max(self.now()));
                    self.send_due().await;
                }
                _ => {
                    self.clock.set(until.max(self.now()));
                    return;
                }
            }
        }
        panic!("the dispatcher never settled");
    }

    async fn send_due(&mut self) {
        let at = (self.now() - START) / 1000;
        for delivery in self.dispatcher.due().await {
            let before = self.sender.sent.lock().unwrap().len();
            delivery
                .send(&self.state.engine, self.sender.as_ref())
                .await;
            let sent = self.sender.sent.lock().unwrap();
            for (session, message) in &sent[before..] {
                let payload: Value = serde_json::from_str(&message.payload).unwrap();
                self.shown.push(Shown {
                    session: session.clone(),
                    at,
                    title: payload["notification"]["title"].as_str().unwrap().into(),
                    tag: message.tag.clone(),
                    alert: payload["superstow"]["renotify"] == json!(true),
                    payload,
                });
            }
        }
    }

    /// Run until every open burst has closed.
    async fn settle(&mut self) {
        let at = (self.now() - START) / 1000;
        self.run_to(at + 2 * 3600).await;
    }
}

/// A browser's subscription for the session `token` names: a real P-256 point
/// and a 16 byte secret, at Google's push service.
fn subscription(token: &str) -> Value {
    json!({
        "endpoint": format!("https://fcm.googleapis.com/fcm/send/{token}"),
        "keys": {
            "p256dh": VapidKey::generate().public_key(),
            "auth": URL_SAFE_NO_PAD.encode([9u8; 16]),
        },
    })
}

fn session_id(token: &str) -> String {
    superstow_crypto::session_id_for(token)
}

async fn status(app: &axum::Router, token: &str) -> Value {
    let (status, body) = send(app, Method::GET, "/api/v1/push", Auth::Session(token), None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body
}

// ─── routes ────────────────────────────────────────────────────────────────

#[tokio::test]
async fn a_server_without_a_key_says_notifications_are_not_available() {
    let app = test_app().await;
    let Signup { session, .. } = signup(&app).await;
    let body = status(&app, &session).await;
    assert_eq!(body["available"], json!(false));
    assert_eq!(body["public_key"], Value::Null);
    let (code, _) = send(
        &app,
        Method::PUT,
        "/api/v1/push/subscription",
        Auth::Session(&session),
        Some(subscription(&session)),
    )
    .await;
    assert_eq!(code, StatusCode::NOT_FOUND);

    let h = Harness::new().await;
    let body = status(&h.app, &h.session).await;
    assert_eq!(body["available"], json!(true));
    let key = h.state.push.as_ref().unwrap().config.key.public_key();
    assert_eq!(body["public_key"], json!(key));
}

#[tokio::test]
async fn a_device_turns_notifications_on_sets_its_switches_and_turns_them_off() {
    let h = Harness::new().await;
    assert_eq!(status(&h.app, &h.session).await["subscribed"], json!(false));

    h.subscribe(&h.session).await;
    let body = status(&h.app, &h.session).await;
    assert_eq!(
        (&body["subscribed"], &body["waiting"], &body["landed"]),
        (&json!(true), &json!(true), &json!(true)),
        "both switches start on"
    );

    let mut off = subscription(&h.session);
    off["landed"] = json!(false);
    send(
        &h.app,
        Method::PUT,
        "/api/v1/push/subscription",
        Auth::Session(&h.session),
        Some(off),
    )
    .await;
    let body = status(&h.app, &h.session).await;
    assert_eq!(
        (&body["waiting"], &body["landed"]),
        (&json!(true), &json!(false))
    );

    let (code, _) = send(
        &h.app,
        Method::DELETE,
        "/api/v1/push/subscription",
        Auth::Session(&h.session),
        None,
    )
    .await;
    assert_eq!(code, StatusCode::NO_CONTENT);
    assert_eq!(status(&h.app, &h.session).await["subscribed"], json!(false));
}

#[tokio::test]
async fn a_subscription_the_server_should_not_post_to_is_refused() {
    let h = Harness::new().await;
    let good = subscription(&h.session);
    let with = |path: &str, value: Value| {
        let mut body = good.clone();
        *body.pointer_mut(path).unwrap() = value;
        body
    };
    let cases = [
        (
            "plain http",
            with("/endpoint", json!("http://fcm.googleapis.com/fcm/send/x")),
        ),
        (
            "another port",
            with("/endpoint", json!("https://fcm.googleapis.com:8443/x")),
        ),
        (
            "not a push service",
            with("/endpoint", json!("https://evil.example/fcm")),
        ),
        (
            "a local address",
            with("/endpoint", json!("https://127.0.0.1/x")),
        ),
        (
            "a key off the curve",
            with("/keys/p256dh", json!(URL_SAFE_NO_PAD.encode([4u8; 65]))),
        ),
        (
            "a short secret",
            with("/keys/auth", json!(URL_SAFE_NO_PAD.encode([1u8; 8]))),
        ),
    ];
    for (what, body) in cases {
        let (code, _) = send(
            &h.app,
            Method::PUT,
            "/api/v1/push/subscription",
            Auth::Session(&h.session),
            Some(body),
        )
        .await;
        assert_eq!(code, StatusCode::BAD_REQUEST, "{what}");
    }
    assert_eq!(status(&h.app, &h.session).await["subscribed"], json!(false));
}

/// One browser's endpoint, however it is spelled, is one device: saved from
/// another account's session it moves there.
#[tokio::test]
async fn an_endpoint_saved_from_another_accounts_session_moves_there() {
    let h = Harness::new().await;
    let other = signup_as(&h.app, &"b".repeat(64)).await;
    let endpoint = "https://fcm.googleapis.com/fcm/send/abc";
    for spelling in [
        endpoint,
        "HTTPS://FCM.GoogleAPIs.com/fcm/send/abc",
        "https://fcm.googleapis.com:443/fcm/send/abc",
        "https://fcm.googleapis.com/fcm/./send/abc",
    ] {
        let mut body = subscription(&h.session);
        body["endpoint"] = json!(endpoint);
        send(
            &h.app,
            Method::PUT,
            "/api/v1/push/subscription",
            Auth::Session(&h.session),
            Some(body.clone()),
        )
        .await;
        body["endpoint"] = json!(spelling);
        let (code, _) = send(
            &h.app,
            Method::PUT,
            "/api/v1/push/subscription",
            Auth::Session(&other.session),
            Some(body),
        )
        .await;
        assert_eq!(code, StatusCode::OK, "{spelling}");
        assert_eq!(
            status(&h.app, &h.session).await["subscribed"],
            json!(false),
            "{spelling} left the first account subscribed too"
        );
        assert_eq!(
            status(&h.app, &other.session).await["subscribed"],
            json!(true)
        );
    }
}

/// An unlock signs the device in afresh and its app sends the subscription
/// again with no switches: the person's choices go with the device to the new
/// session, and never to another account.
#[tokio::test]
async fn a_new_session_of_the_same_device_keeps_its_switches() {
    let h = Harness::new().await;
    let mut body = subscription(&h.session);
    body["landed"] = json!(false);
    send(
        &h.app,
        Method::PUT,
        "/api/v1/push/subscription",
        Auth::Session(&h.session),
        Some(body.clone()),
    )
    .await;

    let resend = |body: &Value| {
        let mut b = body.clone();
        b.as_object_mut().unwrap().remove("waiting");
        b.as_object_mut().unwrap().remove("landed");
        b
    };
    let unlocked = sign_in_token(&h.app, &h.account).await;
    let (code, _) = send(
        &h.app,
        Method::PUT,
        "/api/v1/push/subscription",
        Auth::Session(&unlocked),
        Some(resend(&body)),
    )
    .await;
    assert_eq!(code, StatusCode::OK);
    let now = status(&h.app, &unlocked).await;
    assert_eq!(
        (&now["waiting"], &now["landed"]),
        (&json!(true), &json!(false))
    );
    assert_eq!(status(&h.app, &h.session).await["subscribed"], json!(false));

    // The same session sending it again keeps them too.
    send(
        &h.app,
        Method::PUT,
        "/api/v1/push/subscription",
        Auth::Session(&unlocked),
        Some(resend(&body)),
    )
    .await;
    assert_eq!(status(&h.app, &unlocked).await["landed"], json!(false));

    let stranger = signup_as(&h.app, &"c".repeat(64)).await;
    send(
        &h.app,
        Method::PUT,
        "/api/v1/push/subscription",
        Auth::Session(&stranger.session),
        Some(resend(&body)),
    )
    .await;
    assert_eq!(
        status(&h.app, &stranger.session).await["landed"],
        json!(true),
        "another account starts afresh"
    );
}

#[tokio::test]
async fn an_account_has_notifications_on_twenty_devices_at_most() {
    let h = Harness::new().await;
    for _ in 0..20 {
        let token = sign_in_token(&h.app, &h.account).await;
        h.subscribe(&token).await;
    }
    let (code, _) = send(
        &h.app,
        Method::PUT,
        "/api/v1/push/subscription",
        Auth::Session(&h.session),
        Some(subscription(&h.session)),
    )
    .await;
    assert!(code.is_client_error(), "{code}");
    assert_eq!(status(&h.app, &h.session).await["subscribed"], json!(false));
}

#[tokio::test]
async fn the_test_notification_goes_to_this_device() {
    let h = Harness::new().await;
    let (code, _) = send(
        &h.app,
        Method::POST,
        "/api/v1/push/test",
        Auth::Session(&h.session),
        None,
    )
    .await;
    assert_eq!(code, StatusCode::NOT_FOUND, "nothing to send to yet");

    h.subscribe(&h.session).await;
    let other = sign_in_token(&h.app, &h.account).await;
    h.subscribe(&other).await;
    let (code, _) = send(
        &h.app,
        Method::POST,
        "/api/v1/push/test",
        Auth::Session(&h.session),
        None,
    )
    .await;
    assert_eq!(code, StatusCode::ACCEPTED);
    for _ in 0..100 {
        if !h.sender.sent.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let sent = h.sender.sent.lock().unwrap().clone();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].0, session_id(&h.session));
    let payload: Value = serde_json::from_str(&sent[0].1.payload).unwrap();
    assert_eq!(payload["superstow"]["kind"], json!("test"));
    assert_eq!(
        payload["notification"]["navigate"],
        json!("https://superstow.test/settings#preferences")
    );
}

/// The routes a session can call over and over, each held to its budget per
/// session: another session of the same account keeps its own.
#[tokio::test]
async fn saving_a_subscription_and_test_notifications_are_rate_limited_per_session() {
    let cases = [
        (Method::PUT, "/api/v1/push/subscription", 10),
        (Method::POST, "/api/v1/push/test", 5),
    ];
    for (method, uri, budget) in cases {
        let h = Harness::new().await;
        h.subscribe(&h.session).await;
        let body = (method == Method::PUT).then(|| subscription(&h.session));
        let call = |token: String| {
            let (app, method, body) = (h.app.clone(), method.clone(), body.clone());
            async move { send(&app, method, uri, Auth::Session(&token), body).await }
        };
        // One went already for the PUT, in `subscribe`.
        let spent = usize::from(method == Method::PUT);
        for n in spent..budget {
            let (code, body) = call(h.session.clone()).await;
            assert!(code.is_success(), "{uri} call {n}: {code} {body}");
        }
        let (code, _) = call(h.session.clone()).await;
        assert_eq!(code, StatusCode::TOO_MANY_REQUESTS, "{uri}");

        let other = sign_in_token(&h.app, &h.account).await;
        h.subscribe(&other).await;
        assert!(call(other).await.0.is_success(), "{uri}: another session");
    }
}

// ─── dispatcher ────────────────────────────────────────────────────────────

#[tokio::test]
async fn twenty_proposals_in_three_minutes_make_at_most_three_pushes_with_the_true_count() {
    let mut h = Harness::new().await;
    h.subscribe(&h.session).await;
    let bridge = h.bridge("pair_devvps", "dev-vps").await;
    for i in 0..20u64 {
        h.run_to(i * 9).await;
        h.propose(&bridge, &format!("prop_{i:02}"), false).await;
    }
    h.settle().await;

    let shown = &h.shown;
    assert!((1..=3).contains(&shown.len()), "{shown:#?}");
    assert!(
        shown.iter().all(|s| s.tag == "waiting-pair_devvps"),
        "{shown:#?}"
    );
    assert_eq!(shown.last().unwrap().title, "20 proposals from dev-vps");
    assert!(shown[0].alert, "the first one alerts");
    assert!(
        shown[1..].iter().all(|s| !s.alert),
        "later ones replace it quietly"
    );
    assert!(shown[0].at <= 30, "the first goes within about 15 seconds");
}

#[tokio::test]
async fn two_bridges_make_two_notifications() {
    let mut h = Harness::new().await;
    h.subscribe(&h.session).await;
    let a = h.bridge("pair_aaaa", "laptop").await;
    let b = h.bridge("pair_bbbb", "dev-vps").await;
    h.propose(&a, "prop_a1", false).await;
    h.propose(&b, "prop_b1", false).await;
    h.propose(&b, "prop_b2", false).await;
    h.settle().await;

    let mut titles: Vec<_> = h
        .shown
        .iter()
        .map(|s| (s.tag.clone(), s.title.clone()))
        .collect();
    titles.sort();
    assert_eq!(
        titles,
        [
            ("waiting-pair_aaaa".into(), "1 proposal from laptop".into()),
            (
                "waiting-pair_bbbb".into(),
                "2 proposals from dev-vps".into()
            ),
        ]
    );
}

#[tokio::test]
async fn a_landed_burst_counts_only_its_own_writes() {
    let mut h = Harness::new().await;
    h.subscribe(&h.session).await;
    let bridge = h.bridge("pair_devvps", "dev-vps").await;
    for i in 0..3 {
        h.propose(&bridge, &format!("prop_one{i}"), true).await;
    }
    h.run_to(10 * 60).await;
    for i in 0..2 {
        h.propose(&bridge, &format!("prop_two{i}"), true).await;
    }
    h.settle().await;

    let shown: Vec<_> = h.shown.iter().map(|s| s.title.as_str()).collect();
    assert_eq!(
        shown,
        [
            "3 changes from dev-vps saved",
            "2 changes from dev-vps saved"
        ]
    );
    assert_ne!(h.shown[0].tag, h.shown[1].tag, "separate notifications");
    assert!(h.shown[0].tag.starts_with("landed-pair_devvps-"));
}

#[tokio::test]
async fn nothing_is_sent_once_the_queue_is_empty() {
    let mut h = Harness::new().await;
    h.subscribe(&h.session).await;
    let bridge = h.bridge("pair_devvps", "dev-vps").await;
    h.propose(&bridge, "prop_gone", false).await;
    // Reviewed in another tab before the first send.
    let (code, _) = send(
        &h.app,
        Method::POST,
        "/api/v1/proposals/prop_gone/reject",
        Auth::Session(&h.session),
        Some(json!({})),
    )
    .await;
    assert_eq!(code, StatusCode::OK);
    h.settle().await;
    assert!(h.shown.is_empty(), "{:#?}", h.shown);
}

#[tokio::test]
async fn a_device_looking_at_the_app_from_any_session_expired_or_switched_off_is_not_sent_to() {
    let mut h = Harness::new().await;
    let looking = h.session.clone();
    let away = sign_in_token(&h.app, &h.account).await;
    let landed_off = sign_in_token(&h.app, &h.account).await;
    let expired = sign_in_token(&h.app, &h.account).await;
    let looking_elsewhere = sign_in_token(&h.app, &h.account).await;
    h.subscribe(&looking).await;
    h.subscribe(&away).await;
    h.subscribe(&expired).await;
    h.subscribe(&looking_elsewhere).await;
    // Its session ran out; the sweep has not removed it yet.
    sqlx::query("UPDATE sessions SET expires_at = '2000-01-01T00:00:00Z' WHERE session_id = ?")
        .bind(session_id(&expired))
        .execute(&h.db)
        .await
        .unwrap();
    let mut body = subscription(&landed_off);
    body["landed"] = json!(false);
    send(
        &h.app,
        Method::PUT,
        "/api/v1/push/subscription",
        Auth::Session(&landed_off),
        Some(body),
    )
    .await;

    let mut tab = h
        .state
        .presence
        .connection(&session_id(&looking), &h.account);
    tab.set(true, None);
    // The app is in front on the device behind `looking_elsewhere`, but its
    // realtime connection signed in as another session (another tab's, say):
    // it names the device by its push endpoint.
    let mut other_tab = h.state.presence.connection("another-session", &h.account);
    let endpoint = subscription(&looking_elsewhere)["endpoint"]
        .as_str()
        .unwrap()
        .to_string();
    other_tab.set(true, Some(endpoint));
    let bridge = h.bridge("pair_devvps", "dev-vps").await;
    h.propose(&bridge, "prop_wait", false).await;
    h.propose(&bridge, "prop_land", true).await;
    let (_, old) = approved_bridge(&h.app, &h.session, &h.account).await;
    session_as(&h.app, &old, Some("superstow-bridge/0.0.1")).await;
    h.settle().await;

    let mut got: Vec<_> = h
        .shown
        .iter()
        .map(|s| {
            (
                s.session.clone(),
                s.tag.split('-').next().unwrap().to_string(),
            )
        })
        .collect();
    got.sort();
    let mut expected = vec![
        (session_id(&away), "landed".to_string()),
        (session_id(&away), "update".to_string()),
        (session_id(&away), "waiting".to_string()),
        (session_id(&landed_off), "update".to_string()),
        (session_id(&landed_off), "waiting".to_string()),
    ];
    expected.sort();
    assert_eq!(got, expected);

    // Hidden again (or closed), it is sent to as before.
    drop(tab);
    drop(other_tab);
    h.shown.clear();
    h.propose(&bridge, "prop_wait2", false).await;
    h.settle().await;
    assert!(h.shown.iter().any(|s| s.session == session_id(&looking)));
}

/// One notification an account for each new version, however many of its
/// bridges are old and however often they call; and none is used up while
/// there is no device to send it to, or the only one has the app in front.
#[tokio::test]
async fn an_account_is_told_once_of_each_newer_bridge() {
    let mut h = Harness::new().await;
    let (_, laptop) = approved_bridge(&h.app, &h.session, &h.account).await;
    let (_, desk) = approved_bridge(&h.app, &h.session, &h.account).await;
    let agent = "superstow-bridge/0.0.1";
    let old = Some(agent);

    session_as(&h.app, &laptop, old).await;
    h.settle().await;
    assert!(h.shown.is_empty(), "no device yet: {:#?}", h.shown);

    h.subscribe(&h.session).await;
    let mut tab = h
        .state
        .presence
        .connection(&session_id(&h.session), &h.account);
    tab.set(true, None);
    session_as(&h.app, &laptop, old).await;
    h.settle().await;
    assert!(h.shown.is_empty(), "looking: {:#?}", h.shown);
    drop(tab);

    // Another kind of bridge call, and more than one bridge and call.
    let auth = Auth::Bridge(&laptop);
    let mut call = request(Method::GET, "/api/v1/bridge/notes", auth, None);
    call.headers_mut()
        .insert("user-agent", agent.parse().unwrap());
    let status = h.app.clone().oneshot(call).await.unwrap().status();
    assert_eq!(status, StatusCode::OK);
    session_as(&h.app, &laptop, old).await;
    session_as(&h.app, &desk, old).await;
    h.settle().await;
    session_as(&h.app, &desk, old).await;
    h.settle().await;
    assert_eq!(h.shown.len(), 1, "{:#?}", h.shown);

    let payload = &h.shown[0].payload;
    assert!(h.shown[0].title.contains(LATEST_BRIDGE_VERSION));
    assert_eq!(payload["superstow"]["kind"], json!("update"));
    assert_eq!(
        payload["notification"]["navigate"],
        json!("https://superstow.test/settings#bridges")
    );
    // The name is the agent's to choose, and has no place here.
    assert!(!payload.to_string().contains("test laptop"), "{payload}");

    // Told of an earlier version, it is told of this one.
    sqlx::query("UPDATE accounts SET bridge_update_told = '0.0.2'")
        .execute(&h.db)
        .await
        .unwrap();
    session_as(&h.app, &desk, old).await;
    h.settle().await;
    assert_eq!(h.shown.len(), 2, "{:#?}", h.shown);
}

#[tokio::test]
async fn nothing_is_said_of_a_newer_bridge_without_an_old_one_or_with_both_switches_off() {
    let latest = format!("superstow-bridge/{LATEST_BRIDGE_VERSION}");
    let old = "superstow-bridge/0.0.1";
    for (why, user_agent, switches) in [
        ("the latest", Some(latest.as_str()), true),
        ("a build after it", Some("superstow-bridge/99.0.0"), true),
        ("no version", None, true),
        ("switched off", Some(old), false),
    ] {
        let mut h = Harness::new().await;
        let mut body = subscription(&h.session);
        body["waiting"] = json!(switches);
        body["landed"] = json!(switches);
        let auth = Auth::Session(&h.session);
        let uri = "/api/v1/push/subscription";
        let (status, _) = send(&h.app, Method::PUT, uri, auth, Some(body.clone())).await;
        assert_eq!(status, StatusCode::OK);
        let (_, token) = approved_bridge(&h.app, &h.session, &h.account).await;
        session_as(&h.app, &token, user_agent).await;
        h.settle().await;
        assert!(h.shown.is_empty(), "{why}: {:#?}", h.shown);

        // It was not used up: an old bridge tells once a switch is on.
        body["landed"] = json!(true);
        let auth = Auth::Session(&h.session);
        send(&h.app, Method::PUT, uri, auth, Some(body)).await;
        session_as(&h.app, &token, Some(old)).await;
        h.settle().await;
        assert_eq!(h.shown.len(), 1, "{why}: {:#?}", h.shown);
    }
}

/// Two sends of one notification to one device go in order, and one that a
/// newer send has overtaken is dropped: the device never ends on an older
/// count.
#[tokio::test]
async fn a_send_overtaken_by_a_newer_one_of_the_same_notification_is_dropped() {
    let mut h = Harness::new().await;
    h.subscribe(&h.session).await;
    let bridge = h.bridge("pair_devvps", "dev-vps").await;
    h.propose(&bridge, "prop_1", false).await;
    h.dispatcher.pump();
    h.clock.set(START + 15_000);
    let first = h.dispatcher.due().await;
    h.propose(&bridge, "prop_2", false).await;
    h.dispatcher.pump();
    h.clock.set(START + 135_000);
    let second = h.dispatcher.due().await;
    assert_eq!((first.len(), second.len()), (1, 1));

    for delivery in second.into_iter().chain(first) {
        delivery.send(&h.state.engine, h.sender.as_ref()).await;
    }
    let sent = h.sender.sent.lock().unwrap();
    let titles: Vec<_> = sent
        .iter()
        .map(|(_, m)| {
            serde_json::from_str::<Value>(&m.payload).unwrap()["notification"]["title"].clone()
        })
        .collect();
    assert_eq!(titles, [json!("2 proposals from dev-vps")]);
}

/// A burst whose devices or count cannot be read (the database failed) is
/// tried again, and sends once it can.
#[tokio::test]
async fn a_burst_that_cannot_be_read_is_tried_again() {
    let mut h = Harness::new().await;
    h.subscribe(&h.session).await;
    let bridge = h.bridge("pair_devvps", "dev-vps").await;
    h.propose(&bridge, "prop_one", false).await;
    let db = h.db.clone();
    let set_aside = |sql: &'static str| {
        let db = db.clone();
        async move { sqlx::query(sql).execute(&db).await.unwrap() }
    };
    set_aside("ALTER TABLE push_subscriptions RENAME TO push_subscriptions_aside").await;
    h.run_to(60).await;
    assert!(h.shown.is_empty());

    set_aside("ALTER TABLE push_subscriptions_aside RENAME TO push_subscriptions").await;
    h.run_to(90).await;
    let titles: Vec<_> = h.shown.iter().map(|s| s.title.as_str()).collect();
    assert_eq!(titles, ["1 proposal from dev-vps"]);
}

#[tokio::test]
async fn a_device_gets_at_most_twenty_an_hour_and_the_rest_after() {
    let mut h = Harness::new().await;
    h.subscribe(&h.session).await;
    for i in 0..25 {
        let bridge = h
            .bridge(&format!("pair_{i:04}"), &format!("bridge {i}"))
            .await;
        h.propose(&bridge, &format!("prop_{i:02}"), false).await;
    }
    h.settle().await;

    assert_eq!(h.shown.len(), 25, "the rest still come");
    let first_hour = h.shown.iter().filter(|s| s.at < 3600).count();
    assert_eq!(first_hour, 20);
}

#[tokio::test]
async fn a_persons_own_review_and_a_bridge_disconnecting_send_nothing() {
    let mut h = Harness::new().await;
    h.subscribe(&h.session).await;
    let bridge = h.bridge("pair_devvps", "dev-vps").await;
    h.propose(&bridge, "prop_accept", false).await;
    h.propose(&bridge, "prop_reject", false).await;
    h.settle().await;
    h.shown.clear();

    let token = h.session.clone();
    for (method, uri, body) in [
        (
            Method::POST,
            "/api/v1/proposals/prop_accept/accept",
            json!({}),
        ),
        // Back in the queue, but not news: the person put it there.
        (
            Method::POST,
            "/api/v1/proposals/prop_accept/undo",
            json!({}),
        ),
        (
            Method::POST,
            "/api/v1/proposals/prop_reject/reject",
            json!({}),
        ),
    ] {
        let (code, out) = send(&h.app, method, uri, Auth::Session(&token), Some(body)).await;
        assert_eq!(code, StatusCode::OK, "{uri}: {out}");
    }
    let (code, _) = send(
        &h.app,
        Method::DELETE,
        "/api/v1/bridges/pair_devvps",
        Auth::Session(&token),
        None,
    )
    .await;
    assert_eq!(code, StatusCode::NO_CONTENT);
    h.settle().await;
    assert!(h.shown.is_empty(), "{:#?}", h.shown);
}

#[tokio::test]
async fn a_notification_holds_the_bridge_name_and_a_count_and_nothing_from_a_note() {
    let mut h = Harness::new().await;
    h.subscribe(&h.session).await;
    let bridge = h.bridge("pair_devvps", "dev-vps").await;
    h.propose(&bridge, "prop_wait", false).await;
    h.propose(&bridge, "prop_land", true).await;
    h.settle().await;
    assert_eq!(h.shown.len(), 2);

    for shown in &h.shown {
        let payload = &shown.payload;
        let keys = |v: &Value| {
            let mut k: Vec<String> = v.as_object().unwrap().keys().cloned().collect();
            k.sort();
            k
        };
        assert_eq!(keys(payload), ["notification", "superstow", "web_push"]);
        assert_eq!(
            keys(&payload["notification"]),
            ["body", "navigate", "silent", "tag", "title"]
        );
        assert_eq!(keys(&payload["superstow"]), ["kind", "renotify"]);
        let text = payload.to_string();
        for leak in [
            "prop_wait",
            "prop_land",
            "note_prop_land",
            "snap_prop_land",
            "Ym9keQ",
            "bmV3",
            "bWV0YQ",
            "test-model",
        ] {
            assert!(!text.contains(leak), "{leak} in {text}");
        }
        let navigate = payload["notification"]["navigate"].as_str().unwrap();
        assert!(
            [
                "https://superstow.test/reviewing",
                "https://superstow.test/reviewing/history"
            ]
            .contains(&navigate),
            "{navigate}"
        );
    }
}

/// One landed write from `bridge`, and every send it makes.
async fn one_burst(h: &mut Harness, bridge: &BridgeRow, n: &mut usize) {
    *n += 1;
    h.propose(bridge, &format!("prop_{n:03}"), true).await;
    h.settle().await;
}

#[tokio::test]
async fn a_gone_device_is_dropped_and_so_is_one_that_fails_five_times_running() {
    let mut h = Harness::new().await;
    let bridge = h.bridge("pair_devvps", "dev-vps").await;
    let mut n = 0;
    let script = |h: &Harness, outcomes: &[SendOutcome]| {
        h.sender
            .script
            .lock()
            .unwrap()
            .extend(outcomes.iter().copied());
    };
    async fn subscribed(h: &Harness) -> bool {
        status(&h.app, &h.session).await["subscribed"] == json!(true)
    }

    h.subscribe(&h.session).await;
    script(&h, &[SendOutcome::Gone]);
    one_burst(&mut h, &bridge, &mut n).await;
    assert!(!subscribed(&h).await, "the push service said it is gone");

    h.subscribe(&h.session).await;
    script(&h, &[SendOutcome::Failed; 4]);
    for _ in 0..4 {
        one_burst(&mut h, &bridge, &mut n).await;
    }
    script(&h, &[SendOutcome::Delivered]);
    one_burst(&mut h, &bridge, &mut n).await;
    assert!(subscribed(&h).await, "a success starts the count again");

    script(
        &h,
        &[
            SendOutcome::Refused(403),
            SendOutcome::Failed,
            SendOutcome::Refused(400),
            SendOutcome::Failed,
        ],
    );
    for _ in 0..4 {
        one_burst(&mut h, &bridge, &mut n).await;
    }
    assert!(subscribed(&h).await, "four failures keep it");
    script(&h, &[SendOutcome::Refused(413)]);
    one_burst(&mut h, &bridge, &mut n).await;
    assert!(!subscribed(&h).await, "five failures in a row drop it");
}

// ─── the HTTP sender, against a local push service ─────────────────────────

mod http_sender {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use axum::{body::Bytes, http::HeaderMap, routing::post, Router};
    use std::time::Instant;
    use superstow_crypto::webpush::is_subscription_key;
    use superstow_server::push::message::{burst_message, Kind};

    use superstow_server::push::sender::{client_builder, HttpSender, SendPolicy};

    use super::*;

    /// A push service on a local port; returns its address.
    async fn serve(routes: Router) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, routes).await.unwrap() });
        format!("http://{addr}")
    }

    /// A browser's subscription at `endpoint`.
    fn browser(endpoint: String) -> PushSubscriptionRow {
        browser_of("acct", endpoint)
    }

    /// A browser of `account`'s, subscribed at `endpoint`.
    fn browser_of(account: &str, endpoint: String) -> PushSubscriptionRow {
        PushSubscriptionRow {
            session_id: "sess".into(),
            account_id: account.into(),
            endpoint,
            p256dh: VapidKey::generate().public_key(),
            auth: URL_SAFE_NO_PAD.encode([5u8; 16]),
            notify_waiting: true,
            notify_landed: true,
            created_at: String::new(),
            last_sent_at: None,
            failures: 0,
        }
    }

    /// The sender as the server builds it, less `https` only (the local push
    /// service is plain HTTP), with short waits between tries.
    fn sender(config: &PushConfig) -> HttpSender {
        sender_with(config, SEND_POLICY)
    }

    const SEND_POLICY: SendPolicy = SendPolicy {
        retries: 3,
        first_backoff: Duration::from_millis(5),
        budget: Duration::from_secs(5),
        in_flight: 8,
        per_account: 2,
    };

    fn sender_with(config: &PushConfig, policy: SendPolicy) -> HttpSender {
        HttpSender::with_client(config, client_builder().build().unwrap(), policy)
    }

    fn message() -> PushMessage {
        burst_message(
            "https://superstow.test",
            Kind::Waiting,
            2,
            "dev-vps",
            "waiting-pair_x",
            true,
        )
    }

    #[tokio::test]
    async fn the_push_is_sealed_for_the_browser_and_signed_with_the_server_key() {
        type Seen = Arc<Mutex<Option<(HeaderMap, Bytes)>>>;
        let seen: Seen = Arc::default();
        let keep = seen.clone();
        let base = serve(Router::new().route(
            "/push",
            post(move |headers: HeaderMap, body: Bytes| async move {
                *keep.lock().unwrap() = Some((headers, body));
                StatusCode::CREATED
            }),
        ))
        .await;
        let config = config();
        let row = browser(format!("{base}/push"));
        let message = message();
        assert_eq!(
            sender(&config).send(&row, &message).await,
            SendOutcome::Delivered
        );

        let (headers, body) = seen.lock().unwrap().clone().unwrap();
        let header = |name: &str| headers.get(name).unwrap().to_str().unwrap().to_string();
        assert_eq!(header("content-encoding"), "aes128gcm");
        assert_eq!(header("ttl"), "43200");
        assert_eq!(header("urgency"), "normal");
        assert_eq!(header("topic"), message.topic);
        let authorization = header("authorization");
        assert!(authorization.starts_with("vapid t="));
        assert!(authorization.ends_with(&format!(", k={}", config.key.public_key())));

        // An aes128gcm body: salt, record size, the server's one-off public
        // key, then the sealed record. The encryption itself is checked
        // against the RFC's worked example in superstow-crypto.
        assert_eq!(&body[16..20], &4096u32.to_be_bytes());
        assert_eq!(body[20], 65);
        assert!(is_subscription_key(&URL_SAFE_NO_PAD.encode(&body[21..86])));
        assert_eq!(
            body.len(),
            86 + superstow_crypto::webpush::PADDED_RECORD + 16,
            "padded"
        );
        assert!(
            !String::from_utf8_lossy(&body).contains("dev-vps"),
            "sent sealed"
        );
    }

    #[tokio::test]
    async fn the_push_client_follows_no_redirect() {
        let followed = Arc::new(AtomicUsize::new(0));
        let count = followed.clone();
        let base = serve(
            Router::new()
                .route(
                    "/push",
                    post(|| async { (StatusCode::TEMPORARY_REDIRECT, [("location", "/inside")]) }),
                )
                .route(
                    "/inside",
                    post(move || async move {
                        count.fetch_add(1, Ordering::SeqCst);
                        StatusCode::CREATED
                    }),
                ),
        )
        .await;
        let row = browser(format!("{base}/push"));
        let outcome = sender(&config()).send(&row, &message()).await;
        assert_eq!(outcome, SendOutcome::Refused(307));
        assert_eq!(followed.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn busy_or_failing_push_services_are_tried_again_then_given_up_on() {
        /// Seconds past anything a clock can add.
        const HUGE: &str = "18446744073709551615";
        let cases: &[(&[u16], Option<&str>, SendOutcome, usize)] = &[
            (&[503, 503, 503, 503, 503], None, SendOutcome::Failed, 4),
            (&[429, 500, 201], None, SendOutcome::Delivered, 3),
            (&[410], None, SendOutcome::Gone, 1),
            (&[404], None, SendOutcome::Gone, 1),
            (&[400, 201], None, SendOutcome::Refused(400), 1),
            (&[413, 201], None, SendOutcome::Refused(413), 1),
            // A wait past the budget is not waited out.
            (&[429, 201], Some("3600"), SendOutcome::Failed, 1),
            (&[503, 201], Some(HUGE), SendOutcome::Failed, 1),
        ];
        for (answers, wait, expected, tries) in cases {
            let script = Arc::new(Mutex::new(answers.iter().copied().collect::<VecDeque<_>>()));
            let asked = Arc::new(AtomicUsize::new(0));
            let (script2, asked2, wait) = (script.clone(), asked.clone(), wait.unwrap_or("0"));
            let base = serve(Router::new().route(
                "/push",
                post(move || async move {
                    asked2.fetch_add(1, Ordering::SeqCst);
                    let code = script2.lock().unwrap().pop_front().unwrap_or(201);
                    (StatusCode::from_u16(code).unwrap(), [("retry-after", wait)])
                }),
            ))
            .await;
            let row = browser(format!("{base}/push"));
            let outcome = sender(&config()).send(&row, &message()).await;
            assert_eq!(
                (outcome, asked.load(Ordering::SeqCst)),
                (*expected, *tries),
                "{answers:?}"
            );
        }
    }

    /// One account's push services, slow to answer or asking to wait, take at
    /// most their share of the sends in flight, and none while waiting: another
    /// account's notification still goes at once.
    #[tokio::test]
    async fn one_accounts_slow_or_busy_push_services_do_not_hold_up_another_account() {
        let base = serve(
            Router::new()
                .route(
                    "/slow",
                    post(|| async {
                        tokio::time::sleep(Duration::from_secs(3)).await;
                        StatusCode::CREATED
                    }),
                )
                .route(
                    "/busy",
                    post(|| async { (StatusCode::SERVICE_UNAVAILABLE, [("retry-after", "3")]) }),
                )
                .route("/fast", post(|| async { StatusCode::CREATED })),
        )
        .await;
        let cases = [
            (
                "slow",
                6,
                SendPolicy {
                    in_flight: 2,
                    per_account: 1,
                    ..SEND_POLICY
                },
            ),
            (
                "busy",
                1,
                SendPolicy {
                    in_flight: 1,
                    per_account: 1,
                    ..SEND_POLICY
                },
            ),
        ];
        for (path, sends, policy) in cases {
            let sender = Arc::new(sender_with(&config(), policy));
            for _ in 0..sends {
                let (sender, row) = (
                    sender.clone(),
                    browser_of("noisy", format!("{base}/{path}")),
                );
                tokio::spawn(async move { sender.send(&row, &message()).await });
            }
            tokio::time::sleep(Duration::from_millis(300)).await;

            let started = Instant::now();
            let quiet = browser_of("quiet", format!("{base}/fast"));
            assert_eq!(
                sender.send(&quiet, &message()).await,
                SendOutcome::Delivered
            );
            assert!(
                started.elapsed() < Duration::from_secs(1),
                "{path}: waited {:?}",
                started.elapsed()
            );
        }
    }
}
