-- Prepaid time bought through a merchant of record (Polar). One row per
-- order; the order id is unique per provider, so a webhook delivered twice
-- records the payment once, and a refund that arrives first leaves a
-- 'refunded' row that makes the later payment a no-op.
CREATE TABLE payments (
    payment_id         TEXT PRIMARY KEY NOT NULL,
    account_id         TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
    provider           TEXT NOT NULL CHECK (provider IN ('polar')),
    provider_order_id  TEXT NOT NULL,
    months             INTEGER NOT NULL CHECK (months IN (1, 3, 6, 12)),
    amount_cents       INTEGER NOT NULL,
    currency           TEXT NOT NULL,
    status             TEXT NOT NULL DEFAULT 'paid' CHECK (status IN ('paid', 'refunded')),
    created_at         TEXT NOT NULL,
    refunded_at        TEXT,
    UNIQUE (provider, provider_order_id)
) STRICT;
