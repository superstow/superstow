-- Why an approval of a waiting bridge request was refused, if one was
-- ('bridge_limit': the plan connects no more bridges). The request stays
-- pending, so the same code can be approved again once the person has made
-- room; the bridge reads this when it polls, to say why it still waits. Once
-- the request is approved its poll answers with the token instead, so the
-- reason is never read again, and the row goes when the request expires.
ALTER TABLE bridge_requests ADD COLUMN blocked_reason TEXT;
