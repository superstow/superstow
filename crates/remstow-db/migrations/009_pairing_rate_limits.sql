-- Per-pairing rate limits, tunable in Settings within bounds. The MCP request
-- limiter (sliding per-minute window) and the trusted-folder auto-accept budget
-- (rolling hourly cap) both read these instead of hardcoded constants. Existing
-- and new rows default to the previous constants (60/min, 240/hr).
ALTER TABLE mcp_pairings ADD COLUMN rate_limit_per_minute INTEGER DEFAULT 60;
ALTER TABLE mcp_pairings ADD COLUMN auto_accept_hourly_cap INTEGER DEFAULT 240;
