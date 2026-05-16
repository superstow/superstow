# API contract layer

Contributor-facing documentation (not user-facing product copy). This is the contract the frontend builds against and the backend implements against — auditable source, intentionally public.

## Layout

```
api/
├── types.ts        # every type that crosses the wire (snake_case JSON)
├── errors.ts       # ApiError + ApiErrorResponse discriminated union
├── client.ts       # typed `api` object — the only caller of fetch in the app
└── mock/
    ├── install.ts  # dev-only fetch interceptor; wires the mock at boot
    ├── handlers.ts # method+path router that implements every endpoint
    ├── store.ts    # in-memory fixture store (Map-based)
    ├── seed.ts     # initial dataset (seeded account + 3 notes + 2 proposals)
    └── latency.ts  # 80-200ms latency simulator + failure injection
```

## Using the client

Surfaces import the typed `api` object — never `fetch` directly:

```ts
import { api } from "@/lib/api/client";

const account = await api.account.get();
const notes = await api.notes.list();
await api.proposals.accept("prop-001", {});
```

Errors come back as `ApiErrorResponse` with a typed `.code` matching `ApiErrorCode`. Surfaces match on `code`, not on `message`:

```ts
try {
  await api.auth.login({ account_id, passphrase_hash });
} catch (err) {
  if (err instanceof ApiErrorResponse) {
    if (err.code === "rate_limited") { /* … */ }
    if (err.code === "not_authenticated") { /* … */ }
  }
}
```

## Dev mode

The mock installs automatically in `bun run dev` via `entry-client.tsx` (and `entry-server.tsx` for SSR). The fixture is seeded once at boot.

**Dev login:** account number `ACRN-A3F2-7B7C-4D6E-2F2C`, passphrase `correcthorsebatterystaple`. The mock runs real Argon2id against these on `/auth/login`, so the login round-trip exercises the same crypto path a real user would.

**Seed-fallback for unauthenticated requests:** if no `Authorization` header is present on a request to the mock, the seed account is implicitly authenticated. This makes opening dev surfaces ergonomic but means a hard page reload (which wipes the in-memory bearer) resolves to the seed account, not whichever account you just signed up. In production the real backend issues an HttpOnly cookie that persists across reloads, so this gap is dev-mock-only.

**Failure injection.** Force the next request into a specific error code:

```js
window.__mvMockFail = "rate_limited";
// next API call → 429 with { code: "rate_limited", message: "forced: rate_limited" }
```

Useful when you want to exercise the rate-limit-hint UX, the "account closed" banner, the conflict-resolution dialog, etc. without bending the fixture data into the right shape.

**Latency.** Default 80-200ms uniform; override per session:

```js
window.__mvMockLatency = false; // off — instant responses
window.__mvMockLatency = 500;   // fixed 500ms
```

**Resetting state.** The mock store accumulates writes from your dev session. Reload the page to reseed.

## Production builds

`entry-client.tsx` gates the `mock/install` import behind `import.meta.env.DEV`. Vite tree-shakes the entire `mock/` subtree out of the production bundle. To verify after a `bun run build`:

```bash
grep -r "mock-session-token-dev" .output/  # → no matches
```

## Adding a new endpoint

1. Add request + response types to `types.ts`.
2. Add a typed wrapper to `client.ts`.
3. Add a handler in `handlers.ts`.
4. Register the handler in the `routes` array (also in `handlers.ts`).
5. If the endpoint reads or writes new fixture shapes, extend `store.ts` and seed it in `seed.ts`.

When the real Rust server lands, it implements the same shape; this README and `types.ts` are the contract reference.
