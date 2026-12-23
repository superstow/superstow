# Billing provider abstraction audit

Audit only; no code changes. Goal: make the merchant of record swappable
(Paddle, Lemon Squeezy, ...) in roughly a weekend, not a rewrite.

## How billing works today

- Time is prepaid, sold in 1, 3, 6 or 12-month durations, and never renews by
  itself. There are no subscriptions, seats or license keys.
- Entitlement is entirely local: an account is paid while
  `accounts.paid_through_at` is in the future. Every plan check (storage,
  bridges, history retention, trusted writes) reads the local database. The
  provider is only touched to create a checkout, to receive a webhook, and to
  read a payment back when a refund arrives.
- The provider is configured purely from environment variables. None set means
  billing is off, and a server without billing applies no plan limits at all.
- This is the second provider: payments moved from Polar to Dodo Payments in
  commit `c46d7d0b` (17 files, +533/-251), keeping the old rows.

## Coupling table

Coupling key: **direct** = provider SDK/HTTP call, URL, event name, header
name, product ID or payload shape in the file; **copy** = provider name in
user-facing text; **abstraction** = reaches the provider through a
generic type or interface already; **none** = provider-agnostic.

| File | What it does | Coupling |
| --- | --- | --- |
| `crates/superstow-server/src/billing.rs` | The whole provider module: env config (`DODO_*`), API base URLs, checkout creation, payment read-back, Standard Webhooks HMAC sign/verify, checkout-URL allowlist, payment-payload parsing (`order_of`) | **direct** — this file is the Dodo integration |
| `crates/superstow-server/src/routes/billing.rs` | Webhook handler, checkout endpoint, plan summary | **direct** — event names (`payment.succeeded`, `refund.succeeded`), payload JSON paths, webhook header names, handler named `dodo_webhook`, literal `provider: "dodo"` |
| `crates/superstow-server/src/lib.rs` | Route registration | **direct** — provider name in the URL path `/api/v1/billing/dodo-webhook` |
| `crates/superstow-server/src/state.rs` | `AppState.dodo` field, config load, boot status line, plan limits enabled iff a provider is configured | **direct** — type/field names; behavioural tie: `plan_limits = dodo.is_some()` |
| `crates/superstow-server/tests/billing.rs` | Integration tests: fake provider API, signed webhook deliveries, retry and idempotency cases | **direct** — fake Dodo API, `DodoConfig`, webhook path |
| `crates/superstow-engine/src/billing.rs` | Plans, limits, `record_paid_order` / `record_refund`, lapse and grace logic | **abstraction** — `PaidOrder`/`RefundedOrder` carry `provider: &str`; tests use `"dodo"` literals |
| `crates/superstow-db/src/billing.rs` | Payments table access; idempotent insert and refund marking | **abstraction** — keyed by `(provider, provider_order_id)`; migration test names both providers |
| `crates/superstow-db/migrations/031_payments.sql`, `042_payments_dodo.sql` | Payments schema | **direct** — `CHECK (provider IN ('polar', 'dodo'))` and `CHECK (months IN (1,3,6,12))`; a new provider forces a table-rebuild migration (STRICT table) |
| `crates/superstow-db/migrations/001_initial_schema.sql`, `025_drop_relay_and_billing_ids.sql` | `paid_through_at` column; dropped `polar_customer_id` | historical only |
| `apps/shell/src/lib/billing/plans.ts` | Plans, durations and prices, `isDodoCheckout` URL allowlist, `mayMarkTrusted` | **direct** — `dodopayments.com` hostname allowlist; the rest is provider-agnostic |
| `apps/shell/src/components/account/PlanCard.tsx` | Add-time dialog; starts checkout and redirects the browser | **direct** — calls `isDodoCheckout`; "You pay on Dodo Payments" **copy** |
| `apps/shell/src/components/account/BillingReturn.tsx` | Post-checkout return page; polls the local summary for confirmation | **direct** — reads the provider's `?status=failed` return parameter; "receipt from Dodo Payments" **copy** |
| `apps/shell/src/routes/(app)/billing/return.tsx` | Route wrapper | none |
| `apps/shell/src/lib/api/client.ts`, `apps/shell/src/lib/api/types.ts` | `/billing` and `/billing/checkout` client; `BillingSummary` type | **abstraction** — provider-agnostic API |
| `apps/shell/src/lib/transport/types.ts`, `http.ts` | `BillingGateway` interface (`summary()`, `checkout(months)`) | **abstraction** — a clean seam already exists |
| `apps/shell/src/lib/billing/{lapse,use-lapse,use-billing-summary,storage-readout,use-storage-readout}.ts` | Plan, lapse and usage consumers | none — all work off `BillingSummary` |
| `apps/shell/src/components/site/{Pricing,Terms,Refunds,Privacy,Security}.tsx` | Public pages naming the merchant of record | **copy** only |
| `apps/shell/tests/unit/lib/billing/plans.test.ts`, `.../account/PlanCard.test.tsx`, `.../account/BillingReturn.test.tsx`, `.../site/private-beta.test.tsx` | Frontend tests | **direct** — Dodo URLs and copy assertions |
| `fixtures/plans.json` | Shared limits/durations/prices, tested against both server and web app | none in structure; prices must match the provider's product setup by hand |
| `.env.example` | Server environment reference | gap: documents no billing variables at all; the untracked `.env` still carries Polar-era `BILLING_ENABLED` comments (stale) |
| Deploy environment (outside the repo) | `DODO_PRODUCT_{1,3,6,12}M`, `DODO_PAYMENTS_API_KEY`, `DODO_PAYMENTS_WEBHOOK_KEY`, `DODO_PAYMENTS_ENVIRONMENT`, `PUBLIC_URL`; webhook URL and products registered at the provider | **direct** — config only, as required |

No Dodo SDK is imported anywhere; the integration is hand-written HTTP plus
Standard Webhooks HMAC, all inside `crates/superstow-server/src/billing.rs`.

## The four specific checks

1. **Does anything trust webhook data without verification?** No. The
   signature is verified over the raw body before the payload is parsed
   (401 otherwise, tested). Entitlements change only through
   `record_paid_order` / `record_refund`, which validate the duration and that
   the account exists. `order_of` cross-checks the product ID against the
   metadata and requires quantity 1, so a signed payload claiming more time
   than its product sells is acknowledged and ignored (tested). The return
   page treats the provider's `status` parameter as a hint, never proof. The
   web app's `mayMarkTrusted` is optimistic while the plan summary is unknown,
   but the server decides what actually lands. Amount and currency from the
   payload are display-only. One deliberate trust: `metadata.account_id` is
   read from the signed payload — safe because the server itself wrote that
   metadata at checkout and the signature covers it.
2. **Where does subscription state live?** Entirely on our side:
   `accounts.paid_through_at` plus the `payments` table. No entitlement check
   ever calls the provider. The provider API is called only to create a
   checkout and to read a payment back for a refund.
3. **Webhook idempotency.** `UNIQUE (provider, provider_order_id)` with
   `INSERT ... ON CONFLICT DO NOTHING` means a payment applies once, however
   often it is delivered (tested: same delivery twice, same payment in two
   deliveries). `mark_refunded` transitions `paid` to `refunded` once. A refund
   that arrives before its payment leaves a `refunded` row so the later
   payment adds nothing (tested). Signed but irrelevant events get 202 so they
   are not retried; genuine failures get 5xx so the provider retries (tested:
   refund during a provider outage returns 502, then applies on retry).
4. **Paid user when the provider is unreachable.** There is no renewal check:
   time is prepaid and never auto-renews, and paid state is the local clock
   against `paid_through_at`. A provider outage cannot lock out or unlock
   anyone. Only new checkouts (502) and refund processing (502, retried by the
   provider) are affected. Lapse is handled locally, with a 30-day history
   grace period after paid time ends.

## Proposed `BillingProvider` interface (types only)

Covers only what Superstow uses today. The Rust server would mirror this as a
trait, following the pattern the push module already establishes
(`PushConfig::from_env`, `Option<Arc<PushService>>`, a `PushSender` trait with
an `HttpSender` implementation, a boot status line).

```ts
/** The durations time is sold in; the server rejects anything else. */
type DurationMonths = 1 | 3 | 6 | 12;

/** Everything a provider needs, from environment variables only. */
interface BillingProviderConfig {
  /** Recorded on each payment row; the only place the provider is named. */
  readonly provider: string;
  readonly mode: "test" | "live";
  readonly apiKey: string;
  readonly webhookSecret: string;
  readonly productIds: Readonly<Record<DurationMonths, string>>;
  /** Where the provider sends the browser after checkout. */
  readonly publicUrl: string;
}

/** A paid order, normalised from the provider's payload. */
interface PaidOrder {
  readonly providerOrderId: string;
  readonly accountId: string;
  readonly months: DurationMonths;
  readonly amountCents: number;
  readonly currency: string;
}

/** The deliveries Superstow acts on. Anything else signed is acknowledged
 *  and ignored, so the provider does not retry it. */
type BillingEvent =
  | { readonly type: "payment.succeeded"; readonly order: PaidOrder }
  | {
      readonly type: "refund.succeeded";
      readonly providerOrderId: string;
      readonly partial: boolean;
    }
  | { readonly type: "unsupported" };

interface BillingProvider {
  /** Create a hosted checkout for `months` of time; resolves to its URL. */
  createCheckout(accountId: string, months: DurationMonths): Promise<string>;

  /** Verify a delivery's signature over the raw body. Must run before
   *  `parseEvent`; header names are the provider's own concern. */
  verifyWebhook(
    headers: Readonly<Record<string, string>>,
    rawBody: Uint8Array,
    nowSecs: number,
  ): boolean;

  /** Normalise a verified delivery. Validates the product ID, quantity and
   *  metadata consistency, the way `order_of` does today. */
  parseEvent(rawBody: Uint8Array): BillingEvent;

  /** Read an order back; a refund names only its payment. `null` when the
   *  payment is not one of ours. */
  getPaidOrder(providerOrderId: string): Promise<PaidOrder | null>;

  /** Whether a URL is this provider's hosted checkout page; the browser is
   *  sent wherever the server's answer says, so anything else is refused. */
  isCheckoutUrl(url: string): boolean;
}
```

Design notes:

- No subscriptions, customers, seats or licenses: entitlements never come from
  the provider, so the interface has no plan-lookup call. Plan gating stays
  exactly where it is, on the local `paid_through_at`.
- Provider names appear only inside the provider module and its config.
  Routes, engine, database access and the web app use the normalised types.
- `verifyWebhook` takes a header map so each provider reads its own header
  names (Standard Webhooks today; others differ).
- No provider configured keeps today's meaning: billing off, checkout
  refused, and (see open questions) no plan limits.

## Files that would change in a provider swap

**Today** (measured on the Polar to Dodo swap, `c46d7d0b`: 17 files,
+533/-251):

- `crates/superstow-server/src/billing.rs` (rewritten), `routes/billing.rs`,
  `lib.rs`, `state.rs`, `tests/billing.rs`
- `crates/superstow-db/migrations/042_payments_dodo.sql` (new),
  `crates/superstow-db/src/billing.rs` (migration test), `pool.rs`
- `apps/shell/src/lib/billing/plans.ts`,
  `components/account/{PlanCard,BillingReturn}.tsx`,
  `components/site/{Pricing,Privacy,Security,Terms}.tsx`
- `apps/shell/tests/unit/...` (plans, PlanCard)
- deploy env: new keys, product IDs, webhook URL registration

**With the abstraction in place** (the target):

- one new provider module plus its tests (server), selected by config
- env vars and `.env.example`
- one migration widening `payments.provider` (or dropping the CHECK — open
  question)
- the webhook route path, if renamed, plus re-registering the webhook URL at
  the new provider
- frontend: the checkout-URL allowlist, return-parameter handling, and the
  merchant-of-record copy in five site pages and two account components
- `fixtures/plans.json` only if prices change

Engine, database access layer, API types, transport and all plan/lapse UI stay
untouched in both cases; the difference is that today the provider's event
names, payload shapes and URLs leak into routes, state and tests.

## Open questions

1. The webhook path carries the provider name (`/api/v1/billing/dodo-webhook`).
   Rename to a neutral path (and re-register the URL at the provider during a
   swap), or keep a stable path and accept the misnomer? Keep the old path as
   an alias during a transition?
2. `payments.provider` is a CHECK enum. Keep it explicit (a migration per
   provider, old rows keep validating) or drop it to free text?
3. The web app duplicates the server's checkout-URL allowlist. After
   abstraction, where does the allowed-host list live: shipped config, a field
   on the summary endpoint, or server-only?
4. The return page reads the provider's `?status=failed` hint. Normalise that
   per provider, or treat all return parameters as hints only?
5. Plan limits are enabled exactly when a provider is configured, so a
   self-hosted copy without billing limits nobody. Keep that coupling, or
   split plan enforcement onto its own flag?
6. `AppState` holds a single optional provider. The database already keeps
   history across providers; should several be configured at once (a migration
   window), or stay single-active?
7. Prices in `fixtures/plans.json` assume tax-inclusive products. A provider
   that prices tax-exclusive changes copy and fixture semantics; is an
   automated check against the provider's product list worth it?
8. Partial refunds are acknowledged and ignored today. Keep that semantics for
   any provider?
9. Recurring billing is out of scope. If it is ever wanted, the interface grows
   subscription events and renewal handling — confirm prepaid-only remains the
   model.
10. `.env.example` documents none of the billing variables; add them when the
    abstraction lands.
