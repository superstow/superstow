-- The control plane: identity and billing. No note bodies ever.
--
-- One SQLite file alongside the tenants/ directory. A paying (or dogfood)
-- account exists here first: checkout inserts the row and creates the
-- matching empty tenant file. An account_id absent from this database is not
-- a tenant, and every request naming one fails closed.

-- One row per tenant. account_id is the vault's own id, because every key
-- wrap's associated data binds it — the relay does not mint a second identity.
-- Subscription state lands with the billing surface; identity is enough here.
CREATE TABLE control_accounts (
    account_id        TEXT PRIMARY KEY NOT NULL,
    polar_customer_id TEXT,
    created_at        TEXT NOT NULL
) STRICT;

-- The pairing half of the identity edge: which account a relay pairing
-- belongs to. Written when the desktop registers a pairing under its
-- per-account provision credential. The pairing's secret material lives in
-- the tenant file; this index only resolves the account so a request can be
-- handed that tenant's pool. A pairing id absent here fails closed.
CREATE TABLE relay_pairings (
    pairing_id TEXT PRIMARY KEY NOT NULL,
    account_id TEXT NOT NULL REFERENCES control_accounts(account_id) ON DELETE CASCADE,
    created_at TEXT NOT NULL
) STRICT;
