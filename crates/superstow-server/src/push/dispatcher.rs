//! Turning agent work into notifications.
//!
//! The dispatcher hears every event the realtime connection gets (the engine's
//! event sink hands each one over without blocking) and keeps the ones the
//! app's notices count: a proposal a bridge filed that waits for review, and a
//! bridge's write that landed without it. A person's own accept, reject or
//! undo carries no bridge, and a bridge connecting or disconnecting is not
//! announced, so neither notifies. The one other thing it hears is that a
//! bridge is older than the latest ([`BRIDGE_OUTDATED`]), from the routes, once
//! an account for each version.
//!
//! A burst of work is one notification, not one per write. Events from one
//! bridge of one kind for one account make a burst, which closes
//! [`BURST`] after its latest event. The first send is [`FIRST_SEND`] after it
//! opens, so a quick flurry is one notification; later ones at most every
//! [`UPDATE_EVERY`] and only when the count changed, with a last one when the
//! burst closes if it changed since. Each replaces the last on the device (one
//! tag per burst). No device gets more than [`DEVICE_HOURLY_CAP`] in an hour;
//! past that its sends wait until the hour allows.
//!
//! Bursts live in memory: a restart drops the open ones, which at worst misses
//! or repeats one notification. The queue itself is always right.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::Value;
use superstow_crypto::webpush;
use superstow_db::push_subscriptions::PushSubscriptionRow;
use superstow_engine::Engine;
use tokio::sync::mpsc;

use super::message::{self, Kind, PushMessage};
use super::presence::Presence;
use super::sender::{PushSender, SendOutcome};
use super::PushConfig;

/// Events of one kind from one bridge this close together are one burst.
/// The app's notices group by the same span: both read it from this file.
pub const BURST: Duration = Duration::from_millis(parse_ms(include_str!(
    "../../../../apps/shell/src/lib/notices/burst-ms.json"
)));

/// A file holding one whole number of milliseconds, read when the server is
/// built: anything else in it fails the build.
const fn parse_ms(text: &str) -> u64 {
    let bytes = text.as_bytes();
    let mut i = 0;
    let mut ms: u64 = 0;
    let mut digits = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'0'..=b'9' => {
                ms = ms * 10 + (bytes[i] - b'0') as u64;
                digits += 1;
            }
            b' ' | b'\n' | b'\r' | b'\t' => {}
            _ => panic!("the burst file must hold a whole number of milliseconds"),
        }
        i += 1;
    }
    assert!(digits > 0, "the burst file is empty");
    ms
}
/// How long after a burst opens its first notification goes.
pub const FIRST_SEND: Duration = Duration::from_secs(15);
/// The least time between two notifications of one burst.
pub const UPDATE_EVERY: Duration = Duration::from_secs(2 * 60);
/// The most notifications one device gets in an hour.
pub const DEVICE_HOURLY_CAP: usize = 20;
const HOUR: Duration = Duration::from_secs(3600);
/// Events waiting for the dispatcher. Past this the newest are dropped (and
/// logged): a dropped event can leave a count short, and if it was the first
/// of a burst, that burst's notification never goes at all.
pub const QUEUE: usize = 1024;
/// How long a burst waits before trying again when its devices or count
/// could not be read.
const RETRY_AFTER_ERROR: Duration = Duration::from_secs(10);

/// The time the dispatcher works by. `now_ms` is monotonic, for timing
/// bursts, so a change to the wall clock cannot stall or rush them;
/// `unix_ms` is the wall clock, for naming a burst in its tag.
pub trait Clock: Send + Sync {
    fn now_ms(&self) -> u64;
    fn unix_ms(&self) -> u64;
}

/// The system's clocks.
pub struct SystemClock {
    started: Instant,
}

impl SystemClock {
    pub fn new() -> Self {
        Self {
            started: Instant::now(),
        }
    }
}

impl Default for SystemClock {
    fn default() -> Self {
        Self::new()
    }
}

impl Clock for SystemClock {
    fn now_ms(&self) -> u64 {
        self.started.elapsed().as_millis() as u64
    }

    fn unix_ms(&self) -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or_default()
    }
}

/// A clock that moves only when told: for tests.
#[derive(Debug, Default)]
pub struct ManualClock(AtomicU64);

impl ManualClock {
    pub fn starting_at(ms: u64) -> Self {
        Self(AtomicU64::new(ms))
    }

    pub fn advance(&self, by: Duration) {
        self.0.fetch_add(by.as_millis() as u64, Ordering::SeqCst);
    }

    pub fn set(&self, ms: u64) {
        self.0.store(ms, Ordering::SeqCst);
    }
}

impl Clock for ManualClock {
    fn now_ms(&self) -> u64 {
        self.0.load(Ordering::SeqCst)
    }

    fn unix_ms(&self) -> u64 {
        self.now_ms()
    }
}

/// The type of the event that says a bridge is older than the latest. Only the
/// dispatcher hears it: it is not one of the realtime connection's.
pub const BRIDGE_OUTDATED: &str = "bridge.outdated";

/// The kind of notification an event makes and the bridge it names, or
/// `None` for one that makes none. For agent work it mirrors the app's
/// `noticeOf`: a proposal a bridge filed waits; a bridge's proposal resolved as
/// accepted landed.
pub fn kind_of(payload: &str) -> Option<(Kind, String)> {
    let event: Value = serde_json::from_str(payload).ok()?;
    let bridge = event.get("bridge_id")?.as_str()?.to_string();
    match event.get("type")?.as_str()? {
        "proposal.created" => Some((Kind::Waiting, bridge)),
        "proposal.resolved"
            if event.pointer("/proposal/status").and_then(Value::as_str) == Some("accepted") =>
        {
            Some((Kind::Landed, bridge))
        }
        BRIDGE_OUTDATED => Some((Kind::Update, bridge)),
        _ => None,
    }
}

/// An account, a bridge, a kind: what a burst is of.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct BurstKey {
    account_id: String,
    bridge_id: String,
    kind: Kind,
}

#[derive(Debug)]
struct Burst {
    opened: u64,
    /// When it opened by the wall clock, which names it in its tag.
    opened_unix: u64,
    last_event: u64,
    /// Events heard in this burst: the count a "landed" notification shows.
    events: i64,
    /// When the last notification went, and the count it showed.
    last_sent: Option<(u64, i64)>,
    /// Events since the last send.
    dirty: bool,
    /// Whether a notification of this burst has alerted already.
    alerted: bool,
    /// Not before this: set when its devices or count could not be read.
    retry_at: u64,
}

impl Burst {
    fn closes_at(&self) -> u64 {
        self.last_event + ms(BURST)
    }

    /// When this burst next needs a look: a send, once events came in since
    /// the last, or else its close.
    fn due_at(&self) -> u64 {
        let due = match (self.dirty, self.last_sent) {
            (true, None) => self.opened + ms(FIRST_SEND),
            (true, Some((at, _))) => (at + ms(UPDATE_EVERY)).min(self.closes_at()),
            (false, _) => self.closes_at(),
        };
        due.max(self.retry_at)
    }
}

fn ms(d: Duration) -> u64 {
    d.as_millis() as u64
}

/// A notification a device could not have yet, for its hourly cap.
#[derive(Debug, Clone)]
struct Deferred {
    key: BurstKey,
    /// For "landed": the count the burst had.
    count: i64,
}

/// Sends to one device go one at a time, in the order they were made, and
/// a send that a newer one of the same notification has overtaken is
/// dropped: a retry of an older count can never land after the newer one.
#[derive(Default)]
struct Lanes {
    /// One lock per device (session) with a send under way or waiting.
    devices: std::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// The newest send made for each device and tag.
    newest: std::sync::Mutex<HashMap<(String, String), u64>>,
    made: AtomicU64,
}

impl Lanes {
    /// Number a new send for `session`'s notification `tag`.
    fn number(&self, session: &str, tag: &str) -> u64 {
        let n = self.made.fetch_add(1, Ordering::SeqCst) + 1;
        self.newest
            .lock()
            .expect("lanes")
            .insert((session.to_string(), tag.to_string()), n);
        n
    }

    fn lane(&self, session: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.devices
            .lock()
            .expect("lanes")
            .entry(session.to_string())
            .or_default()
            .clone()
    }

    fn is_newest(&self, session: &str, tag: &str, n: u64) -> bool {
        self.newest
            .lock()
            .expect("lanes")
            .get(&(session.to_string(), tag.to_string()))
            == Some(&n)
    }

    /// The send numbered `n` is done: forget what no other send needs.
    fn done(&self, session: &str, tag: &str, n: u64) {
        let key = (session.to_string(), tag.to_string());
        let mut newest = self.newest.lock().expect("lanes");
        if newest.get(&key) == Some(&n) {
            newest.remove(&key);
        }
        drop(newest);
        let mut devices = self.devices.lock().expect("lanes");
        if devices
            .get(session)
            .is_some_and(|lane| Arc::strong_count(lane) == 1)
        {
            devices.remove(session);
        }
    }
}

/// One notification on its way to one device.
pub struct Delivery {
    pub target: PushSubscriptionRow,
    pub message: PushMessage,
    lanes: Arc<Lanes>,
    number: u64,
}

impl Delivery {
    /// Send it, after any earlier send to the same device, unless a newer
    /// send of the same notification was made meanwhile; and keep the
    /// subscription's record of how sends went.
    pub async fn send(self, engine: &Engine, sender: &dyn PushSender) -> Option<SendOutcome> {
        let session = &self.target.session_id;
        let tag = &self.message.tag;
        let lane = self.lanes.lane(session);
        let outcome = {
            let _turn = lane.lock().await;
            if self.lanes.is_newest(session, tag, self.number) {
                Some(deliver(engine, sender, &self.target, &self.message).await)
            } else {
                None
            }
        };
        drop(lane);
        self.lanes.done(session, tag, self.number);
        outcome
    }
}

/// Send `message` to `to` and record the outcome: a success clears its
/// failures; a subscription the push service says is gone is removed; any
/// other failure counts, and enough in a row remove it.
pub async fn deliver(
    engine: &Engine,
    sender: &dyn PushSender,
    to: &PushSubscriptionRow,
    message: &PushMessage,
) -> SendOutcome {
    // Checked again at send time: the list of push services may have changed
    // since the subscription was saved.
    let outcome = match webpush::check_endpoint(&to.endpoint) {
        Ok(_) => sender.send(to, message).await,
        Err(err) => {
            if let webpush::EndpointError::UnknownService(host) = &err {
                eprintln!("push: not sending to {host}, not a known push service");
            }
            SendOutcome::Unsendable
        }
    };
    let recorded = match outcome {
        SendOutcome::Delivered => engine.record_push_sent(&to.session_id, &to.endpoint).await,
        SendOutcome::Gone => {
            engine
                .remove_gone_push_subscription(&to.session_id, &to.endpoint)
                .await
        }
        SendOutcome::Refused(_) | SendOutcome::Failed | SendOutcome::Unsendable => engine
            .record_push_failure(&to.session_id, &to.endpoint)
            .await
            .map(|_| ()),
    };
    if let Err(err) = recorded {
        eprintln!("push: could not record a send: {err}");
    }
    outcome
}

/// Hears events, keeps bursts, and decides what goes to which device when.
pub struct Dispatcher {
    events: mpsc::Receiver<(String, Arc<String>)>,
    engine: Engine,
    sender: Arc<dyn PushSender>,
    presence: Arc<Presence>,
    clock: Arc<dyn Clock>,
    config: Arc<PushConfig>,
    bursts: HashMap<BurstKey, Burst>,
    /// Bursts that closed when a new one of the same key opened, before their
    /// last send went.
    closed: Vec<(BurstKey, Burst)>,
    /// Send times per session, within the last hour.
    sent: HashMap<String, VecDeque<u64>>,
    /// Notifications a session is owed once its hour allows, by tag.
    deferred: HashMap<String, HashMap<String, Deferred>>,
    lanes: Arc<Lanes>,
}

impl Dispatcher {
    pub fn new(
        events: mpsc::Receiver<(String, Arc<String>)>,
        engine: Engine,
        sender: Arc<dyn PushSender>,
        presence: Arc<Presence>,
        clock: Arc<dyn Clock>,
        config: Arc<PushConfig>,
    ) -> Self {
        Self {
            events,
            engine,
            sender,
            presence,
            clock,
            config,
            bursts: HashMap::new(),
            closed: Vec::new(),
            sent: HashMap::new(),
            deferred: HashMap::new(),
            lanes: Arc::default(),
        }
    }

    fn delivery(&self, target: PushSubscriptionRow, message: PushMessage) -> Delivery {
        let number = self.lanes.number(&target.session_id, &message.tag);
        Delivery {
            target,
            message,
            lanes: self.lanes.clone(),
            number,
        }
    }

    /// Take in an event of `account_id`'s.
    pub fn hear(&mut self, account_id: &str, payload: &str) {
        let Some((kind, bridge_id)) = kind_of(payload) else {
            return;
        };
        let now = self.clock.now_ms();
        let key = BurstKey {
            account_id: account_id.to_string(),
            bridge_id,
            kind,
        };
        if let Some(burst) = self.bursts.get_mut(&key) {
            if now <= burst.closes_at() {
                burst.last_event = now;
                burst.events += 1;
                burst.dirty = true;
                return;
            }
            let old = self.bursts.remove(&key).expect("present");
            self.closed.push((key.clone(), old));
        }
        let opened_unix = self.clock.unix_ms();
        self.bursts.insert(
            key,
            Burst {
                opened: now,
                opened_unix,
                last_event: now,
                events: 1,
                last_sent: None,
                dirty: true,
                alerted: false,
                retry_at: 0,
            },
        );
    }

    /// Take in every event waiting on the channel.
    pub fn pump(&mut self) {
        while let Ok((account_id, payload)) = self.events.try_recv() {
            self.hear(&account_id, &payload);
        }
    }

    /// When the dispatcher next has something to do, if anything.
    pub fn next_due(&self) -> Option<u64> {
        let bursts = self.bursts.values().map(Burst::due_at);
        let closed = self.closed.iter().map(|(_, b)| b.retry_at);
        let deferred = self
            .deferred
            .keys()
            .filter_map(|session| self.room_at(session));
        bursts.chain(closed).chain(deferred).min()
    }

    /// When `session` can next be sent to under its hourly cap.
    fn room_at(&self, session: &str) -> Option<u64> {
        match self.sent.get(session) {
            Some(sent) if sent.len() >= DEVICE_HOURLY_CAP => {
                sent.front().map(|oldest| oldest + ms(HOUR))
            }
            _ => Some(0),
        }
    }

    /// Whether `session` may be sent to now; if so, counts the send.
    fn take_room(&mut self, session: &str, now: u64) -> bool {
        let sent = self.sent.entry(session.to_string()).or_default();
        while sent.front().is_some_and(|t| t + ms(HOUR) <= now) {
            sent.pop_front();
        }
        if sent.len() >= DEVICE_HOURLY_CAP {
            return false;
        }
        sent.push_back(now);
        true
    }

    /// Everything due now: the sends to make, one per device. The caller sends
    /// them (see [`Delivery::send`]).
    pub async fn due(&mut self) -> Vec<Delivery> {
        let now = self.clock.now_ms();
        let mut out = Vec::new();

        for (key, mut burst) in std::mem::take(&mut self.closed) {
            if burst.retry_at > now {
                self.closed.push((key, burst));
                continue;
            }
            if burst.dirty {
                self.send_burst(&key, &mut burst, now, &mut out).await;
            }
            // Still dirty: it could not be read, and is tried again.
            if burst.dirty {
                self.closed.push((key, burst));
            }
        }

        let keys: Vec<BurstKey> = self
            .bursts
            .iter()
            .filter(|(_, b)| b.due_at() <= now)
            .map(|(k, _)| k.clone())
            .collect();
        for key in keys {
            let Some(mut burst) = self.bursts.remove(&key) else {
                continue;
            };
            let closing = now >= burst.closes_at();
            if burst.dirty {
                self.send_burst(&key, &mut burst, now, &mut out).await;
            }
            // A burst that could not be read stays, closing or not, to be
            // tried again.
            if !closing || burst.dirty {
                self.bursts.insert(key, burst);
            }
        }

        self.send_deferred(now, &mut out).await;
        // A device sent nothing for an hour has its whole allowance again.
        self.sent
            .retain(|_, sent| sent.back().is_some_and(|t| t + ms(HOUR) > now));
        out
    }

    /// The notification for a burst now, to every device that wants it, if
    /// its count is worth sending.
    async fn send_burst(
        &mut self,
        key: &BurstKey,
        burst: &mut Burst,
        now: u64,
        out: &mut Vec<Delivery>,
    ) {
        // Most accounts have no device to notify: no need to count for them.
        let targets = match self.targets(key).await {
            Ok(targets) => targets,
            Err(err) => {
                eprintln!("push: could not list an account's devices: {err}");
                burst.retry_at = now + ms(RETRY_AFTER_ERROR);
                return;
            }
        };
        if targets.is_empty() {
            burst.dirty = false;
            return;
        }
        let Some(count) = self.count(key, burst.events).await else {
            burst.retry_at = now + ms(RETRY_AFTER_ERROR);
            return;
        };
        burst.dirty = false;
        if count == 0 || burst.last_sent.map(|(_, c)| c) == Some(count) {
            return;
        }
        burst.last_sent = Some((now, count));
        let alert = !burst.alerted;
        burst.alerted = true;
        let tag = match key.kind {
            Kind::Waiting => format!("waiting-{}", key.bridge_id),
            Kind::Landed => format!("landed-{}-{}", key.bridge_id, burst.opened_unix),
            // By bridge, as the others: one tag for everyone would be one
            // topic for everyone. How long it may be held (the TTL) still sets
            // it apart to a push service.
            Kind::Update => format!("update-{}", key.bridge_id),
        };
        let message = self.message(key, count, &tag, alert).await;
        for target in targets {
            let session = target.session_id.clone();
            if self.take_room(&session, now) {
                out.push(self.delivery(target, message.clone()));
            } else {
                self.deferred.entry(session).or_default().insert(
                    tag.clone(),
                    Deferred {
                        key: key.clone(),
                        count,
                    },
                );
            }
        }
    }

    /// Sends a device was owed, for each device its hour now has room for.
    async fn send_deferred(&mut self, now: u64, out: &mut Vec<Delivery>) {
        let ready: Vec<String> = self
            .deferred
            .keys()
            .filter(|s| self.room_at(s).is_some_and(|at| at <= now))
            .cloned()
            .collect();
        for session in ready {
            let Some(owed) = self.deferred.remove(&session) else {
                continue;
            };
            let mut left = HashMap::new();
            for (tag, deferred) in owed {
                let Some(target) = self
                    .targets(&deferred.key)
                    .await
                    .ok()
                    .and_then(|ts| ts.into_iter().find(|t| t.session_id == session))
                else {
                    continue;
                };
                let Some(count) = self.count(&deferred.key, deferred.count).await else {
                    continue;
                };
                if count == 0 {
                    continue;
                }
                if !self.take_room(&session, now) {
                    left.insert(tag, deferred);
                    continue;
                }
                let message = self.message(&deferred.key, count, &tag, true).await;
                out.push(self.delivery(target, message));
            }
            if !left.is_empty() {
                self.deferred.insert(session, left);
            }
        }
    }

    /// The count a notification shows: for "waiting" the bridge's queue as it
    /// is now, for "landed" the writes this burst heard. An update counts
    /// nothing.
    async fn count(&self, key: &BurstKey, events: i64) -> Option<i64> {
        match key.kind {
            Kind::Landed => Some(events),
            Kind::Update => Some(1),
            Kind::Waiting => match self
                .engine
                .pending_from_bridge(&key.account_id, &key.bridge_id)
                .await
            {
                Ok(n) => Some(n),
                Err(err) => {
                    eprintln!("push: could not count a queue: {err}");
                    None
                }
            },
        }
    }

    async fn message(&self, key: &BurstKey, count: i64, tag: &str, alert: bool) -> PushMessage {
        let bridge = self
            .engine
            .bridge_label(&key.account_id, &key.bridge_id)
            .await
            .ok()
            .flatten()
            .unwrap_or_else(|| message::UNKNOWN_BRIDGE.to_string());
        message::burst_message(
            &self.config.public_url,
            key.kind,
            count,
            &bridge,
            tag,
            alert,
        )
    }

    /// The account's devices that want this kind and are not looking at the
    /// app.
    async fn targets(
        &self,
        key: &BurstKey,
    ) -> superstow_engine::EngineResult<Vec<PushSubscriptionRow>> {
        let all = self.engine.push_subscriptions(&key.account_id).await?;
        Ok(all
            .into_iter()
            .filter(|s| match key.kind {
                Kind::Waiting => s.notify_waiting,
                Kind::Landed => s.notify_landed,
                Kind::Update => s.wants_bridge_updates(),
            })
            .filter(|s| !self.presence.is_looking(s))
            .collect())
    }

    /// Run until the event channel closes: hear events as they come, and start
    /// each send as it falls due. Sends run on their own tasks, so taking in
    /// events never waits for one; the sender shares out places for requests
    /// in flight (see `SendPolicy`).
    pub async fn run(mut self) {
        loop {
            let wait = self
                .next_due()
                .map(|at| Duration::from_millis(at.saturating_sub(self.clock.now_ms())));
            tokio::select! {
                event = self.events.recv() => match event {
                    Some((account_id, payload)) => {
                        self.hear(&account_id, &payload);
                        self.pump();
                    }
                    None => return,
                },
                _ = sleep_or_forever(wait) => {}
            }
            for delivery in self.due().await {
                let engine = self.engine.clone();
                let sender = self.sender.clone();
                tokio::spawn(async move {
                    delivery.send(&engine, sender.as_ref()).await;
                });
            }
        }
    }
}

async fn sleep_or_forever(wait: Option<Duration>) {
    match wait {
        Some(wait) => tokio::time::sleep(wait).await,
        None => std::future::pending().await,
    }
}
