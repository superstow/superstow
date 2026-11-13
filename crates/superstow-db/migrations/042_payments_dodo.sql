-- Payments move from Polar to Dodo Payments (2026-11-13). 'polar' stays
-- allowed so orders already recorded (Polar sandbox test payments made while
-- the site was private) keep their history. A CHECK on a STRICT table cannot
-- be altered in place, so the table is rebuilt. Nothing references payments.
CREATE TABLE payments_new (
    payment_id         TEXT PRIMARY KEY NOT NULL,
    account_id         TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
    provider           TEXT NOT NULL CHECK (provider IN ('polar', 'dodo')),
    provider_order_id  TEXT NOT NULL,
    months             INTEGER NOT NULL CHECK (months IN (1, 3, 6, 12)),
    amount_cents       INTEGER NOT NULL,
    currency           TEXT NOT NULL,
    status             TEXT NOT NULL DEFAULT 'paid' CHECK (status IN ('paid', 'refunded')),
    created_at         TEXT NOT NULL,
    refunded_at        TEXT,
    UNIQUE (provider, provider_order_id)
) STRICT;
INSERT INTO payments_new
    SELECT payment_id, account_id, provider, provider_order_id, months, amount_cents,
           currency, status, created_at, refunded_at
    FROM payments;
DROP TABLE payments;
ALTER TABLE payments_new RENAME TO payments;
