-- Where a bridge's approval request came from, shown on the approve page so
-- the person can tell a request from their own machine from one sent to them
-- in a link. An IP address is personal data: it is kept only while the
-- request is pending, cleared when it is approved or denied, and dropped with
-- the row when it expires. No location is looked up from it.
ALTER TABLE bridge_requests ADD COLUMN source_ip TEXT;
