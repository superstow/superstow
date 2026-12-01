//! Turning agent work into notifications.
//!
//! The dispatcher hears every event the realtime connection gets (the engine's
//! event sink hands each one over without blocking) and keeps the ones the
//! app's notices count: a proposal a bridge filed that waits for review, and a
//! bridge's write that landed without it. A person's own accept, reject or
//! undo carries no bridge, and a bridge connecting or disconnecting is not
//! announced, so neither notifies.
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
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::Value;
use superstow_core::webpush;
use superstow_db::push_subscriptions::PushSubscriptionRow;
use superstow_engine::Engine;
use tokio::sync::mpsc;

use super::message::{self, Kind, PushMessage};
use super::presence::Presence;
use super::sender::{PushSender, SendOutcome};
use super::PushConfig;

/// Events of one kind from one bridge this close together are one burst.
/// The app's notices group by the same span (`BURST_MS` in the web app).
pub const BURST: Duration = Duration::from_secs(2 * 60);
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

/// The time the dispatcher works by, in milliseconds since the Unix epoch.
pub trait Clock: Send + Sync {
    fn now_ms(&self) -> u64;
}

/// The wall clock.
pub struct SystemClock;

impl Clock for SystemClock {
    fn now_ms(&self) -> u64 {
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
}

/// The kind of notification an event makes and the bridge it names, or
/// `None` for one that makes none. Mirrors the app's `noticeOf`: a proposal a
/// bridge filed waits; a bridge's proposal resolved as accepted landed.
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

/// One notification on its way to one device.
pub struct Delivery {
    pub target: PushSubscriptionRow,
    pub message: PushMessage,
}

impl Delivery {
    /// Send it, and keep the subscription's record of how sends went.
    pub async fn send(self, engine: &Engine, sender: &dyn PushSender) -> SendOutcome {
        deliver(engine, sender, &self.target, &self.message).await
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
        self.bursts.insert(
            key,
            Burst {
                opened: now,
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
            Kind::Landed => format!("landed-{}-{}", key.bridge_id, burst.opened),
        };
        let message = self.message(key, count, &tag, alert).await;
        for target in targets {
            let session = target.session_id.clone();
            if self.take_room(&session, now) {
                out.push(Delivery {
                    target,
                    message: message.clone(),
                });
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
                out.push(Delivery { target, message });
            }
            if !left.is_empty() {
                self.deferred.insert(session, left);
            }
        }
    }

    /// The count a notification shows: for "waiting" the bridge's queue as it
    /// is now, for "landed" the writes this burst heard.
    async fn count(&self, key: &BurstKey, events: i64) -> Option<i64> {
        match key.kind {
            Kind::Landed => Some(events),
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
            })
            .filter(|s| !self.presence.is_visible(&s.session_id))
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
