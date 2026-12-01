-- A signed-in device's Web Push subscription: where its browser's push
-- service takes notifications for it, the keys they are encrypted to, and
-- which of the two kinds the person wants. One per session, so signing out,
-- signing other devices out, a session expiring and deleting the account all
-- remove it. An endpoint belongs to one browser, so it is held once: saving
-- it from another account's session moves it there.
CREATE TABLE push_subscriptions (
    session_id      TEXT PRIMARY KEY NOT NULL
                    REFERENCES sessions(session_id) ON DELETE CASCADE,
    account_id      TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
    endpoint        TEXT NOT NULL UNIQUE,
    p256dh          TEXT NOT NULL,
    auth            TEXT NOT NULL,
    notify_waiting  INTEGER NOT NULL DEFAULT 1,
    notify_landed   INTEGER NOT NULL DEFAULT 1,
    created_at      TEXT NOT NULL,
    last_sent_at    TEXT,
    failures        INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX idx_push_subscriptions_account ON push_subscriptions(account_id);
