-- The version a bridge last reported in its User-Agent, so Settings can say
-- when a newer bridge is available. NULL until a bridge calls with one.
ALTER TABLE mcp_pairings ADD COLUMN client_version TEXT;
