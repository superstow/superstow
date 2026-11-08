-- The multi-tenant relay and the Polar billing stub are gone.
--
-- `relay_state` recorded which shared set a tenant file held and when the
-- desktop last pushed it. Nothing pushes any more: agents will reach notes
-- through a bridge the user runs, which has its own design.
--
-- `accounts.polar_customer_id` was a reconciliation hook for a billing
-- integration that was never built. Account status and `paid_through_at`
-- stay: payments return later, and they are what a lapsed account checks.
DROP TABLE IF EXISTS relay_state;
DROP INDEX IF EXISTS idx_accounts_polar_customer;
ALTER TABLE accounts DROP COLUMN polar_customer_id;
