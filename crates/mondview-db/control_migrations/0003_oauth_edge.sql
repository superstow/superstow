-- The OAuth edge: the relay acts as the authorization server for MCP
-- clients, with GitHub as the upstream identity provider.
--
-- Three tables, all identity, all control plane.

-- The allowlist: immutable GitHub subject id -> account. Never a login,
-- never an email — logins are mutable and emails may be unverified. Rows
-- are bound deliberately (operator seeding for the one-tenant dogfood; a
-- claim flow at checkout later). A subject absent here is refused, and a
-- row removed here kills a live token on its next request, because the
-- lookup happens per request, never from a token claim.
CREATE TABLE oauth_allowlist (
    subject    TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES control_accounts(account_id) ON DELETE CASCADE,
    bound_at   TEXT NOT NULL
) STRICT;

-- Dynamically registered clients (RFC 7591). Public clients only: no
-- secret, PKCE required at the token endpoint. Open registration is
-- standard for MCP; the allowlist is the gate.
CREATE TABLE oauth_clients (
    client_id    TEXT PRIMARY KEY,
    redirect_uris TEXT NOT NULL,        -- JSON array of exact-match strings
    client_name  TEXT,
    created_at   TEXT NOT NULL,
    last_used_at TEXT
) STRICT;

-- The relay's own state on the GitHub hop: binds the browser round trip to
-- one authorize request. Consumed (deleted) at the callback.
CREATE TABLE oauth_pending (
    state                 TEXT PRIMARY KEY,
    client_id             TEXT NOT NULL,
    redirect_uri          TEXT NOT NULL,
    client_state          TEXT NOT NULL,
    code_challenge        TEXT NOT NULL,
    code_challenge_method TEXT NOT NULL,
    created_at            TEXT NOT NULL
) STRICT;

-- Single-use authorization codes, stored hashed. Redeemed exactly once at
-- the token endpoint; replay is refused.
CREATE TABLE oauth_codes (
    code_hash             TEXT PRIMARY KEY,
    client_id             TEXT NOT NULL,
    redirect_uri          TEXT NOT NULL,
    subject               TEXT NOT NULL,
    account_id            TEXT NOT NULL,
    code_challenge        TEXT NOT NULL,
    code_challenge_method TEXT NOT NULL,
    created_at            TEXT NOT NULL,
    expires_at            TEXT NOT NULL,
    used_at               TEXT
) STRICT;
