-- The bridge version this account's one notification was last used up on, so
-- each new version is told at most once. Set just before the notification is
-- queued, so it does not show that one arrived. NULL until then.
ALTER TABLE accounts ADD COLUMN bridge_update_told TEXT;
